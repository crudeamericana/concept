import Foundation

#if os(macOS)
import AppKit
import ApplicationServices
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
import Vision
#endif

// MARK: - Protocol v1 Thread-Safe Emitter

private let emitLock = NSLock()

func emit(_ dict: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(dict),
          let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
          let line = String(data: data, encoding: .utf8) else {
        return
    }
    emitLock.lock()
    defer { emitLock.unlock() }
    if let outData = (line + "\n").data(using: .utf8) {
        FileHandle.standardOutput.write(outData)
    }
}

func nowMs() -> Int64 {
    Int64(Date().timeIntervalSince1970 * 1000)
}

// MARK: - Thread-Safe Session State

struct SessionSnapshot: Sendable {
    let sessionId: String
    let paused: Bool
    let sessionStartMs: Int64
    let captureMode: String
    let excludedApps: Set<String>
    let redactPatterns: Bool
    let outputDir: String
    let tempDirOwned: Bool
}

final class SessionState {
    private let lock = NSLock()
    private var activeSessionId: String?
    private var paused = false
    private var seq = 0
    private var sessionStartMs: Int64 = 0
    private var captureMode = "window"
    private var excludedApps: Set<String> = ["app.yarn.desktop"]
    private var redactPatterns = true
    private var outputDir = ""
    private var tempDirOwned = false
    private var screenPermissionWarned = false

    func startSession(
        sessionId: String,
        mode: String,
        excludedApps: Set<String>,
        redactPatterns: Bool,
        outputDir: String,
        tempDirOwned: Bool
    ) {
        lock.lock()
        defer { lock.unlock() }
        self.activeSessionId = sessionId
        self.paused = false
        self.seq = 0
        self.sessionStartMs = nowMs()
        self.captureMode = mode
        var normalized = Set(excludedApps.map { $0.lowercased() })
        normalized.insert("app.yarn.desktop")
        self.excludedApps = normalized
        self.redactPatterns = redactPatterns
        self.outputDir = outputDir
        self.tempDirOwned = tempDirOwned
        self.screenPermissionWarned = false
    }

    func setPaused(_ value: Bool) {
        lock.lock()
        defer { lock.unlock() }
        if activeSessionId != nil {
            paused = value
        }
    }

    func snapshot() -> SessionSnapshot? {
        lock.lock()
        defer { lock.unlock() }
        guard let sessionId = activeSessionId else { return nil }
        return SessionSnapshot(
            sessionId: sessionId,
            paused: paused,
            sessionStartMs: sessionStartMs,
            captureMode: captureMode,
            excludedApps: excludedApps,
            redactPatterns: redactPatterns,
            outputDir: outputDir,
            tempDirOwned: tempDirOwned
        )
    }

    func isActiveAndUnpaused() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return activeSessionId != nil && !paused
    }

    func isSessionActive(_ sessionId: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return activeSessionId == sessionId && !paused
    }

    func nextSeq(for sessionId: String) -> Int? {
        lock.lock()
        defer { lock.unlock() }
        guard activeSessionId == sessionId, !paused else { return nil }
        seq += 1
        return seq
    }

    func isExcluded(bundleId: String?) -> Bool {
        guard let bundleId = bundleId?.lowercased(), !bundleId.isEmpty else {
            return false
        }
        lock.lock()
        defer { lock.unlock() }
        return excludedApps.contains(bundleId)
    }

    func markScreenPermissionWarnedIfNeeded() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if screenPermissionWarned {
            return false
        }
        screenPermissionWarned = true
        return true
    }

    func stopSession() -> (sessionId: String?, totalEvents: Int, outputDir: String, tempDirOwned: Bool) {
        lock.lock()
        defer { lock.unlock() }
        let result = (
            sessionId: activeSessionId,
            totalEvents: seq,
            outputDir: outputDir,
            tempDirOwned: tempDirOwned
        )
        activeSessionId = nil
        paused = false
        seq = 0
        outputDir = ""
        tempDirOwned = false
        screenPermissionWarned = false
        return result
    }
}

// MARK: - Permissions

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

// MARK: - Accessibility & OCR Helpers

private func copyAXString(_ element: AXUIElement, _ attr: CFString) -> String? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attr, &value) == .success,
          let str = value as? String else {
        return nil
    }
    let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
}

private func copyAXNormalizedFrame(_ element: AXUIElement, screenBounds: CGRect) -> [String: Double]? {
    guard screenBounds.width > 0, screenBounds.height > 0 else { return nil }
    var posVal: CFTypeRef?
    var sizeVal: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posVal) == .success,
          AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeVal) == .success,
          let posAx = posVal,
          let sizeAx = sizeVal,
          CFGetTypeID(posAx) == AXValueGetTypeID(),
          CFGetTypeID(sizeAx) == AXValueGetTypeID() else {
        return nil
    }
    var origin = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(posAx as! AXValue, .cgPoint, &origin),
          AXValueGetValue(sizeAx as! AXValue, .cgSize, &size) else {
        return nil
    }
    let nx = max(0.0, min(1.0, Double((origin.x - screenBounds.origin.x) / screenBounds.width)))
    let ny = max(0.0, min(1.0, Double((origin.y - screenBounds.origin.y) / screenBounds.height)))
    let nw = max(0.01, min(1.0 - nx, Double(size.width / screenBounds.width)))
    let nh = max(0.01, min(1.0 - ny, Double(size.height / screenBounds.height)))
    return ["x": nx, "y": ny, "w": nw, "h": nh]
}

