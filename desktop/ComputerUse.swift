import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCaptureKit

private struct Request: Decodable {
    let action: String
    let window: UInt32?
    let pid: Int32?
    let launch: Double?
    let frame: [Double]?
    let x: Double?
    let y: Double?
    let text: String?
    let ref: String?
    let fp: String?
    let nodes: Int?
    let deadline: Double?
}

private struct Target {
    let window: CGWindowID
    let pid: pid_t
    let launch: Double
    let name: String
    let frame: CGRect

    var coordinates: [Double] {
        [frame.minX, frame.minY, frame.width, frame.height].map(Double.init)
    }

    var json: [String: Any] {
        ["window": window, "pid": pid, "launch": launch, "name": name]
    }
}

private struct OperationError: Error {
    let message: String
    init(_ message: String) { self.message = message }
}

private func visibleWindows() -> [Target] {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    let rows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
    return rows.compactMap { row -> Target? in
        guard let id = row[kCGWindowNumber as String] as? UInt32,
              let pid = row[kCGWindowOwnerPID as String] as? Int32,
              let layer = row[kCGWindowLayer as String] as? Int, layer == 0,
              let bounds = row[kCGWindowBounds as String] as? [String: Any],
              let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary),
              frame.width >= 80, frame.height >= 60,
              let app = NSRunningApplication(processIdentifier: pid),
              let launch = app.launchDate?.timeIntervalSince1970,
              let owner = app.localizedName ?? row[kCGWindowOwnerName as String] as? String,
              !["lol.mycroft.aida", "com.openai.codex", "com.apple.keychainaccess"].contains(app.bundleIdentifier ?? "") else { return nil }
        let title = row[kCGWindowName as String] as? String ?? ""
        let name = title.isEmpty || owner == title ? owner : "\(owner) · \(title)"
        return Target(window: id, pid: pid, launch: launch, name: String(name.prefix(180)), frame: frame)
    }
}

private func readAttribute(_ element: AXUIElement, _ name: CFString) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name, &value) == .success else { return nil }
    return value
}

private func asElement(_ value: CFTypeRef?) -> AXUIElement? {
    guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return unsafeBitCast(value, to: AXUIElement.self)
}

private func axValue(_ value: CFTypeRef?) -> AXValue? {
    guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    return unsafeBitCast(value, to: AXValue.self)
}

private func exactWindow(of element: AXUIElement, target: Target) -> Bool {
    var owner: pid_t = 0
    guard AXUIElementGetPid(element, &owner) == .success, owner == target.pid,
          let window = asElement(readAttribute(element, kAXWindowAttribute as CFString)),
          let originValue = axValue(readAttribute(window, kAXPositionAttribute as CFString)),
          let sizeValue = axValue(readAttribute(window, kAXSizeAttribute as CFString)) else { return false }
    var origin = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(originValue, .cgPoint, &origin),
          AXValueGetValue(sizeValue, .cgSize, &size) else { return false }
    let frame = target.frame
    let matches = abs(frame.minX - origin.x) < 1 && abs(frame.minY - origin.y) < 1 &&
        abs(frame.width - size.width) < 1 && abs(frame.height - size.height) < 1
    guard matches else { return false }
    // Refuse ambiguous overlapping windows owned by the same process.
    return visibleWindows().filter {
        $0.pid == target.pid && $0.frame == frame
    }.count == 1
}

// The screenshot is the expensive way to learn what a window contains: a captured window costs a
// JPEG and a vision pass per look, and the model still has to guess which pixels are controls.
// Everything below reads the same window through the Accessibility tree instead — the tree VoiceOver
// already publishes — and names each control by a path from the window root, so an action can say
// "press the thing I just read" instead of "press near the blue shape". A node's fingerprint is what
// makes the reference safe: an element that changed between reading and acting is refused rather
// than clicked by position.
private let treeBudgetSeconds = 1.6
private let treeVisitLimit = 1500
private let treeDepthLimit = 18

