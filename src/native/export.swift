// CapCut's own export, driven through accessibility names, never fixed screen positions.
// The decisions are in flow.swift; this file is the eyes and hands on a real Mac.
//
//   bridge check                    can this Mac export right now? (opens nothing)
//   bridge export FOLDER STAGE      drive the export of the project in FOLDER, print {"output": ..., "steps": ..., "quiet": ...}
//          [--dump FILE]            where to keep what CapCut showed when a step fails
//          [--front]                with CapCut in front from the start: the way back when the quiet one fails
//   bridge look                     what CapCut shows, for a failure report
//   bridge keep                     keep the user's app in front until CapCut is closed (export starts it)
import Cocoa
import ApplicationServices
import IOKit

let bundle = "com.lemon.lvoverseas"

/// Everything it does to the Mac goes through the few methods marked `open to a test`, which
/// test/helpers/pretend-mac.swift answers and writes down instead.
class MacScreen: Screen {
    let app: NSRunningApplication, root: AXUIElement
    /// Once CapCut has to come to the front, nobody may take it back.
    var quiet = true { didSet { if !quiet { keeper?.terminate(); keeper = nil } } }
    private var keeper: Process?
    private let began = ProcessInfo.processInfo.systemUptime, parent = getppid()
    /// The app the user is in: it gets the front back.
    private var before: NSRunningApplication?
    private var held: String?, notice: Notice?, said = false