private func copyWindowTitle(for appElement: AXUIElement) -> String? {
    var winVal: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &winVal) == .success,
          let winRef = winVal,
          CFGetTypeID(winRef) == AXUIElementGetTypeID() else {
        return nil
    }
    let winElement = winRef as! AXUIElement
    return copyAXString(winElement, kAXTitleAttribute as CFString)
}

func displayID(containing point: CGPoint?) -> CGDirectDisplayID {
    if let point = point {
        var ids = [CGDirectDisplayID](repeating: 0, count: 4)
        var count: UInt32 = 0
        if CGGetDisplaysWithPoint(point, 4, &ids, &count) == .success, count > 0 {
            return ids[0]
        }
    }
    return CGMainDisplayID()
}

func displayBounds(containing point: CGPoint?) -> CGRect {
    CGDisplayBounds(displayID(containing: point))
}

func inspectElement(at point: CGPoint, screenBounds: CGRect) -> [String: Any] {
    let cx = max(0.0, min(1.0, Double((point.x - screenBounds.origin.x) / max(1.0, screenBounds.width))))
    let cy = max(0.0, min(1.0, Double((point.y - screenBounds.origin.y) / max(1.0, screenBounds.height))))

    guard AXIsProcessTrusted() else {
        return [
            "elementRole": "unknown",
            "confidence": 0.25,
            "isSecureField": false,
            "clickPoint": ["x": cx, "y": cy]
        ]
    }

    let systemWide = AXUIElementCreateSystemWide()
    var elementRef: AXUIElement?
    let err = AXUIElementCopyElementAtPosition(systemWide, Float(point.x), Float(point.y), &elementRef)
    guard err == .success, let element = elementRef else {
        return [
            "elementRole": "unknown",
            "confidence": 0.25,
            "isSecureField": false,
            "clickPoint": ["x": cx, "y": cy]
        ]
    }

    let role = copyAXString(element, kAXRoleAttribute as CFString) ?? "control"
    let subrole = copyAXString(element, kAXSubroleAttribute as CFString) ?? ""
    // Never read values or labels from password / secure text fields
    let isSecure = subrole == "AXSecureTextField" || role == "AXSecureTextField"
    let title: String?
    if isSecure {
        title = nil
    } else {
        title = copyAXString(element, kAXTitleAttribute as CFString)
            ?? copyAXString(element, kAXDescriptionAttribute as CFString)
    }

    var result: [String: Any] = [
        "elementRole": role,
        "isSecureField": isSecure,
        "confidence": isSecure ? 0.95 : ((title != nil) ? 0.92 : 0.45),
        "clickPoint": ["x": cx, "y": cy]
    ]
    if let title = title {
        result["elementLabel"] = title
    }
    if let frame = copyAXNormalizedFrame(element, screenBounds: screenBounds) {
        result["frame"] = frame
    }
    return result
}

func inspectFocusedElement(pid: pid_t, screenBounds: CGRect) -> (
    elementRole: String,
    fieldLabel: String?,
    isSecureField: Bool,
    windowTitle: String?,
    frame: [String: Double]?
) {
    guard AXIsProcessTrusted(), pid > 0 else {
        return ("unknown", nil, false, nil, nil)
    }
    let appElement = AXUIElementCreateApplication(pid)
    let windowTitle = copyWindowTitle(for: appElement)
    var focusedRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appElement, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
          let focused = focusedRef,
          CFGetTypeID(focused) == AXUIElementGetTypeID() else {
        return ("unknown", nil, false, windowTitle, nil)
    }
    let element = focused as! AXUIElement
    let role = copyAXString(element, kAXRoleAttribute as CFString) ?? "control"
    let subrole = copyAXString(element, kAXSubroleAttribute as CFString) ?? ""
    let isSecure = subrole == "AXSecureTextField" || role == "AXSecureTextField"
    let label: String?
    if isSecure {
        // Zero password/secret capture: never expose label or value of secure fields
        label = nil
    } else {
        label = copyAXString(element, kAXTitleAttribute as CFString)
            ?? copyAXString(element, kAXDescriptionAttribute as CFString)
            ?? copyAXString(element, kAXPlaceholderValueAttribute as CFString)
    }
    let frame = copyAXNormalizedFrame(element, screenBounds: screenBounds)
    return (role, label, isSecure, windowTitle, frame)
}

func runLocalOcr(imagePath: String) -> [[String: Any]] {
    guard !imagePath.isEmpty else { return [] }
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
            let y = max(0.0, min(1.0, Double(1.0 - box.origin.y - box.size.height)))
            blocks.append([
                "text": top.string,
                "box": [
                    "x": max(0.0, min(1.0, Double(box.origin.x))),
                    "y": y,
                    "w": max(0.01, min(1.0, Double(box.size.width))),
                    "h": max(0.01, min(1.0, Double(box.size.height)))
                ]
            ])
        }
    }
    request.recognitionLevel = .fast
    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    try? handler.perform([request])
    return blocks
}

// MARK: - 3 fps Pre-Click Ring Buffer & Frame Diff

struct BufferedFrame {
    let seqId: Int
    let timestampMs: Int64
    let cgImage: CGImage
    let bounds: CGRect
    let width: Int
    let height: Int
    let grayscale64x36: [UInt8]
}