// Check Core Foundation types before traversing AX element arrays.
private func axElements(_ value: CFTypeRef?) -> [AXUIElement] {
    guard let value, CFGetTypeID(value) == CFArrayGetTypeID() else { return [] }
    let array = unsafeBitCast(value, to: CFArray.self)
    var rows: [AXUIElement] = []
    for index in 0..<CFArrayGetCount(array) {
        guard let slot = CFArrayGetValueAtIndex(array, index) else { continue }
        let object = Unmanaged<AnyObject>.fromOpaque(slot).takeUnretainedValue()
        guard CFGetTypeID(object as CFTypeRef) == AXUIElementGetTypeID() else { continue }
        rows.append(unsafeBitCast(object as CFTypeRef, to: AXUIElement.self))
    }
    return rows
}

private func axChildren(_ element: AXUIElement) -> [AXUIElement] {
    axElements(readAttribute(element, kAXChildrenAttribute as CFString))
}

private func axString(_ element: AXUIElement, _ name: CFString) -> String? {
    guard let value = readAttribute(element, name) else { return nil }
    if let text = value as? String { return text }
    if let number = value as? NSNumber { return number.stringValue }
    return nil
}

private func numberOf(_ element: AXUIElement, _ name: CFString) -> Double? {
    (readAttribute(element, name) as? NSNumber)?.doubleValue
}

private func actions(of element: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(element, &names) == .success else { return [] }
    return (names as? [String]) ?? []
}

private func frame(of element: AXUIElement) -> CGRect? {
    guard let originValue = axValue(readAttribute(element, kAXPositionAttribute as CFString)),
          let sizeValue = axValue(readAttribute(element, kAXSizeAttribute as CFString)) else { return nil }
    var origin = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(originValue, .cgPoint, &origin), AXValueGetValue(sizeValue, .cgSize, &size)
    else { return nil }
    return CGRect(origin: origin, size: size)
}

private func clipped(_ text: String?, _ limit: Int) -> String? {
    guard let text else { return nil }
    let flattened = text.split(whereSeparator: { $0.isNewline || $0 == "\t" }).joined(separator: " ")
    guard !flattened.isEmpty else { return nil }
    return String(flattened.prefix(limit))
}

// FNV-1a over what a control *is*: role, subrole, its visible name, what it can do, and where it
// sits. Not a security hash — it only has to change when the element a snapshot described stops being
// that element. Deliberately excludes a control's value, because reading one text area's whole content
// to hash it is the cost this tree exists to avoid.
private func fingerprint(_ element: AXUIElement, _ box: CGRect?) -> String {
    var parts: [String] = [axString(element, kAXRoleAttribute as CFString) ?? "AXUnknown",
                           axString(element, kAXSubroleAttribute as CFString) ?? "",
                           clipped(axString(element, kAXTitleAttribute as CFString), 90) ?? "",
                           clipped(axString(element, kAXDescriptionAttribute as CFString), 90) ?? "",
                           axString(element, kAXIdentifierAttribute as CFString) ?? ""]
    parts.append(actions(of: element).sorted().joined(separator: ","))
    if let box {
        parts.append([box.minX, box.minY, box.width, box.height]
            .map { String(($0 * 2).rounded() / 2) }.joined(separator: "x"))
    }
    var hash: UInt64 = 0xcbf29ce484222325
    for byte in parts.joined(separator: "\u{1}").utf8 {
        hash ^= UInt64(byte)
        hash = hash &* 0x100000001b3
    }
    return String(format: "%016llx", hash)
}

// A shared window is not an app-wide grant. Only one exact geometry match is accepted;
// an unreadable or ambiguous AX window is not permission to choose another one.
private enum WindowMatch {
    case matched(AXUIElement, CGRect?)
    case ambiguous
    case none
}

private func sameFrame(_ left: CGRect, _ right: CGRect) -> Bool {
    abs(left.minX - right.minX) < 1 && abs(left.minY - right.minY) < 1 &&
    abs(left.width - right.width) < 1 && abs(left.height - right.height) < 1
}

private func rootWindow(of app: AXUIElement, target: Target) -> WindowMatch {
    let windows = axElements(readAttribute(app, kAXWindowsAttribute as CFString))
    guard !windows.isEmpty else { return .none }
    let matches = windows.filter {
        axString($0, kAXRoleAttribute as CFString) == (kAXWindowRole as String) &&
        frame(of: $0).map { sameFrame($0, target.frame) } == true
    }
    guard matches.count == 1,
          visibleWindows().filter({ $0.pid == target.pid && sameFrame($0.frame, target.frame) }).count == 1
    else { return .ambiguous }
    return .matched(matches[0], frame(of: matches[0]))
}