    init(_ app: NSRunningApplication, keeper: Process? = nil) {
        self.app = app; self.keeper = keeper
        root = AXUIElementCreateApplication(app.processIdentifier)
        // For every element: a CapCut that is loading answers late, and a look waits no longer.
        AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 1.5)
        AXUIElementSetMessagingTimeout(root, 1.5)
        quiet = Self.placeInWindow != nil && Self.numberOfWindow != nil
    }

    func now() -> Double { ProcessInfo.processInfo.systemUptime - began }
    // The run loop has to turn for macOS to tell us which app is in front.
    func wait(_ seconds: Double) {
        if getppid() != parent { _ = giveBack(); exit(3) }        // the export that started this one is gone
        RunLoop.current.run(until: Date().addingTimeInterval(seconds))
    }
    func alive() -> Bool { !app.isTerminated && kill(app.processIdentifier, 0) == 0 }
    func locked() -> Bool { sessionLocked() }
    func exists(_ path: String) -> Bool { FileManager.default.fileExists(atPath: path) }
    /// Files that only CapCut writes, each time it opens the project (seen in 299 of 303 projects, 25 Dec 2026).
    func stamp(_ folder: String) -> String {
        ["timeline_layout.json", "draft.extra", "attachment_editing.json"].map { name in
            var file = stat()
            return stat("\(folder)/\(name)", &file) == 0 ? "\(file.st_mtimespec.tv_sec).\(file.st_mtimespec.tv_nsec)" : "-"
        }.joined(separator: " ")
    }

    // MARK: eyes

    private static let names = [kAXRoleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute,
                                kAXPositionAttribute, kAXSizeAttribute, kAXChildrenAttribute] as CFArray

    /// One round trip per element. nil when CapCut stopped answering halfway: half a tree is not a look.
    private func read(_ e: AXUIElement) -> (Node, [AXUIElement])? {
        var out: CFArray?
        let status = AXUIElementCopyMultipleAttributeValues(e, Self.names, [], &out)
        if status == .cannotComplete { return nil }
        let v = (out as? [AnyObject]) ?? []
        func text(_ i: Int) -> String { i < v.count ? (v[i] as? String) ?? (v[i] as? NSNumber)?.stringValue ?? "" : "" }
        return (Node(role: text(0), title: text(1), desc: text(2), value: text(3), frame: v.count > 5 ? Self.frame(v[4], v[5]) : nil, ref: e),
                v.count > 6 ? (v[6] as? [AXUIElement]) ?? [] : [])
    }

    private static func frame(_ p: AnyObject, _ s: AnyObject) -> CGRect? {
        guard CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
        var point = CGPoint.zero, size = CGSize.zero
        guard AXValueGetValue(p as! AXValue, .cgPoint, &point), AXValueGetValue(s as! AXValue, .cgSize, &size) else { return nil }
        return CGRect(origin: point, size: size)
    }

    /// The whole tree, each element once: on a locked Mac every app lists itself as its own child, and
    /// a walk that only counts depth goes round for minutes (25 Dec 2026: 63,656 elements).
    func look() -> Look? {
        var nodes: [Node] = [], mute: [Node] = [], seen: Set<AXUIElement> = []
        // An app lists no window of another desktop, but its main window and the focused one answer from there.
        let main = attribute(root, kAXMainWindowAttribute), focused = attribute(root, kAXFocusedWindowAttribute)
        var stack = [focused, main, root].compactMap { $0.map { ($0 as! AXUIElement, 0) } }
        let until = now() + 8
        while let (e, depth) = stack.popLast() {
            guard seen.insert(e).inserted else { continue }
            guard now() < until, let (node, children) = read(e) else { return nil }
            nodes.append(node)
            if node.role == "AXWindow", children.isEmpty { mute.append(node) }
            // The menu bar is three quarters of the tree, and its Apple menu names the user's files.
            if depth < 24, node.role != "AXMenuBar" { for child in children.reversed() { stack.append((child, depth + 1)) } }
        }
        let window = main.flatMap { read($0 as! AXUIElement)?.0.frame }
        return Look(nodes: nodes, window: window ?? nodes.first { $0.role == "AXWindow" }?.frame, mute: mute)
    }

    private func attribute(_ e: AXUIElement, _ name: String) -> AnyObject? {
        var value: CFTypeRef?
        AXUIElementCopyAttributeValue(e, name as CFString, &value)
        return value
    }

    private func ancestry(_ e: AXUIElement) -> [AXUIElement] {
        var chain = [e]
        while chain.count < 32, let parent = attribute(chain[chain.count - 1], kAXParentAttribute) { chain.append(parent as! AXUIElement) }
        return chain
    }

    func cover(_ p: CGPoint, of node: Node) -> Cover? {
        // On another desktop nothing can be found by its place. The click names its window, so it meets no other one.
        if quiet, let window = window(of: node), !window.shown { return nil }
        var hit: AXUIElement?
        // A background click meets only CapCut's own windows; the real pointer meets everybody's.
        guard AXUIElementCopyElementAtPosition(quiet ? root : AXUIElementCreateSystemWide(), Float(p.x), Float(p.y), &hit) == .success, let h = hit else { return Cover(name: "Something unreadable", own: quiet) }
        var pid: pid_t = 0
        AXUIElementGetPid(h, &pid)
        if pid != app.processIdentifier { return Cover(name: NSRunningApplication(processIdentifier: pid)?.localizedName ?? "Process \(pid)", own: false) }
        guard let e = node.ref else { return nil }
        if cardHitAccepted(hit: ancestry(h), card: ancestry(e as! AXUIElement), same: { CFEqual($0, $1) }) { return nil }
        let name = [kAXTitleAttribute, kAXDescriptionAttribute].compactMap { attribute(h, $0) as? String }.first { !$0.isEmpty }
        if name == EXPORT_GROUND { return nil }
        return Cover(name: "Another CapCut window" + (name.map { " (\($0))" } ?? ""), own: true)
    }

    /// Open to a test. Where the element is now, not where the look saw it.
    func frame(_ node: Node) -> CGRect? { node.ref.flatMap { read($0 as! AXUIElement)?.0.frame } }

    // MARK: hands

    static func since(_ event: CGEventType) -> Double { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: event) }

    /// Open to a test. NSWorkspace learns about a change only while the run loop turns: without that turn
    /// this answer stays what it was at the start, and keys go to whatever app the user is in.
    func frontApp() -> NSRunningApplication? {
        RunLoop.current.run(until: Date().addingTimeInterval(0.005))
        return NSWorkspace.shared.frontmostApplication
    }

    private func inFront() -> Bool {
        guard let front = frontApp() else { return false }
        if front.processIdentifier == app.processIdentifier { return true }
        before = front
        return false
    }

    func heldBy() -> String? { quiet ? nil : held }

    func onAnotherDesktop() -> Bool {
        let mine = (CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []).filter { w in
            guard (w[kCGWindowOwnerPID as String] as? pid_t) == app.processIdentifier, (w[kCGWindowLayer as String] as? Int) == 0, (w[kCGWindowAlpha as String] as? Double ?? 0) > 0,
                  let bounds = w[kCGWindowBounds as String] as? NSDictionary, let frame = CGRect(dictionaryRepresentation: bounds) else { return false }
            return frame.width >= 800 && frame.height >= 500
        }
        return !mine.isEmpty && !mine.contains { $0[kCGWindowIsOnscreen as String] as? Bool == true }
    }

    /// Every click and key passes here. In the background there is nothing to wait for; else CapCut
    /// comes to the front, two seconds after a notice on the screen, but never into a recording of it.
    /// The export has to know it too: when it is stopped now, CapCut is in front, and nobody is in it.
    func ready() -> Bool {
        if quiet || inFront() { held = nil; return true }
        if screenIsRecorded() { held = "a recording of the screen"; return false }
        if !said { said = true; tell("FRONT"); notice = show("CapCut is exporting. It needs the screen for about 10 seconds."); wait(2) }
        raise(app)
        let by = now() + 1
        while now() < by { if inFront() { held = nil; return true }; wait(0.03) }
        held = before?.localizedName ?? "another app"
        return false
    }

    /// The place of a click inside its window, and the number of an element's window. They are not in the public
    /// headers; without them the clicks need the front.
    private static let placeInWindow: (@convention(c) (CGEvent, CGPoint) -> Void)? = dlsym(dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", RTLD_LAZY), "CGEventSetWindowLocation")
        .map { unsafeBitCast($0, to: (@convention(c) (CGEvent, CGPoint) -> Void).self) }
    private static let numberOfWindow: (@convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError)? = dlsym(dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_LAZY), "_AXUIElementGetWindow")
        .map { unsafeBitCast($0, to: (@convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError).self) }

    /// Keys come from a source of their own: a Shift or Command the user holds down is not part of them.
    private static let pointerSource = CGEventSource(stateID: .hidSystemState), keys = CGEventSource(stateID: .privateState)

    /// Open to a test. The window that an element is in. `shown`: on the desktop that the user is on.
    func window(of node: Node) -> (id: CGWindowID, origin: CGPoint, shown: Bool)? {
        guard let e = node.ref else { return nil }
        for e in ancestry(e as! AXUIElement) {
            var id: CGWindowID = 0
            guard Self.numberOfWindow?(e, &id) == .success, id != 0, let w = (CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]])?.first,
                  let bounds = w[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: bounds) else { continue }
            return (id, r.origin, w[kCGWindowIsOnscreen as String] as? Bool == true)
        }
        return nil
    }

    /// Open to a test, all six: an event for CapCut's process or for the screen, the place of the pointer,
    /// an app that gets the front, a line for the export, the notice, and a screen that somebody records.
    func post(_ event: CGEvent, toCapcut: Bool) { if toCapcut { event.postToPid(app.processIdentifier) } else { event.post(tap: .cghidEventTap) } }
    var pointer: CGPoint? {
        get { CGEvent(source: nil)?.location }
        set { if let place = newValue { CGWarpMouseCursorPosition(place) } }
    }
    func raise(_ app: NSRunningApplication) { bringForward(app.processIdentifier) }
    func tell(_ line: String) { fputs(line + "\n", stderr) }
    func show(_ text: String) -> Notice? { Notice(text) }
    func screenIsRecorded() -> Bool { recorded }

    private func send(_ event: CGEvent?, pause: Double = 0.03) {
        if let event = event { post(event, toCapcut: quiet) }
        wait(pause)
    }

    /// One event of the pointer. False when nothing was sent: the window has closed, and what lies under it gets no click,
    /// or the user went back to another app. That is asked last: a busy CapCut needs seconds to name the window.
    private func point(_ event: CGEvent?, at p: CGPoint, on node: Node, pause: Double) -> Bool {
        guard let event = event, let window = window(of: node), quiet || event.type == .leftMouseUp || inFront() else { return false }
        event.flags = []
        event.location = p
        if quiet {
            // The window under the pointer, three times: its number, and what can take the event. Without
            // them a click goes to CapCut's main window, wherever it was meant.
            for field: UInt32 in [51, 91, 92] { event.setIntegerValueField(CGEventField(rawValue: field)!, value: Int64(window.id)) }
            event.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(app.processIdentifier))
            Self.placeInWindow?(event, CGPoint(x: p.x - window.origin.x, y: p.y - window.origin.y))
        }
        send(event, pause: pause)
        return true
    }

    /// The pointer moves to its place, `act` follows, and then the user has it back where it was. False when `act` sent
    /// nothing. While the pointer moves, a new project can push the card away: what follows would be a click on the neighbour.
    private func pointing(at p: CGPoint, on node: Node, pause: Double, then act: () -> Bool) -> Bool {
        guard ready() else { return false }
        let place = quiet ? nil : pointer
        defer { if let place = place { pointer = place } }
        let move = CGEvent(mouseEventSource: Self.pointerSource, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)
        return point(move, at: p, on: node, pause: pause) && frame(node)?.contains(p) == true && act()
    }

    func click(_ p: CGPoint, on node: Node) -> Bool {
        func button(_ type: CGEventType) -> CGEvent? {
            let event = CGEvent(mouseEventSource: Self.pointerSource, mouseType: type, mouseCursorPosition: p, mouseButton: .left)
            event?.setIntegerValueField(.mouseEventClickState, value: 1)
            event?.setIntegerValueField(.mouseEventPressure, value: type == .leftMouseDown ? 255 : 0)
            return event
        }
        return pointing(at: p, on: node, pause: 0.15) {
            guard point(button(.leftMouseDown), at: p, on: node, pause: 0.06) else { return false }
            // On the screen a button that went down must come up again, whatever the click has closed.
            if !point(button(.leftMouseUp), at: p, on: node, pause: 0.04), !quiet { send(button(.leftMouseUp), pause: 0.04) }
            return true
        }
    }

    func tap(_ key: Key, command: Bool) -> Bool {
        guard ready() else { return false }
        for down in [true, false] {
            let event = CGEvent(keyboardEventSource: Self.keys, virtualKey: key.rawValue, keyDown: down)
            event?.flags = command ? .maskCommand : []
            send(event)
        }
        return true
    }

    /// The characters themselves, not their keys, so an Arabic keyboard types the same name.
    func type(_ text: String) -> Bool {
        var rest = Array(text.utf16)
        while !rest.isEmpty {
            guard ready() else { return false }
            let part = Array(rest.prefix(16)); rest.removeFirst(part.count)
            for down in [true, false] {
                let event = CGEvent(keyboardEventSource: Self.keys, virtualKey: 0, keyDown: down)
                event?.flags = []
                event?.keyboardSetUnicodeString(stringLength: part.count, unicodeString: part)
                send(event)
            }
        }
        return true
    }

    /// Qt sends the wheel to what the pointer is over, so the pointer moves first.
    func wheel(_ pixels: Int32, at p: CGPoint, on node: Node) -> Bool {
        pointing(at: p, on: node, pause: 0.1) {
            point(CGEvent(scrollWheelEvent2Source: Self.pointerSource, units: .pixel, wheelCount: 1, wheel1: pixels, wheel2: 0, wheel3: 0), at: p, on: node, pause: 0.05)
        }
    }

    func press(_ node: Node) -> Bool {
        guard let e = node.ref else { return false }
        return AXUIElementPerformAction(e as! AXUIElement, kAXPressAction as CFString) == .success
    }

    func menu(_ name: String) -> Bool {
        guard let bar = attribute(root, kAXMenuBarAttribute) else { return false }
        var stack = [bar as! AXUIElement], seen: Set<AXUIElement> = []
        let until = now() + 3
        while let e = stack.popLast(), now() < until {
            guard seen.insert(e).inserted else { continue }
            guard let (node, children) = read(e) else { return false }
            if node.role == "AXMenuItem", node.title == name {
                return attribute(e, kAXEnabledAttribute) as? Bool == true && press(node)
            }
            if node.title != "Apple" { stack.append(contentsOf: children) }
        }
        return false
    }

    /// Open to a test.
    func keep(_ export: pid_t) { _ = startKeeper(for: export) }

    /// CapCut came to the front for a step of the export: the app that the user was in is there again. True when there was one.
    private func giveBack() -> Bool {
        guard !quiet, inFront(), let before = before, !before.isTerminated else { return false }
        raise(before)
        return true
    }

    /// The clicking is over. A step that needed the front gives it back, and from here on the user keeps it. macOS needs
    /// a moment for that: an export that asks before then takes CapCut for an app that somebody is in, and leaves it open.
    func finish() {
        notice?.close()
        guard !quiet else { return }
        if giveBack() {
            let by = now() + 1
            while now() < by, inFront() { wait(0.03) }
        }
        if !inFront() { tell("BACK") }        // else nobody took it (his app has quit, or hangs), and CapCut is in front because of us
        keep(parent)
    }
}

