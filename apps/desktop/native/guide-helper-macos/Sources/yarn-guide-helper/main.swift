import Foundation

#if os(macOS)
import AppKit
import ApplicationServices
import CoreGraphics
import Vision
#endif

// Line-delimited JSON event emitter (protocol v1)
func emit(_ dict: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(dict),
          let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
          let line = String(data: data, encoding: .utf8) else {
        return
    }
    print(line)
    fflush(stdout)
}

func checkPermissions() -> [String: Any] {
    #if os(macOS)
    let screenGranted = CGPreflightScreenCaptureAccess()
    let axGranted = AXIsProcessTrusted()
    let inputGranted = axGranted
    return [
        "type": "permissions.status",
        "screen": screenGranted ? "granted" : "denied",
        "accessibility": axGranted ? "granted" : "denied",
        "inputMonitoring": inputGranted ? "granted" : "denied",
        "elevatedWarning": false
    ]
    #else
    return [
        "type": "permissions.status",
        "screen": "unsupported",
        "accessibility": "unsupported",
        "inputMonitoring": "unsupported",
        "elevatedWarning": false
    ]
    #endif
}

func openPermissionPane(kind: String) {
    #if os(macOS)
    let target: String
    switch kind {
    case "screen":
        target = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
    case "accessibility":
        target = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
    case "input":
        target = "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent"
    default:
        return
    }
    if let url = URL(string: target) {
        NSWorkspace.shared.open(url)
    }
    #endif
}

#if os(macOS)
func inspectElement(at point: CGPoint, screenBounds: CGRect) -> [String: Any] {
    let systemWide = AXUIElementCreateSystemWide()
    var elementRef: AXUIElement?
    let err = AXUIElementCopyElementAtPosition(systemWide, Float(point.x), Float(point.y), &elementRef)
    guard err == .success, let element = elementRef else {
        return [
            "elementRole": "unknown",
            "confidence": 0.25,
            "isSecureField": false
        ]
    }

    func copyString(_ attr: CFString) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attr, &value) == .success,
              let str = value as? String, !str.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        return str.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    let role = copyString(kAXRoleAttribute as CFString) ?? "control"
    let subrole = copyString(kAXSubroleAttribute as CFString) ?? ""
    // Never read values from password / secure text fields
    let isSecure = subrole == "AXSecureTextField" || role == "AXSecureTextField"
    let title = copyString(kAXTitleAttribute as CFString)
        ?? copyString(kAXDescriptionAttribute as CFString)

    var result: [String: Any] = [
        "elementRole": role,
        "isSecureField": isSecure,
        "confidence": (title != nil) ? 0.92 : 0.45
    ]
    if let title { result["elementLabel"] = title }

    // Normalize frame into [0..1] relative to display bounds
    var posVal: CFTypeRef?
    var sizeVal: CFTypeRef?
    if AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posVal) == .success,
       AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeVal) == .success,
       let posAx = posVal, let sizeAx = sizeVal {
        var origin = CGPoint.zero
        var size = CGSize.zero
        if CFGetTypeID(posAx) == AXValueGetTypeID(),
           CFGetTypeID(sizeAx) == AXValueGetTypeID(),
           AXValueGetValue(posAx as! AXValue, .cgPoint, &origin),
           AXValueGetValue(sizeAx as! AXValue, .cgSize, &size),
           screenBounds.width > 0, screenBounds.height > 0 {
            let nx = max(0.0, min(1.0, (origin.x - screenBounds.origin.x) / screenBounds.width))
            let ny = max(0.0, min(1.0, (origin.y - screenBounds.origin.y) / screenBounds.height))
            let nw = max(0.01, min(1.0 - nx, size.width / screenBounds.width))
            let nh = max(0.01, min(1.0 - ny, size.height / screenBounds.height))
            result["frame"] = ["x": nx, "y": ny, "w": nw, "h": nh]
        }
    }

    let cx = max(0.0, min(1.0, (point.x - screenBounds.origin.x) / max(1.0, screenBounds.width)))
    let cy = max(0.0, min(1.0, (point.y - screenBounds.origin.y) / max(1.0, screenBounds.height)))
    result["clickPoint"] = ["x": cx, "y": cy]
    return result
}