// Menus belong to the app. Offer them only while the selected window is its focused window;
// never activate a different app or borrow another window's current menu state.
private func menuScope(_ app: AXUIElement, target: Target) -> Bool {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid,
          let focused = asElement(readAttribute(app, kAXFocusedWindowAttribute as CFString)),
          let box = frame(of: focused), sameFrame(box, target.frame),
          case .matched(let root, _) = rootWindow(of: app, target: target), CFEqual(root, focused)
    else { return false }
    return true
}

private func menuBar(of app: AXUIElement) -> AXUIElement? {
    guard let bar = asElement(readAttribute(app, kAXMenuBarAttribute as CFString)),
          !axChildren(bar).isEmpty else { return nil }
    return axChildren(bar).contains { frame(of: $0) != nil } ? bar : nil
}

private func menuTree(_ app: AXUIElement, request: Request, target: Target, name: String) -> [String: Any]? {
    guard menuScope(app, target: target), let bar = menuBar(of: app) else { return nil }
    var state = TreeWalk(deadline: Date().timeIntervalSince1970 + treeBudgetSeconds,
                         limit: max(1, min(request.nodes ?? 240, 400)))
    // No window clip: a menu that is open hangs below the bar, and its items are the point of reading it.
    walk(bar, path: "m", depth: 0, window: .infinite, walk: &state)
    guard !state.nodes.isEmpty else { return nil }
    let box = frame(of: bar) ?? .zero
    let bounds = [box.minX, box.minY, box.width, box.height].map(Double.init)
    return ["ok": true, "name": name, "frame": bounds, "root": "menu", "nodes": state.nodes,
            "count": state.nodes.count, "visits": state.visits, "truncated": state.truncated]
}

private struct TreeWalk {
    var nodes: [[String: Any]] = []
    var visits = 0
    var truncated = false
    let deadline: TimeInterval
    let limit: Int
}

private let structuralRoles: Set<String> = ["AXGroup", "AXLayoutArea", "AXUnknown", "AXSplitGroup",
                                           "AXScrollArea", "AXClipView", "AXGrowArea", "AXProxy"]

private func walk(_ element: AXUIElement, path: String, depth: Int, window: CGRect, walk state: inout TreeWalk) {
    if state.nodes.count >= state.limit || state.visits >= treeVisitLimit || depth > treeDepthLimit {
        state.truncated = true
        return
    }
    state.visits += 1
    if Date().timeIntervalSince1970 > state.deadline {
        state.truncated = true
        return
    }
    let role = axString(element, kAXRoleAttribute as CFString) ?? "AXUnknown"
    let subrole = axString(element, kAXSubroleAttribute as CFString)
    let title = clipped(axString(element, kAXTitleAttribute as CFString), 90)
    let help = clipped(axString(element, kAXDescriptionAttribute as CFString), 90)
        ?? clipped(axString(element, kAXHelpAttribute as CFString), 60)
    let actionList = actions(of: element)
    // A password field's value is never read, and a container that says nothing and does nothing is
    // traversed but not reported, because its children are the reason the parent exists.
    let secure = subrole == (kAXSecureTextFieldSubrole as String) || role == "AXSecureTextField"
    if secure { return } // Do not traverse children of a password control either.
    var value: String? = nil
    if !secure, ["AXTextField", "AXTextArea", "AXComboBox", "AXMenu", "AXStaticText", "AXSlider",
                 "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXList"].contains(role) {
        value = clipped(axString(element, kAXValueAttribute as CFString), 90)
    }
    let interesting = !secure && !structuralRoles.contains(role)
        || title != nil || value != nil || !actionList.isEmpty
    let nodeFrame = frame(of: element)
    if interesting && !secure {
        if let box = nodeFrame, box.width > 0, box.height > 0,
           box.intersects(window.insetBy(dx: -1, dy: -1)) {
            var row: [String: Any] = ["ref": path, "fp": fingerprint(element, nodeFrame), "role": role]
            if depth > 0 { row["d"] = depth }
            if let subrole, subrole != "AXStandardWindow" { row["sub"] = subrole }
            if let label = title ?? help { row["t"] = label }
            if let value { row["v"] = value }
            if let help { row["h"] = help }
            if !actionList.isEmpty { row["act"] = Array(actionList.prefix(4)) }
            if numberOf(element, kAXEnabledAttribute as CFString) == 0 { row["off"] = true }
            let bounds = [box.minX, box.minY, box.width, box.height]
                .map { ($0 * 10).rounded() / 10 }
            row["f"] = bounds
            state.nodes.append(row)
        }
    }
    let children = axChildren(element)
    for (index, child) in children.enumerated() {
        walk(child, path: path.isEmpty ? "\(index)" : "\(path).\(index)", depth: depth + 1,
             window: window, walk: &state)
        if state.nodes.count >= state.limit || Date().timeIntervalSince1970 > state.deadline {
            state.truncated = true
            return
        }
    }
}