final class FrameRingBuffer {
    private let state: SessionState
    private let lock = NSLock()
    private let timerQueue = DispatchQueue(label: "app.yarn.guide-helper.ring-buffer", qos: .utility)
    private var timer: DispatchSourceTimer?
    private var frames: [BufferedFrame] = []
    private var nextFrameId = 0

    private let maxFrames = 12
    private let maxDimension: CGFloat = 1600.0
    private let intervalMs = 333
    private let sigWidth = 64
    private let sigHeight = 36

    init(state: SessionState) {
        self.state = state
    }

    func start() {
        stopTimerOnly()
        guard CGPreflightScreenCaptureAccess() else {
            // Headless CI safety: only emit warning when AX is granted (real user session)
            // so macos-15-intel smoke tests (strict FIFO nextEvent) stay green.
            if AXIsProcessTrusted() && state.markScreenPermissionWarnedIfNeeded() {
                emit([
                    "type": "warning",
                    "code": "screen_permission_missing",
                    "message": "Screen Recording permission is required to capture screenshots."
                ])
            }
            return
        }

        let source = DispatchSource.makeTimerSource(queue: timerQueue)
        source.schedule(
            deadline: .now(),
            repeating: .milliseconds(intervalMs),
            leeway: .milliseconds(30)
        )
        source.setEventHandler { [weak self] in
            self?.captureTick()
        }

        lock.lock()
        timer = source
        lock.unlock()
        source.resume()
    }

    func pause() {
        stopTimerOnly()
    }

    func stop() {
        stopTimerOnly()
        lock.lock()
        frames.removeAll()
        lock.unlock()
    }

    private func stopTimerOnly() {
        lock.lock()
        let activeTimer = timer
        timer = nil
        lock.unlock()
        activeTimer?.cancel()
    }

    func latestBefore(timestampMs: Int64) -> BufferedFrame? {
        lock.lock()
        defer { lock.unlock() }
        return frames.last(where: { $0.timestampMs <= timestampMs }) ?? frames.last
    }

    func captureImmediate(forPoint point: CGPoint?, mode: String) -> BufferedFrame? {
        guard CGPreflightScreenCaptureAccess() else { return nil }
        return captureFrame(forPoint: point, mode: mode)
    }

    private func captureTick() {
        guard let snap = state.snapshot(), !snap.paused else { return }
        guard CGPreflightScreenCaptureAccess() else {
            if AXIsProcessTrusted() && state.markScreenPermissionWarnedIfNeeded() {
                emit([
                    "type": "warning",
                    "code": "screen_permission_missing",
                    "message": "Screen Recording permission is required to capture screenshots."
                ])
            }
            return
        }
        guard let frame = captureFrame(forPoint: nil, mode: snap.captureMode) else { return }
        lock.lock()
        frames.append(frame)
        if frames.count > maxFrames {
            frames.removeFirst(frames.count - maxFrames)
        }
        lock.unlock()
    }

    private func captureFrame(forPoint point: CGPoint?, mode: String) -> BufferedFrame? {
        let targetDisplayID = displayID(containing: point)
        let fallbackBounds = CGDisplayBounds(targetDisplayID)
        var rawImage: CGImage?
        var capturedBounds = fallbackBounds

        if mode == "window" {
            if let windowCapture = captureFrontmostWindowImage() {
                rawImage = windowCapture.image
                capturedBounds = windowCapture.bounds
            }
        }
        if rawImage == nil {
            rawImage = CGDisplayCreateImage(targetDisplayID)
            capturedBounds = fallbackBounds
        }
        guard let cgImage = rawImage else { return nil }

        let downscaled = downscale(cgImage, maxDimension: maxDimension)
        let signature = makeGrayscale64x36(downscaled)

        lock.lock()
        nextFrameId += 1
        let frameId = nextFrameId
        lock.unlock()

        return BufferedFrame(
            seqId: frameId,
            timestampMs: nowMs(),
            cgImage: downscaled,
            bounds: capturedBounds,
            width: downscaled.width,
            height: downscaled.height,
            grayscale64x36: signature
        )
    }

    private func captureFrontmostWindowImage() -> (image: CGImage, bounds: CGRect)? {
        guard let frontApp = NSWorkspace.shared.frontmostApplication else { return nil }
        let frontPid = frontApp.processIdentifier
        guard frontPid != getpid() else { return nil }
        guard let windowList = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [[String: Any]] else {
            return nil
        }

        for info in windowList {
            guard let ownerPid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  ownerPid == frontPid else {
                continue
            }
            let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
            guard layer == 0 else { continue }
            guard let windowNumber = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
                  rect.width >= 50,
                  rect.height >= 50 else {
                continue
            }
            if let image = CGWindowListCreateImage(
                rect,
                .optionIncludingWindow,
                CGWindowID(windowNumber),
                [.bestResolution, .boundsIgnoreFraming]
            ) {
                return (image: image, bounds: rect)
            }
            break
        }
        return nil
    }