func bringForward(_ pid: pid_t) {
    AXUIElementSetAttributeValue(AXUIElementCreateApplication(pid), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
}

/// This program again, as `bridge keep`: it ends when CapCut or the export does.
func startKeeper(for export: pid_t) -> Process? {
    let keeper = Process()
    keeper.executableURL = Bundle.main.executableURL
    keeper.arguments = ["keep", "\(export)"]
    // Nothing of ours: whoever reads the export's answer would wait until these are closed.
    keeper.standardInput = FileHandle.nullDevice; keeper.standardOutput = FileHandle.nullDevice; keeper.standardError = FileHandle.nullDevice
    return (try? keeper.run()) == nil ? nil : keeper
}

/// The user keeps the front while CapCut works behind. CapCut comes forward by itself when it starts,
/// and later its windows can jump over the user's without it. A process of its own, because the export
/// often waits for CapCut's answer, and because the file is written after the clicking is over.
func keepUserInFront(during export: pid_t) -> Never {
    /// Written by the loop and by the notice of a new front app, both on this one thread.
    final class Seen { var user: NSRunningApplication?, came: [Double] = [], pointed: pid_t = 0, met: Double? }
    let workspace = NSWorkspace.shared, started = Date(), seen = Seen()
    seen.user = workspace.frontmostApplication.flatMap { $0.bundleIdentifier == bundle ? nil : $0 }
    var raised = Date.distantPast
    AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 0.3)
    _ = workspace.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: nil) { note in
        guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
        guard app.bundleIdentifier == bundle else { seen.user = app; return }
        let now = ProcessInfo.processInfo.systemUptime
        seen.came.append(now)
        if isWanted(came: seen.came, openSince: seen.met ?? now, clicked: seen.pointed == app.processIdentifier && MacScreen.since(.leftMouseDown) < 0.5) { exit(0) }
        if let user = seen.user, !user.isTerminated { bringForward(user.processIdentifier) }
    }
    while true {
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first { !$0.isTerminated }
        if app != nil { seen.met = seen.met ?? ProcessInfo.processInfo.systemUptime }
        if kill(export, 0) != 0 || (app == nil && (seen.met != nil || started.timeIntervalSinceNow < -60)) { exit(0) }
        guard let capcut = app?.processIdentifier, let front = workspace.frontmostApplication?.processIdentifier, front != capcut else { continue }
        // The ordinary windows, from front to back.
        let windows = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? [])
            .filter { ($0[kCGWindowLayer as String] as? Int) == 0 }
            .map { (owner: $0[kCGWindowOwnerPID as String] as? pid_t ?? 0, frame: ($0[kCGWindowBounds as String] as? NSDictionary).flatMap { CGRect(dictionaryRepresentation: $0) } ?? .zero) }
        if let place = CGEvent(source: nil)?.location { seen.pointed = windows.first { $0.frame.contains(place) }?.owner ?? 0 }
        if let over = windows.firstIndex(where: { $0.owner == capcut }), let his = windows.firstIndex(where: { $0.owner == front }), over < his, raised.timeIntervalSinceNow < -0.5 {
            raised = Date()
            var window: CFTypeRef?
            AXUIElementCopyAttributeValue(AXUIElementCreateApplication(front), kAXFocusedWindowAttribute as CFString, &window)
            if let window = window { AXUIElementPerformAction(window as! AXUIElement, kAXRaiseAction as CFString) }
        }
    }
}