private func tree(_ request: Request, target: Target) throws -> [String: Any] {
    guard AXIsProcessTrusted() else {
        throw OperationError("Allow AIDA in macOS Accessibility settings before reading a window.")
    }
    let app = AXUIElementCreateApplication(target.pid)
    AXUIElementSetMessagingTimeout(app, 0.6)
    let limit = max(1, min(request.nodes ?? 240, 400))
    var refusal: OperationError
    switch rootWindow(of: app, target: target) {
    case .none:
        refusal = OperationError("That app reports no Accessibility window for the shared one.")
    case .ambiguous:
        refusal = OperationError("macOS will not report window geometry to this process, so AIDA cannot "
            + "tell which of that app's windows is the shared one.")
    case .matched(let element, let box):
        guard (axString(element, kAXRoleAttribute as CFString) ?? "") == (kAXWindowRole as String) else {
            refusal = OperationError("This app did not expose a readable Accessibility window.")
            break
        }
        let clip = box ?? target.frame
        var state = TreeWalk(deadline: Date().timeIntervalSince1970 + treeBudgetSeconds, limit: limit)
        walk(element, path: "r", depth: 0, window: clip, walk: &state)
        if state.nodes.count <= 1,
           let menus = menuTree(app, request: request, target: target, name: target.name) { return menus }
        let bounds = [clip.minX, clip.minY, clip.width, clip.height].map(Double.init)
        return ["ok": true, "name": target.name, "frame": bounds, "root": "window", "nodes": state.nodes,
                "count": state.nodes.count, "visits": state.visits, "truncated": state.truncated]
    }
    if let menus = menuTree(app, request: request, target: target, name: target.name) { return menus }
    throw refusal
}

private func resolve(_ app: AXUIElement, target: Target, ref: String?) throws -> AXUIElement {
    guard let ref, !ref.isEmpty else {
        throw OperationError("Name the control to act on; AIDA will not guess a position.")
    }
    // A menu reference hangs off the application, not off the shared window, which is the only way
    // AIDA can act on an app whose window contents macOS withholds from it.
    if ref == "m" || ref.hasPrefix("m.") {
        guard menuScope(app, target: target), let bar = menuBar(of: app) else {
            throw OperationError("That app reports no Accessibility menu bar to this process.")
        }
        return try descend(bar, ref.hasPrefix("m.") ? String(ref.dropFirst(2)) : "")
    }
    guard case .matched(let root, _) = rootWindow(of: app, target: target) else {
        throw OperationError("The shared window no longer matches the one AIDA read.")
    }
    if ref == "r" { return root }
    guard ref.hasPrefix("r.") else { throw OperationError("That control reference is not one AIDA issued.") }
    return try descend(root, String(ref.dropFirst(2)))
}

private func descend(_ root: AXUIElement, _ path: String) throws -> AXUIElement {
    var current = root
    for part in path.split(separator: ".") {
        guard let index = Int(part) else { throw OperationError("That control reference is malformed.") }
        let children = axChildren(current)
        guard index >= 0, index < children.count else {
            throw OperationError("The control is gone from this window. Read it again.")
        }
        current = children[index]
    }
    return current
}

private func verify(_ element: AXUIElement, expected: String?) throws {
    guard let expected, !expected.isEmpty else {
        throw OperationError("A control reference needs the fingerprint from the read that produced it.")
    }
    guard fingerprint(element, frame(of: element)) == expected else {
        throw OperationError("That control changed after AIDA read it, so nothing was done. Read the window again.")
    }
}