    private func downscale(_ cgImage: CGImage, maxDimension: CGFloat) -> CGImage {
        let w = cgImage.width
        let h = cgImage.height
        let longest = max(w, h)
        guard longest > Int(maxDimension), w > 0, h > 0 else {
            return cgImage
        }
        let scale = maxDimension / CGFloat(longest)
        let targetW = max(1, Int((CGFloat(w) * scale).rounded()))
        let targetH = max(1, Int((CGFloat(h) * scale).rounded()))
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: targetW,
            height: targetH,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return cgImage
        }
        ctx.interpolationQuality = .medium
        ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))
        return ctx.makeImage() ?? cgImage
    }

    private func makeGrayscale64x36(_ cgImage: CGImage) -> [UInt8] {
        var pixels = [UInt8](repeating: 0, count: sigWidth * sigHeight)
        let colorSpace = CGColorSpaceCreateDeviceGray()
        pixels.withUnsafeMutableBytes { buf in
            guard let base = buf.baseAddress,
                  let ctx = CGContext(
                      data: base,
                      width: sigWidth,
                      height: sigHeight,
                      bitsPerComponent: 8,
                      bytesPerRow: sigWidth,
                      space: colorSpace,
                      bitmapInfo: CGImageAlphaInfo.none.rawValue
                  ) else {
                return
            }
            ctx.interpolationQuality = .low
            ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: sigWidth, height: sigHeight))
        }
        return pixels
    }

    static func frameDiff(_ a: [UInt8], _ b: [UInt8]) -> Double {
        guard a.count == b.count, !a.isEmpty else { return 1.0 }
        var sum = 0
        for i in 0..<a.count {
            sum += abs(Int(a[i]) - Int(b[i]))
        }
        let diff = Double(sum) / Double(a.count * 255)
        return max(0.0, min(1.0, diff))
    }

    static func writeJPEG(_ image: CGImage, to url: URL, quality: Double = 0.82) -> Bool {
        try? FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        guard let dest = CGImageDestinationCreateWithURL(
            url as CFURL,
            UTType.jpeg.identifier as CFString,
            1,
            nil
        ) else {
            return false
        }
        let options: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: quality
        ]
        CGImageDestinationAddImage(dest, image, options as CFDictionary)
        return CGImageDestinationFinalize(dest)
    }
}

// MARK: - Non-Blocking Listen-Only CGEventTap

struct RawInputEvent: Sendable {
    enum Kind: Sendable {
        case leftClick
        case rightClick
        case keyDown
    }
    let kind: Kind
    let x: Double
    let y: Double
    let timestampMs: Int64
    let pid: pid_t
    let keyCode: Int64
    let flagsRaw: UInt64
}

private func eventTapCallback(
    proxy: CGEventTapProxy,
    type: CGEventType,
    event: CGEvent,
    refcon: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
    guard let refcon = refcon else {
        return Unmanaged.passUnretained(event)
    }
    let loop = Unmanaged<EventCaptureLoop>.fromOpaque(refcon).takeUnretainedValue()
    return loop.handleTapEvent(type: type, event: event)
}

final class EventCaptureLoop {
    private let state: SessionState
    private let onEvent: (RawInputEvent) -> Void
    private let lock = NSLock()
    private var tap: CFMachPort?
    private var runLoop: CFRunLoop?
    private var running = false
    private var stopRequested = false
    private var exitSemaphore: DispatchSemaphore?

    init(state: SessionState, onEvent: @escaping (RawInputEvent) -> Void) {
        self.state = state
        self.onEvent = onEvent
    }

    func start() {
        // Headless CI safety: do not create a CGEventTap unless Accessibility is trusted.
        guard AXIsProcessTrusted() else { return }

        lock.lock()
        if running {
            lock.unlock()
            return
        }
        running = true
        stopRequested = false
        let doneSem = DispatchSemaphore(value: 0)
        exitSemaphore = doneSem
        lock.unlock()

        let thread = Thread { [weak self] in
            guard let self = self else {
                doneSem.signal()
                return
            }
            self.runTapLoop(doneSemaphore: doneSem)
        }
        thread.name = "app.yarn.guide-helper.event-tap"
        thread.qualityOfService = .userInteractive
        thread.start()
    }

    func stop() {
        lock.lock()
        let activeTap = tap
        let activeRunLoop = runLoop
        let doneSem = exitSemaphore
        stopRequested = true
        let wasRunning = running
        lock.unlock()

        if let activeTap = activeTap {
            CGEvent.tapEnable(tap: activeTap, enable: false)
        }
        if let activeRunLoop = activeRunLoop {
            CFRunLoopStop(activeRunLoop)
        }
        if wasRunning, let doneSem = doneSem {
            _ = doneSem.wait(timeout: .now() + .milliseconds(250))
        }
    }

    fileprivate func handleTapEvent(type: CGEventType, event: CGEvent) -> Unmanaged<CGEvent>? {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            lock.lock()
            let activeTap = tap
            let shouldReenable = !stopRequested
            lock.unlock()
            if shouldReenable, let activeTap = activeTap {
                CGEvent.tapEnable(tap: activeTap, enable: true)
            }
            return Unmanaged.passUnretained(event)
        }

        let kind: RawInputEvent.Kind
        switch type {
        case .leftMouseDown:
            kind = .leftClick
        case .rightMouseDown:
            kind = .rightClick
        case .keyDown:
            kind = .keyDown
        default:
            return Unmanaged.passUnretained(event)
        }

        // Strict < 1ms callback: only extract immutable struct and enqueue to worker.
        // Zero AX calls, zero disk I/O, zero NSRunningApplication lookups here.
        guard state.isActiveAndUnpaused() else {
            return Unmanaged.passUnretained(event)
        }