/// One line at the top of the screen, light on dark, while CapCut needs the front.
final class Notice {
    private let panel: NSPanel
    init(_ text: String) {
        NSApplication.shared.setActivationPolicy(.accessory)
        let label = NSTextField(labelWithString: text)
        label.font = .systemFont(ofSize: 20, weight: .semibold); label.textColor = .white; label.sizeToFit()
        let size = CGSize(width: label.frame.width + 48, height: label.frame.height + 28), screen = NSScreen.main?.visibleFrame ?? .zero
        panel = NSPanel(contentRect: CGRect(x: screen.midX - size.width / 2, y: screen.maxY - size.height - 8, width: size.width, height: size.height),
                        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.level = .statusBar; panel.ignoresMouseEvents = true; panel.isOpaque = false; panel.backgroundColor = .clear
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]        // also over a full-screen app
        let box = NSView(frame: CGRect(origin: .zero, size: size))
        box.wantsLayer = true; box.layer?.backgroundColor = NSColor(white: 0.08, alpha: 0.96).cgColor; box.layer?.cornerRadius = 12
        label.frame.origin = CGPoint(x: 24, y: 14); box.addSubview(label)
        panel.contentView = box; panel.orderFrontRegardless()
    }
    func close() { panel.orderOut(nil) }
}