private func act(_ request: Request, target: Target) throws -> [String: Any] {
    guard AXIsProcessTrusted() else {
        throw OperationError("Allow AIDA in macOS Accessibility settings before controlling a window.")
    }
    let app = AXUIElementCreateApplication(target.pid)
    AXUIElementSetMessagingTimeout(app, 1.0)
    let element = try resolve(app, target: target, ref: request.ref)
    try verify(element, expected: request.fp)
    let role = axString(element, kAXRoleAttribute as CFString) ?? "AXUnknown"

    if request.action == "press" {
        guard actions(of: element).contains(kAXPressAction as String) else {
            throw OperationError("This control does not provide an Accessibility press action.")
        }
        guard AXUIElementPerformAction(element, kAXPressAction as CFString) == .success else {
            throw OperationError("The selected control could not be pressed.")
        }
        return ["ok": true, "pressed": ["ref": request.ref ?? "", "role": role,
                                        "title": clipped(axString(element, kAXTitleAttribute as CFString), 90) ?? ""]]
    }

    guard let text = request.text, !text.isEmpty, text.utf8.count <= 4000 else {
        throw OperationError("There was no text to type.")
    }
    guard axString(element, kAXSubroleAttribute as CFString) != (kAXSecureTextFieldSubrole as String) else {
        throw OperationError("AIDA will not write into a secure text field.")
    }
    guard ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].contains(role) else {
        throw OperationError("That control is not a text field AIDA can write.")
    }
    var writable = DarwinBoolean(false)
    if AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &writable) == .success,
       writable.boolValue,
       AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, text as CFString) == .success {
        return ["ok": true, "typed": text.utf8.count, "via": "value"]
    }
    if AXUIElementIsAttributeSettable(element, kAXSelectedTextAttribute as CFString, &writable) == .success,
       writable.boolValue,
       AXUIElementSetAttributeValue(element, kAXSelectedTextAttribute as CFString, text as CFString) == .success {
        return ["ok": true, "typed": text.utf8.count, "via": "selected"]
    }
    throw OperationError("The selected control does not accept Accessibility text insertion.")
}

private func input(_ request: Request, target: Target) throws -> [String: Any] {
    guard AXIsProcessTrusted() else {
        throw OperationError("Allow AIDA in macOS Accessibility settings before controlling a window.")
    }
    let app = AXUIElementCreateApplication(target.pid)
    AXUIElementSetMessagingTimeout(app, 1.0)
    if request.action == "click" {
        guard let x = request.x, let y = request.y,
              (0...1).contains(x), (0...1).contains(y),
              let previous = request.frame, previous == target.coordinates else {
            throw OperationError("The window moved. Capture it again before clicking.")
        }
        let point = CGPoint(x: target.frame.minX + target.frame.width * x,
                            y: target.frame.minY + target.frame.height * y)
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success,
              let element = hit, exactWindow(of: element, target: target) else {
            throw OperationError("AIDA could not resolve a control in the shared window at that point.")
        }
        var candidate = element
        for _ in 0..<5 {
            var actions: CFArray?
            if AXUIElementCopyActionNames(candidate, &actions) == .success,
               (actions as? [String])?.contains(kAXPressAction as String) == true {
                guard AXUIElementPerformAction(candidate, kAXPressAction as CFString) == .success else {
                    throw OperationError("The selected control could not be pressed.")
                }
                return ["ok": true]
            }
            guard let parent = asElement(readAttribute(candidate, kAXParentAttribute as CFString)),
                  exactWindow(of: parent, target: target) else { break }
            candidate = parent
        }
        throw OperationError("This control does not provide an Accessibility press action.")
    }

    guard let text = request.text, !text.isEmpty, text.utf8.count <= 4000,
          NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid,
          let field = asElement(readAttribute(app, kAXFocusedUIElementAttribute as CFString)),
          exactWindow(of: field, target: target),
          let role = readAttribute(field, kAXRoleAttribute as CFString) as? String,
          [kAXTextFieldRole as String, kAXTextAreaRole as String].contains(role),
          (readAttribute(field, kAXSubroleAttribute as CFString) as? String) != (kAXSecureTextFieldSubrole as String) else {
        throw OperationError("Focus an editable, non-password field in the shared window before typing.")
    }
    var writable = DarwinBoolean(false)
    guard AXUIElementIsAttributeSettable(field, kAXSelectedTextAttribute as CFString, &writable) == .success,
          writable.boolValue,
          AXUIElementSetAttributeValue(field, kAXSelectedTextAttribute as CFString, text as CFString) == .success else {
        throw OperationError("The focused control does not accept Accessibility text insertion.")
    }
    return ["ok": true]
}