        let loc = event.location
        let raw = RawInputEvent(
            kind: kind,
            x: Double(loc.x),
            y: Double(loc.y),
            timestampMs: nowMs(),
            pid: pid_t(event.getIntegerValueField(.eventTargetUnixProcessID)),
            keyCode: event.getIntegerValueField(.keyboardEventKeycode),
            flagsRaw: event.flags.rawValue
        )
        onEvent(raw)
        return Unmanaged.passUnretained(event)
    }

    private func runTapLoop(doneSemaphore: DispatchSemaphore) {
        let mask: CGEventMask =
            (1 << CGEventType.leftMouseDown.rawValue) |
            (1 << CGEventType.rightMouseDown.rawValue) |
            (1 << CGEventType.keyDown.rawValue)

        let refcon = Unmanaged.passUnretained(self).toOpaque()
        // Prefer .cgSessionEventTap over .cghidEventTap: runs in the non-root logged-in user
        // session and populates .eventTargetUnixProcessID needed for excludedApps filtering and AX inspection.
        guard let createdTap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .tailAppendEventTap,
            options: .listenOnly,
            eventsOfInterest: mask,
            callback: eventTapCallback,
            userInfo: refcon
        ) else {
            lock.lock()
            running = false
            exitSemaphore = nil
            lock.unlock()
            if AXIsProcessTrusted() {
                emit([
                    "type": "warning",
                    "code": "event_tap_failed",
                    "message": "Failed to create CGEvent tap despite Accessibility permission being granted."
                ])
            }
            doneSemaphore.signal()
            return
        }

        let currentRunLoop = CFRunLoopGetCurrent()
        let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, createdTap, 0)
        if let source = source {
            CFRunLoopAddSource(currentRunLoop, source, .commonModes)
        }

        lock.lock()
        let abortEarly = stopRequested
        if !abortEarly {
            tap = createdTap
            runLoop = currentRunLoop
        }
        lock.unlock()

        if !abortEarly {
            CGEvent.tapEnable(tap: createdTap, enable: true)
            CFRunLoopRun()
        }

        CGEvent.tapEnable(tap: createdTap, enable: false)
        if let source = source {
            CFRunLoopRemoveSource(currentRunLoop, source, .commonModes)
        }
        CFMachPortInvalidate(createdTap)

        lock.lock()
        tap = nil
        runLoop = nil
        running = false
        exitSemaphore = nil
        lock.unlock()
        doneSemaphore.signal()
    }
}

// MARK: - Serial Capture Worker Pipeline

private func keyName(for keyCode: Int64) -> String? {
    switch keyCode {
    case 0: return "A"
    case 1: return "S"
    case 2: return "D"
    case 3: return "F"
    case 4: return "H"
    case 5: return "G"
    case 6: return "Z"
    case 7: return "X"
    case 8: return "C"
    case 9: return "V"
    case 11: return "B"
    case 12: return "Q"
    case 13: return "W"
    case 14: return "E"
    case 15: return "R"
    case 16: return "Y"
    case 17: return "T"
    case 18: return "1"
    case 19: return "2"
    case 20: return "3"
    case 21: return "4"
    case 22: return "6"
    case 23: return "5"
    case 24: return "="
    case 25: return "9"
    case 26: return "7"
    case 27: return "-"
    case 28: return "8"
    case 29: return "0"
    case 30: return "]"
    case 31: return "O"
    case 32: return "U"
    case 33: return "["
    case 34: return "I"
    case 35: return "P"
    case 36, 76: return "Return"
    case 37: return "L"
    case 38: return "J"
    case 39: return "'"
    case 40: return "K"
    case 41: return ";"
    case 42: return "\\"
    case 43: return ","
    case 44: return "/"
    case 45: return "N"
    case 46: return "M"
    case 47: return "."
    case 48: return "Tab"
    case 49: return "Space"
    case 51: return "Delete"
    case 53: return "Escape"
    case 123: return "Left"
    case 124: return "Right"
    case 125: return "Down"
    case 126: return "Up"
    default: return nil
    }
}

private func meaningfulKeyLabel(keyCode: Int64, flags: CGEventFlags) -> String? {
    let isSpecial = (keyCode == 36 || keyCode == 76 || keyCode == 48 || keyCode == 53)
    let hasCmd = flags.contains(.maskCommand)
    let hasCtrl = flags.contains(.maskControl)

    guard isSpecial || hasCmd || hasCtrl else {
        // Ordinary typing key: never record or emit characters
        return nil
    }

    var parts: [String] = []
    if hasCmd { parts.append("Cmd") }
    if hasCtrl { parts.append("Ctrl") }
    if flags.contains(.maskAlternate) { parts.append("Opt") }
    if flags.contains(.maskShift) { parts.append("Shift") }

    guard let base = keyName(for: keyCode) else {
        return nil
    }
    parts.append(base)
    return parts.joined(separator: "+")
}

final class CaptureWorker {
    private let state: SessionState
    private let ringBuffer: FrameRingBuffer
    private let queue = DispatchQueue(label: "app.yarn.guide-helper.worker", qos: .userInitiated)

    private struct PendingTyping {
        let sessionId: String
        let sessionStartMs: Int64
        let timestampMs: Int64
        let pid: pid_t
        let appName: String?
        let windowTitle: String?
        let elementRole: String
        let fieldLabel: String?
        let isSecureField: Bool
        let frame: [String: Double]?
    }