func runLocalOcr(imagePath: String) -> [[String: Any]] {
    let url = URL(fileURLWithPath: imagePath)
    guard let image = NSImage(contentsOf: url),
          let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        return []
    }
    var blocks: [[String: Any]] = []
    let request = VNRecognizeTextRequest { req, _ in
        guard let obs = req.results as? [VNRecognizedTextObservation] else { return }
        for item in obs.prefix(40) {
            guard let top = item.topCandidates(1).first else { continue }
            let box = item.boundingBox
            // Vision origin is bottom-left; flip Y to top-left normalized [0..1]
            let y = max(0.0, min(1.0, 1.0 - box.origin.y - box.size.height))
            blocks.append([
                "text": top.string,
                "box": [
                    "x": max(0.0, min(1.0, box.origin.x)),
                    "y": y,
                    "w": max(0.01, min(1.0, box.size.width)),
                    "h": max(0.01, min(1.0, box.size.height))
                ]
            ])
        }
    }
    request.recognitionLevel = .fast
    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    try? handler.perform([request])
    return blocks
}
#endif

// Main JSONL stdio loop
var activeSessionId: String?
var paused = false
var seq = 0
var sessionStartMs: Int64 = 0

func nowMs() -> Int64 {
    Int64(Date().timeIntervalSince1970 * 1000)
}

emit([
    "type": "ready",
    "protocolVersion": 1,
    "platform": "darwin",
    "ocrAvailable": true
])

while let line = readLine() {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    guard let data = trimmed.data(using: .utf8),
          let msg = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let type = msg["type"] as? String else {
        emit(["type": "warning", "code": "bad_command", "message": "Ignored malformed JSON command."])
        continue
    }

    switch type {
    case "permissions.check":
        emit(checkPermissions())
    case "permissions.open":
        let kind = (msg["kind"] as? String) ?? ""
        openPermissionPane(kind: kind)
    case "capture.start":
        activeSessionId = msg["sessionId"] as? String
        paused = false
        seq = 0
        sessionStartMs = nowMs()
    case "capture.pause":
        paused = true
    case "capture.resume":
        paused = false
    case "capture.addManualStep":
        guard let sessionId = activeSessionId, !paused else { break }
        seq += 1
        var evt: [String: Any] = [
            "type": "step.captured",
            "sessionId": sessionId,
            "seq": seq,
            "timestampMs": max(0, nowMs() - sessionStartMs),
            "kind": "manual",
            "appName": "Manual Step",
            "elementRole": "manual",
            "elementLabel": "Step \(seq)",
            "confidence": 1.0,
            "frameDiff": 1.0
        ]
        #if os(macOS)
        if AXIsProcessTrusted() {
            let mouseLoc = NSEvent.mouseLocation
            let bounds = NSScreen.main?.frame ?? CGRect(x: 0, y: 0, width: 1280, height: 720)
            // Flip AppKit bottom-left Y to Quartz top-left Y for AX lookup
            let axPoint = CGPoint(x: mouseLoc.x, y: bounds.height - mouseLoc.y)
            let axInfo = inspectElement(at: axPoint, screenBounds: bounds)
            for (k, v) in axInfo { evt[k] = v }
        } else {
            evt["elementRole"] = "unknown"
            evt["confidence"] = 0.25
            evt["isSecureField"] = false
        }
        #endif
        emit(evt)
    case "capture.stop":
        if let sessionId = activeSessionId {
            emit(["type": "stopped", "sessionId": sessionId, "totalEvents": seq])
        }
        activeSessionId = nil
        paused = false
    case "ocr.scan":
        let requestId = (msg["requestId"] as? String) ?? ""
        let imagePath = (msg["imagePath"] as? String) ?? ""
        #if os(macOS)
        let blocks = runLocalOcr(imagePath: imagePath)
        emit(["type": "ocr.result", "requestId": requestId, "blocks": blocks])
        #else
        emit(["type": "ocr.result", "requestId": requestId, "blocks": []])
        #endif
    default:
        emit(["type": "warning", "code": "unknown_command", "message": "Unknown command: \(type)"])
    }
}
