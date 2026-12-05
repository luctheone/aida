// Native vector rasterization of aida-sigil.svg. No screenshots or remote art.
import AppKit
import CoreGraphics
import Foundation

let destination = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "/private/tmp/aida-sigil-render")
try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)
let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
func color(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1) -> CGColor {
    return CGColor(colorSpace: colorSpace, components: [r / 255, g / 255, b / 255, a])!
}
let surface = CGGradient(colorsSpace: colorSpace, colors: [color(41, 41, 41), color(19, 19, 19)] as CFArray, locations: [0, 1])!
let gold = CGGradient(colorsSpace: colorSpace, colors: [color(240, 216, 173), color(185, 128, 62)] as CFArray, locations: [0, 1])!

func render(_ pixels: Int, filename: String) throws {
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    let graphics = NSGraphicsContext(bitmapImageRep: rep)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = graphics
    let ctx = graphics.cgContext
    ctx.clear(CGRect(x: 0, y: 0, width: pixels, height: pixels))
    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    ctx.scaleBy(x: CGFloat(pixels) / 1024, y: CGFloat(pixels) / 1024)
    ctx.translateBy(x: 0, y: 1024)
    ctx.scaleBy(x: 1, y: -1)

    let shell = CGPath(roundedRect: CGRect(x: 48, y: 48, width: 928, height: 928), cornerWidth: 218, cornerHeight: 218, transform: nil)
    ctx.saveGState()
    ctx.addPath(shell)
    ctx.clip()
    ctx.drawLinearGradient(surface, start: CGPoint(x: 140, y: 80), end: CGPoint(x: 850, y: 960), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
    ctx.restoreGState()
    ctx.addPath(shell)
    ctx.setStrokeColor(color(255, 255, 255, 0.08))
    ctx.setLineWidth(2)
    ctx.strokePath()

    // Small dock/menu sizes receive a minimum optical line weight.
    let lineWidth = max(21, 1024 / CGFloat(pixels) * 0.95)
    func stroke(_ path: CGPath, alpha: CGFloat = 1) {
        ctx.saveGState()
        ctx.addPath(path)
        ctx.setLineWidth(lineWidth)
        ctx.setLineCap(.round)
        ctx.setLineJoin(.round)
        ctx.replacePathWithStrokedPath()
        ctx.clip()
        ctx.setAlpha(alpha)
        ctx.drawLinearGradient(gold, start: CGPoint(x: 330, y: 190), end: CGPoint(x: 700, y: 850), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
        ctx.restoreGState()
    }
    let axis = CGMutablePath()
    axis.move(to: CGPoint(x: 512, y: 188))
    axis.addLine(to: CGPoint(x: 512, y: 836))
    stroke(axis, alpha: 0.85)
    let triangle = CGMutablePath()
    triangle.move(to: CGPoint(x: 512, y: 220))
    triangle.addLine(to: CGPoint(x: 772, y: 658))
    triangle.addLine(to: CGPoint(x: 252, y: 658))
    triangle.closeSubpath()
    stroke(triangle)
    graphics.flushGraphics()
    NSGraphicsContext.restoreGraphicsState()
    guard let png = rep.representation(using: .png, properties: [:]) else {
        throw NSError(domain: "AIDAIcon", code: 1, userInfo: [NSLocalizedDescriptionKey: "PNG encoding failed"])
    }
    try png.write(to: destination.appendingPathComponent(filename), options: .atomic)
}

let files: [(Int, String)] = [
    (16, "icon_16x16.png"), (32, "icon_16x16@2x.png"),
    (32, "icon_32x32.png"), (64, "icon_32x32@2x.png"),
    (128, "icon_128x128.png"), (256, "icon_128x128@2x.png"),
    (256, "icon_256x256.png"), (512, "icon_256x256@2x.png"),
    (512, "icon_512x512.png"), (1024, "icon_512x512@2x.png"),
    (1024, "aida.png")
]
for (size, name) in files { try render(size, filename: name) }
print("Rendered \(files.count) native sigil PNG assets")