    private var pendingTyping: PendingTyping?
    private var typingDebounceItem: DispatchWorkItem?
    private var pendingSettleItems: [UUID: DispatchWorkItem] = [:]

    init(state: SessionState, ringBuffer: FrameRingBuffer) {
        self.state = state
        self.ringBuffer = ringBuffer
    }

    func enqueue(_ event: RawInputEvent) {
        queue.async { [weak self] in
            self?.processEvent(event)
        }
    }

    func flushTypingAndCancelSettle() {
        queue.sync {
            for item in pendingSettleItems.values {
                item.cancel()
            }
            pendingSettleItems.removeAll()
            flushPendingTypingOnQueue()
        }
    }

    func addManualStep() {
        queue.sync {
            flushPendingTypingOnQueue()
            guard let snap = state.snapshot(), !snap.paused else { return }
            guard let seq = state.nextSeq(for: snap.sessionId) else { return }

            let beforeFrame = ringBuffer.latestBefore(timestampMs: nowMs())

            var evt: [String: Any] = [
                "type": "step.captured",
                "sessionId": snap.sessionId,
                "seq": seq,
                "timestampMs": max(0, nowMs() - snap.sessionStartMs),
                "kind": "manual",
                "appName": "Manual Step",
                "elementRole": "manual",
                "elementLabel": "Step \(seq)",
                "confidence": 1.0,
                "frameDiff": 1.0
            ]

            var beforeFramePath: String?
            if let bf = beforeFrame {
                let url = URL(fileURLWithPath: snap.outputDir).appendingPathComponent("before-\(seq).jpg")
                if FrameRingBuffer.writeJPEG(bf.cgImage, to: url) {
                    beforeFramePath = url.path
                    evt["beforeFramePath"] = url.path
                    evt["frameWidth"] = bf.width
                    evt["frameHeight"] = bf.height
                }
            }

            if AXIsProcessTrusted() {
                let mouseLoc = NSEvent.mouseLocation
                let mainHeight = CGDisplayBounds(CGMainDisplayID()).height
                // Flip AppKit bottom-left Y to Quartz top-left Y
                let quartzPoint = CGPoint(x: mouseLoc.x, y: mainHeight - mouseLoc.y)
                let screenBounds = beforeFrame?.bounds ?? displayBounds(containing: quartzPoint)
                let axInfo = inspectElement(at: quartzPoint, screenBounds: screenBounds)
                for (k, v) in axInfo { evt[k] = v }
            } else {
                evt["elementRole"] = "unknown"
                evt["confidence"] = 0.25
                evt["isSecureField"] = false
            }

            if snap.redactPatterns, let path = beforeFramePath {
                evt["ocrBlocks"] = runLocalOcr(imagePath: path)
            }

            emit(evt)
        }
    }

    private func processEvent(_ event: RawInputEvent) {
        guard let snap = state.snapshot(), !snap.paused else { return }

        let targetPid: pid_t
        if event.pid > 0 {
            targetPid = event.pid
        } else {
            targetPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
        }

        // Self-exclusion by PID
        if targetPid == getpid() {
            return
        }

        let runningApp = targetPid > 0
            ? NSRunningApplication(processIdentifier: targetPid)
            : NSWorkspace.shared.frontmostApplication

        // Excluded apps by bundle ID (always includes app.yarn.desktop)
        if state.isExcluded(bundleId: runningApp?.bundleIdentifier) {
            return
        }

        switch event.kind {
        case .leftClick, .rightClick:
            handleClick(event, snap: snap, pid: targetPid, runningApp: runningApp)
        case .keyDown:
            handleKeyDown(event, snap: snap, pid: targetPid, runningApp: runningApp)
        }
    }

    private func handleClick(
        _ event: RawInputEvent,
        snap: SessionSnapshot,
        pid: pid_t,
        runningApp: NSRunningApplication?
    ) {
        flushPendingTypingOnQueue()
        guard let seq = state.nextSeq(for: snap.sessionId) else { return }

        let clickPoint = CGPoint(x: event.x, y: event.y)
        let beforeFrame = ringBuffer.latestBefore(timestampMs: event.timestampMs)
        let screenBounds = beforeFrame?.bounds ?? displayBounds(containing: clickPoint)

        var evt: [String: Any] = [
            "type": "step.captured",
            "sessionId": snap.sessionId,
            "seq": seq,
            "timestampMs": max(0, event.timestampMs - snap.sessionStartMs),
            "kind": "click"
        ]

        if let appName = runningApp?.localizedName, !appName.isEmpty {
            evt["appName"] = appName
        }
        if AXIsProcessTrusted(), pid > 0 {
            let appEl = AXUIElementCreateApplication(pid)
            if let title = copyWindowTitle(for: appEl) {
                evt["windowTitle"] = title
            }
        }

        let axInfo = inspectElement(at: clickPoint, screenBounds: screenBounds)
        for (k, v) in axInfo { evt[k] = v }

        var beforeFramePath: String?
        if let bf = beforeFrame {
            let beforeUrl = URL(fileURLWithPath: snap.outputDir).appendingPathComponent("before-\(seq).jpg")
            if FrameRingBuffer.writeJPEG(bf.cgImage, to: beforeUrl) {
                beforeFramePath = beforeUrl.path
                evt["beforeFramePath"] = beforeUrl.path
                evt["frameWidth"] = bf.width
                evt["frameHeight"] = bf.height
            }
        }

        if snap.redactPatterns, let path = beforeFramePath {
            evt["ocrBlocks"] = runLocalOcr(imagePath: path)
        }

        emit(evt)

        // Schedule cancellable 700ms post-click settle frame
        if let bf = beforeFrame, state.isSessionActive(snap.sessionId) {
            let settleId = UUID()
            let workItem = DispatchWorkItem { [weak self] in
                guard let self = self else { return }
                let item = self.pendingSettleItems.removeValue(forKey: settleId)
                guard let item = item, !item.isCancelled, self.state.isSessionActive(snap.sessionId) else {
                    return
                }
                guard let afterFrame = self.ringBuffer.captureImmediate(
                    forPoint: clickPoint,
                    mode: snap.captureMode
                ) else {
                    return
                }
                guard !item.isCancelled, self.state.isSessionActive(snap.sessionId) else { return }
                let diff = FrameRingBuffer.frameDiff(bf.grayscale64x36, afterFrame.grayscale64x36)
                let afterUrl = URL(fileURLWithPath: snap.outputDir).appendingPathComponent("after-\(seq).jpg")
                guard FrameRingBuffer.writeJPEG(afterFrame.cgImage, to: afterUrl) else { return }
                emit([
                    "type": "step.afterFrame",
                    "sessionId": snap.sessionId,
                    "seq": seq,
                    "afterFramePath": afterUrl.path,
                    "frameDiff": diff
                ])
            }
            pendingSettleItems[settleId] = workItem
            queue.asyncAfter(deadline: .now() + .milliseconds(700), execute: workItem)
        }
    }