/// A look as text: one element per line, for `~/.capcutctl` after a failure.
func describe(_ look: Look?) -> String {
    guard let look = look else { return "CapCut did not answer\n" }
    return look.nodes.map { n in
        [n.role, n.label.isEmpty ? "" : "[\(n.label)]", n.value.isEmpty ? "" : "= \(n.value.prefix(160))",
         n.frame.map { "\(Int($0.minX)),\(Int($0.minY)) \(Int($0.width))x\(Int($0.height))" } ?? ""].filter { !$0.isEmpty }.joined(separator: " ")
    }.joined(separator: "\n") + "\n"
}

func json(_ value: Any) -> String {
    (try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes])).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
}

/// Is somebody recording or sharing this screen? The window server knows, for every recorder; the
/// call is not in the public headers, so a Mac without it simply answers no.
var recorded: Bool {
    typealias Watched = @convention(c) () -> Bool
    let graphics = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", RTLD_LAZY)
    return dlsym(graphics, "CGSIsScreenWatcherPresent").map { unsafeBitCast($0, to: Watched.self)() } ?? false
}

func sessionLocked() -> Bool { (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool == true }

/// A closed laptop: it sleeps, locks, and wakes for a minute now and then.
func lidClosed() -> Bool {
    let power = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
    guard power != 0 else { return false }
    defer { IOObjectRelease(power) }
    return IORegistryEntryCreateCFProperty(power, "AppleClamshellState" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() as? Bool == true
}

#if !PRETEND
@main enum Bridge {
    static func fail(_ stop: Stop) -> Never { fputs("\(stop.code): \(stop.text)\n", stderr); exit(2) }

    static func main() {
        var args = Array(CommandLine.arguments.dropFirst())
        func option(_ name: String) -> String? {
            guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
            defer { args.removeSubrange(i...(i + 1)) }
            return args[i + 1]
        }
        let dump = option("--dump"), loud = args.contains("--front")
        args.removeAll { $0 == "--front" }
        let locked = sessionLocked()
        if args.first == "check" {
            return print(json(["accessibility": AXIsProcessTrusted(), "locked": locked, "asleep": CGDisplayIsAsleep(CGMainDisplayID()) != 0, "lid": lidClosed() ? "closed" : "open",
                               "recorded": recorded, "front": NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""] as [String: Any]))
        }
        if locked { fail(Stop("EXPORT_SESSION_LOCKED", "unlock the Mac before native export")) }
        guard AXIsProcessTrusted() else { fail(Stop("EXPORT_ACCESSIBILITY_REQUIRED", "allow this terminal or app in System Settings > Privacy & Security > Accessibility")) }
        if args.count == 2, args[0] == "keep", let export = pid_t(args[1]) { keepUserInFront(during: export) }
        // Before CapCut is there: it comes to the front as soon as it has started.
        let keeper = args.first == "export" && !loud ? startKeeper(for: getppid()) : nil
        // `open` returns before the process is listed.
        let by = Date().addingTimeInterval(args.first == "look" ? 0 : 20)
        var found = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first
        while found == nil && Date() < by { RunLoop.current.run(until: Date().addingTimeInterval(0.05)); found = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first }
        guard let app = found else { fail(Stop("EXPORT_APP_CLOSED", "CapCut is not open")) }
        let screen = MacScreen(app, keeper: keeper)
        if args.first == "look" { return print(describe(screen.look()), terminator: "") }
        guard args.count == 3, args[0] == "export", args[1].hasPrefix("/") else { fail(Stop("EXPORT_USAGE", "bridge check | look | export FOLDER STAGE [--dump FILE] [--front]")) }

        if loud { screen.quiet = false }
        let flow = ExportFlow(screen: screen, folder: args[1], stage: args[2])
        func times() -> [String: Int] { Dictionary(flow.steps.map { ($0.name, $0.ms) }, uniquingKeysWith: +) }
        do {
            let output = try flow.run()
            screen.finish()
            print(json(["output": output, "steps": times(), "quiet": screen.quiet] as [String: Any]))
        } catch {
            let stop = error as? Stop ?? Stop("EXPORT_FAILED", "\(error)")
            let report = "\(stop.code): \(stop.text)\n\(json(times())) quiet: \(screen.quiet)\n\(flow.asked.joined(separator: "\n"))\n\n\(describe(flow.last))"
            if let dump = dump { _ = FileManager.default.createFile(atPath: dump, contents: Data(report.utf8), attributes: [.posixPermissions: 0o600]) }
            screen.finish()
            fail(stop)
        }
    }
}
#endif
