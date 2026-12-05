import Foundation
import Speech

// This helper receives an already-recorded, bounded WAV file. It never opens a
// microphone, writes transcripts or permits Speech's network recognition path.
func emit(_ value: [String: Any]) {
    guard let bytes = try? JSONSerialization.data(withJSONObject: value),
          let string = String(data: bytes, encoding: .utf8) else { return }
    print(string)
    fflush(stdout)
}

let arguments = Array(CommandLine.arguments.dropFirst())
let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
let supported = recognizer?.supportsOnDeviceRecognition == true

if arguments == ["--status"] {
    let permission: String
    switch SFSpeechRecognizer.authorizationStatus() {
    case .authorized: permission = "authorized"
    case .denied: permission = "denied"
    case .restricted: permission = "restricted"
    case .notDetermined: permission = "not-determined"
    @unknown default: permission = "unknown"
    }
    emit(["available": supported && permission != "denied" && permission != "restricted",
          "on_device_supported": supported, "permission": permission,
          "local_only": true, "locale": "en-US"])
    exit(0)
}

guard arguments.count == 2, arguments[0] == "--transcribe" else {
    emit(["error": "Unsupported speech helper operation."])
    exit(2)
}
guard supported, let recognizer = recognizer else {
    emit(["error": "On-device English speech recognition is unavailable. Enable English Dictation in macOS settings; no cloud fallback was used."])
    exit(3)
}

let audioURL = URL(fileURLWithPath: arguments[1])
var finished = false
var task: SFSpeechRecognitionTask?
var exitStatus: Int32 = 1
let deadline = Date().addingTimeInterval(55)

func fail(_ message: String) {
    guard !finished else { return }
    emit(["error": message])
    exitStatus = 1
    finished = true
}

SFSpeechRecognizer.requestAuthorization { permission in
    DispatchQueue.main.async {
        guard permission == .authorized else {
            fail("Speech recognition permission was not granted. Allow AIDA in macOS Privacy & Security → Speech Recognition.")
            return
        }
        // Recheck immediately before creating the request; the local-only flag
        // is meaningful only on a recognizer reporting on-device support.
        guard recognizer.supportsOnDeviceRecognition else {
            fail("On-device recognition became unavailable; no cloud fallback was used.")
            return
        }
        let request = SFSpeechURLRecognitionRequest(url: audioURL)
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = false
        request.taskHint = .dictation
        task = recognizer.recognitionTask(with: request) { result, error in
            guard !finished else { return }
            if let result = result, result.isFinal {
                let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty else { fail("No speech was recognized. Try recording again."); return }
                emit(["text": text, "local_only": true])
                exitStatus = 0
                finished = true
            } else if error != nil {
                fail("On-device speech recognition could not complete. Check English Dictation availability and try again.")
            }
        }
    }
}

while !finished && Date() < deadline {
    RunLoop.main.run(until: Date().addingTimeInterval(0.05))
}
if !finished { fail("On-device transcription reached its time limit.") }
task?.cancel()
exit(exitStatus)