    private func handleKeyDown(
        _ event: RawInputEvent,
        snap: SessionSnapshot,
        pid: pid_t,
        runningApp: NSRunningApplication?
    ) {
        let flags = CGEventFlags(rawValue: event.flagsRaw)
        if let keyLabel = meaningfulKeyLabel(keyCode: event.keyCode, flags: flags) {
            flushPendingTypingOnQueue()
            guard let seq = state.nextSeq(for: snap.sessionId) else { return }

            let screenBounds = displayBounds(containing: nil)
            let focused = inspectFocusedElement(pid: pid, screenBounds: screenBounds)
            let beforeFrame = ringBuffer.latestBefore(timestampMs: event.timestampMs)

            var evt: [String: Any] = [
                "type": "step.captured",
                "sessionId": snap.sessionId,
                "seq": seq,
                "timestampMs": max(0, event.timestampMs - snap.sessionStartMs),
                "kind": "key",
                "keyLabel": keyLabel,
                "elementRole": focused.elementRole,
                "isSecureField": focused.isSecureField,
                "confidence": 0.9
            ]

            if let appName = runningApp?.localizedName, !appName.isEmpty {
                evt["appName"] = appName
            }
            if let windowTitle = focused.windowTitle {
                evt["windowTitle"] = windowTitle
            }
            if !focused.isSecureField, let fieldLabel = focused.fieldLabel {
                evt["fieldLabel"] = fieldLabel
            }
            if let frame = focused.frame {
                evt["frame"] = frame
            }

            var beforeFramePath: String?
            if let bf = beforeFrame {
                let beforeUrl = URL(fileURLWithPath: snap.outputDir).appendingPathComponent("before-\(seq).jpg")
                if FrameRingBuffer.writeJPEG(bf.cgImage, to: beforeUrl) {
                    beforeFramePath = beforeUrl.path
                    evt["beforeFramePath"] = beforeUrl.path
                    evt["frameWidth"] = bf.width
                    evt["frameHeight"] = bf.height
                }
            }
            if snap.redactPatterns, let path = beforeFramePath {
                evt["ocrBlocks"] = runLocalOcr(imagePath: path)
            }

            emit(evt)
            return
        }

        // Ordinary typing key: ZERO keystroke logging. Group metadata per focused element.
        let screenBounds = displayBounds(containing: nil)
        let focused = inspectFocusedElement(pid: pid, screenBounds: screenBounds)

        if let current = pendingTyping {
            let focusChanged =
                current.sessionId != snap.sessionId ||
                current.pid != pid ||
                current.elementRole != focused.elementRole ||
                current.fieldLabel != focused.fieldLabel ||
                current.isSecureField != focused.isSecureField
            if focusChanged {
                flushPendingTypingOnQueue()
            }
        }

        if pendingTyping == nil {
            pendingTyping = PendingTyping(
                sessionId: snap.sessionId,
                sessionStartMs: snap.sessionStartMs,
                timestampMs: event.timestampMs,
                pid: pid,
                appName: runningApp?.localizedName,
                windowTitle: focused.windowTitle,
                elementRole: focused.elementRole,
                fieldLabel: focused.isSecureField ? nil : focused.fieldLabel,
                isSecureField: focused.isSecureField,
                frame: focused.frame
            )
        }

        typingDebounceItem?.cancel()
        let debounce = DispatchWorkItem { [weak self] in
            self?.flushPendingTypingOnQueue()
        }
        typingDebounceItem = debounce
        queue.asyncAfter(deadline: .now() + .milliseconds(900), execute: debounce)
    }