@available(macOS 14.0, *)
private func capture(_ target: Target) async throws -> [String: Any] {
    guard CGPreflightScreenCaptureAccess() else {
        throw OperationError("Allow AIDA in macOS Screen Recording settings to capture a window.")
    }
    let available = try await SCShareableContent.current
    guard let window = available.windows.first(where: {
        $0.windowID == target.window && $0.owningApplication?.processID == target.pid && $0.isOnScreen
    }) else { throw OperationError("The shared window is no longer visible.") }
    let filter = SCContentFilter(desktopIndependentWindow: window)
    let config = SCStreamConfiguration()
    let frame = window.frame
    let scale = min(1, 1152 / max(frame.width, frame.height))
    config.width = Int((frame.width * scale).rounded())
    config.height = Int((frame.height * scale).rounded())
    config.showsCursor = false
    config.ignoreShadowsSingleWindow = true
    let image: CGImage = try await withCheckedThrowingContinuation { continuation in
        SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { image, error in
            if let image { continuation.resume(returning: image) }
            else { continuation.resume(throwing: error ?? OperationError("The window could not be captured.")) }
        }
    }
    guard visibleWindows().contains(where: {
        $0.window == target.window && $0.pid == target.pid && $0.launch == target.launch && $0.frame == target.frame
    }), let jpeg = NSBitmapImageRep(cgImage: image).representation(using: .jpeg, properties: [.compressionFactor: 0.72]),
          jpeg.count <= 1_000_000 else {
        throw OperationError("The window changed while it was captured. Capture it again.")
    }
    return [
        "ok": true, "name": target.name, "width": image.width, "height": image.height,
        "frame": target.coordinates, "image_base64": jpeg.base64EncodedString(), "mime_type": "image/jpeg",
    ]
}

@main
private struct ComputerUse {
    static func main() async {
        do {
            guard let line = readLine(), line.utf8.count <= 24_000 else {
                throw OperationError("Invalid window request.")
            }
            let request = try JSONDecoder().decode(Request.self, from: Data(line.utf8))
            let result: [String: Any]
            if request.action == "list" {
                // Inventory only: never inspect an unshared window to guess a global read tier.
                result = [
                    "targets": visibleWindows().prefix(80).map(\.json),
                    "accessibility": AXIsProcessTrusted(),
                    "screen_recording": CGPreflightScreenCaptureAccess(),
                ]
            } else {
                guard let target = visibleWindows().first(where: {
                    $0.window == request.window && $0.pid == request.pid && $0.launch == request.launch
                }) else { throw OperationError("The shared window has closed or is no longer visible.") }
                if let deadline = request.deadline, Date().timeIntervalSince1970 * 1000 >= deadline {
                    throw OperationError("This window operation expired before it could run.")
                }
                switch request.action {
                case "capture":
                    if #available(macOS 14.0, *) { result = try await capture(target) }
                    else { throw OperationError("Selected-window screenshots require macOS 14 or later.") }
                case "tree":
                    result = try tree(request, target: target)
                case "press", "write":
                    result = try act(request, target: target)
                case "click", "type":
                    result = try input(request, target: target)
                default:
                    throw OperationError("Unknown window action.")
                }
            }
            output(result)
        } catch let failure as OperationError {
            output(["ok": false, "error": failure.message])
        } catch {
            output(["ok": false, "error": "macOS could not complete the selected-window operation."])
        }
    }

    static func output(_ value: [String: Any]) {
        // An empty stdout reads as "unreadable answer" to the wrapper and hides what failed, so a reply
        // that cannot be encoded still says so.
        guard let data = try? JSONSerialization.data(withJSONObject: value) else {
            FileHandle.standardOutput.write(Data(#"{"ok":false,"error":"The window reply could not be encoded."}"#.utf8))
            return
        }
        FileHandle.standardOutput.write(data)
    }
}