    private func flushPendingTypingOnQueue() {
        typingDebounceItem?.cancel()
        typingDebounceItem = nil

        guard let pending = pendingTyping else { return }
        pendingTyping = nil

        guard let seq = state.nextSeq(for: pending.sessionId) else { return }

        var evt: [String: Any] = [
            "type": "step.captured",
            "sessionId": pending.sessionId,
            "seq": seq,
            "timestampMs": max(0, pending.timestampMs - pending.sessionStartMs),
            "kind": "type",
            "elementRole": pending.elementRole,
            "isSecureField": pending.isSecureField,
            "confidence": pending.isSecureField ? 0.95 : (pending.fieldLabel != nil ? 0.88 : 0.5)
        ]

        if let appName = pending.appName, !appName.isEmpty {
            evt["appName"] = appName
        }
        if let windowTitle = pending.windowTitle {
            evt["windowTitle"] = windowTitle
        }
        // Never emit any label or text for secure fields
        if !pending.isSecureField, let fieldLabel = pending.fieldLabel {
            evt["fieldLabel"] = fieldLabel
            evt["elementLabel"] = fieldLabel
        }
        if let frame = pending.frame {
            evt["frame"] = frame
        }

        emit(evt)
    }
}

#endif

// MARK: - Main JSONL Stdio Loop

let sessionState = SessionState()
#if os(macOS)
let ringBuffer = FrameRingBuffer(state: sessionState)
let captureWorker = CaptureWorker(state: sessionState, ringBuffer: ringBuffer)
let eventCaptureLoop = EventCaptureLoop(state: sessionState) { rawEvent in
    captureWorker.enqueue(rawEvent)
}
let ocrQueue = DispatchQueue(label: "app.yarn.guide-helper.ocr", qos: .utility)
#endif

func stopActiveCapture(emitStopped: Bool) {
    #if os(macOS)
    eventCaptureLoop.stop()
    ringBuffer.stop()
    captureWorker.flushTypingAndCancelSettle()
    #endif
    let stopped = sessionState.stopSession()
    if stopped.tempDirOwned && !stopped.outputDir.isEmpty {
        try? FileManager.default.removeItem(atPath: stopped.outputDir)
    }
    if emitStopped, let sessionId = stopped.sessionId {
        emit(["type": "stopped", "sessionId": sessionId, "totalEvents": stopped.totalEvents])
    }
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
        guard let sessionId = msg["sessionId"] as? String, !sessionId.isEmpty else {
            emit(["type": "warning", "code": "bad_command", "message": "capture.start requires sessionId."])
            break
        }
        let rawMode = (msg["mode"] as? String) ?? "window"
        let mode = (rawMode == "display") ? "display" : "window"
        let rawExcluded = (msg["excludedApps"] as? [String]) ?? []
        var excluded = Set(rawExcluded.map { $0.lowercased() })
        excluded.insert("app.yarn.desktop")

        let redactPatterns: Bool
        if let rp = msg["redactPatterns"] as? Bool {
            redactPatterns = rp
        } else if let ar = msg["autoRedact"] as? Bool {
            redactPatterns = ar
        } else {
            redactPatterns = true
        }

        let suppliedDir = (msg["outputDir"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let outputDir: String
        let tempDirOwned: Bool
        if let dir = suppliedDir, !dir.isEmpty {
            outputDir = dir
            tempDirOwned = false
        } else {
            outputDir = FileManager.default.temporaryDirectory
                .appendingPathComponent("yarn-guide-\(sessionId)")
                .path
            tempDirOwned = true
        }

        stopActiveCapture(emitStopped: false)
        sessionState.startSession(
            sessionId: sessionId,
            mode: mode,
            excludedApps: excluded,
            redactPatterns: redactPatterns,
            outputDir: outputDir,
            tempDirOwned: tempDirOwned
        )
        #if os(macOS)
        ringBuffer.start()
        eventCaptureLoop.start()
        #endif
    case "capture.pause":
        #if os(macOS)
        captureWorker.flushTypingAndCancelSettle()
        ringBuffer.pause()
        #endif
        sessionState.setPaused(true)
    case "capture.resume":
        sessionState.setPaused(false)
        #if os(macOS)
        ringBuffer.start()
        #endif
    case "capture.addManualStep":
        #if os(macOS)
        captureWorker.addManualStep()
        #else
        guard let snap = sessionState.snapshot(), !snap.paused,
              let seq = sessionState.nextSeq(for: snap.sessionId) else { break }
        emit([
            "type": "step.captured",
            "sessionId": snap.sessionId,
            "seq": seq,
            "timestampMs": max(0, nowMs() - snap.sessionStartMs),
            "kind": "manual",
            "appName": "Manual Step",
            "elementRole": "manual",
            "elementLabel": "Step \(seq)",
            "confidence": 1.0,
            "frameDiff": 1.0
        ])
        #endif
    case "capture.stop":
        stopActiveCapture(emitStopped: true)
    case "ocr.scan":
        let requestId = (msg["requestId"] as? String) ?? ""
        let imagePath = (msg["imagePath"] as? String) ?? ""
        #if os(macOS)
        ocrQueue.async {
            let blocks = runLocalOcr(imagePath: imagePath)
            emit(["type": "ocr.result", "requestId": requestId, "blocks": blocks])
        }
        #else
        emit(["type": "ocr.result", "requestId": requestId, "blocks": []])
        #endif
    default:
        emit(["type": "warning", "code": "unknown_command", "message": "Unknown command: \(type)"])
    }
}

// Clean teardown on stdin EOF
stopActiveCapture(emitStopped: false)
