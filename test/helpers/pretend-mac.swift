// The real hands of the export (export.swift) on a pretend Mac: nothing is sent, the pointer stays where it is, and
// every act is one line of text. Prints one JSON line per scenario; test/export-hands.test.mjs holds the expectations.
import Cocoa

final class PretendMac: MacScreen {
    /// CapCut's window has number 7 and starts at 100, 50. Each world is a list of answers; the last one stays.
    var inFront = [false], open = [true], places = [CGRect(x: 300, y: 200, width: 100, height: 40)], recorded = false
    /// He goes back to his app while CapCut answers this question for a window.
    var leavesAt = 0
    var acts: [String] = []
    private var clock = 0.0, home = CGPoint(x: 900, y: 500), asked = 0
    static let capcut = NSRunningApplication.current
    static let user = NSWorkspace.shared.runningApplications.first { $0.processIdentifier != capcut.processIdentifier && $0.localizedName != nil }!

    private func next<T>(_ answers: inout [T]) -> T { answers.count > 1 ? answers.removeFirst() : answers[0] }
    private func spot(_ p: CGPoint) -> String { "\(Int(p.x)),\(Int(p.y))" }

    override func now() -> Double { clock }
    override func wait(_ seconds: Double) { clock += seconds }
    override func frontApp() -> NSRunningApplication? { next(&inFront) ? Self.capcut : Self.user }
    override func window(of node: Node) -> (id: CGWindowID, origin: CGPoint, shown: Bool)? {
        asked += 1
        if asked == leavesAt { inFront = [false] }
        return next(&open) ? (7, CGPoint(x: 100, y: 50), true) : nil
    }
    override func frame(_ node: Node) -> CGRect? { next(&places) }
    override func screenIsRecorded() -> Bool { recorded }
    override func raise(_ app: NSRunningApplication) { acts.append(app == Self.capcut ? "front: CapCut" : "front: the user's app") }
    override func tell(_ line: String) { acts.append("says \(line)") }
    override func show(_ text: String) -> Notice? { acts.append("notice"); return nil }
    override func keep(_ export: pid_t) { acts.append("guard") }
    override var pointer: CGPoint? { get { home } set { acts.append("pointer back to \(newValue.map(spot) ?? "nowhere")") } }
    override func post(_ event: CGEvent, toCapcut: Bool) {
        let what: String
        switch event.type {
        case .mouseMoved: what = "move"
        case .leftMouseDown: what = "down"
        case .leftMouseUp: what = "up"
        case .scrollWheel: what = "wheel"
        case .keyDown, .keyUp:
            var length = 0, text = [UniChar](repeating: 0, count: 64)
            event.keyboardGetUnicodeString(maxStringLength: 64, actualStringLength: &length, unicodeString: &text)
            what = (event.type == .keyDown ? "key down " : "key up ") + (event.flags.contains(.maskCommand) ? "command " : "") + (event.flags.contains(.maskShift) ? "shift " : "")
                + "\(event.getIntegerValueField(.keyboardEventKeycode)) \(String(utf16CodeUnits: text, count: length))"
        default: what = "event \(event.type.rawValue)"
        }
        let numbers = [51, 91, 92].map { event.getIntegerValueField(CGEventField(rawValue: $0)!) }
        let pointer = ["move", "down", "up", "wheel"].contains(what)
        acts.append("\(toCapcut ? "CapCut" : "screen"): \(what)" + (pointer ? " at \(spot(event.location))" + (toCapcut ? ", window \(Set(numbers) == [7] ? "7" : "\(numbers)")" : "") : ""))
    }
}

/// CapCut is in front for a step, and the export that wanted it is gone. Only the real `wait` knows that.
final class LeftAlone: MacScreen {
    private let file: String
    private var looks = 0
    init(file: String) { self.file = file; super.init(PretendMac.capcut); quiet = false; write("started") }
    func write(_ line: String) {
        let before = (try? String(contentsOfFile: file, encoding: .utf8)) ?? ""
        try? (before + line + "\n").write(toFile: file, atomically: true, encoding: .utf8)
    }
    override func frontApp() -> NSRunningApplication? { looks += 1; return looks == 1 ? PretendMac.user : PretendMac.capcut }
    override func screenIsRecorded() -> Bool { false }
    override func tell(_ line: String) {}
    override func show(_ text: String) -> Notice? { nil }
    override func raise(_ app: NSRunningApplication) { write(app == PretendMac.capcut ? "front: CapCut" : "front: the user's app") }
}

func play(_ name: String, quiet: Bool, _ set: (PretendMac) -> Void, _ work: (PretendMac, Node) -> Bool) {
    let mac = PretendMac(PretendMac.capcut), node = Node(frame: CGRect(x: 300, y: 200, width: 100, height: 40), ref: AXUIElementCreateSystemWide())
    if !quiet { mac.quiet = false }
    set(mac)
    let said = work(mac, node)
    let line: [String: Any] = ["name": name, "said": said, "acts": mac.acts, "held": mac.heldBy() == PretendMac.user.localizedName ? "the user's app" : mac.heldBy() ?? ""]
    print(String(data: try! JSONSerialization.data(withJSONObject: line, options: [.sortedKeys]), encoding: .utf8)!)
}

@main enum Hands {
    static let middle = CGPoint(x: 350, y: 220)
    static func click(_ mac: PretendMac, _ node: Node) -> Bool { mac.click(middle, on: node) }

    static func main() {
        if CommandLine.arguments.count > 2, CommandLine.arguments[1] == "orphan" {
            let screen = LeftAlone(file: CommandLine.arguments[2])
            _ = screen.ready()
            for _ in 0..<20 { screen.wait(0.1) }
            return screen.write("still here")
        }
        play("behind: a click", quiet: true, { _ in }, click)
        play("behind: the window closes before the press", quiet: true, { $0.open = [true, false] }, click)
        play("behind: the window closes under the press", quiet: true, { $0.open = [true, true, false] }, click)
        play("behind: the card moves before the press", quiet: true, { $0.places = [CGRect(x: 446, y: 200, width: 100, height: 40)] }, click)
        play("behind: the wheel", quiet: true, { _ in }) { $0.wheel(-240, at: middle, on: $1) }
        play("behind: a name", quiet: true, { _ in }) { mac, _ in mac.tap(.a, command: true) && mac.type("a name of 21 letters.") && mac.tap(.tab, command: false) }
        play("a folder, and what CapCut writes into it", quiet: true, { _ in }) { mac, _ in
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).path
            try? FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(atPath: folder) }
            var last = mac.stamp(folder)
            for name in ["draft_info.json", "draft.extra", "draft.extra", "timeline_layout.json", "attachment_editing.json"] {
                usleep(5000)
                try? "x".write(toFile: "\(folder)/\(name)", atomically: false, encoding: .utf8)
                let now = mac.stamp(folder)
                mac.acts.append("\(name): \(now == last ? "the same" : "another") stamp, and it \(mac.stamp(folder) == now ? "stays" : "changes")")
                last = now
            }
            return true
        }
        play("behind: the end", quiet: true, { _ in }) { mac, _ in mac.finish(); return true }
        play("in front: a click", quiet: false, { $0.inFront = [true] }, click)
        play("in front: he goes back to his app before the pointer moves", quiet: false, { $0.inFront = [true, false] }, click)
        play("in front: he goes back to his app before the press", quiet: false, { $0.inFront = [true, true, false] }, click)
        play("in front: he goes back to his app while CapCut names the window for the press", quiet: false, { $0.inFront = [true]; $0.leavesAt = 2 }, click)
        play("in front: the window closes under the press", quiet: false, { $0.inFront = [true]; $0.open = [true, true, false] }, click)
        play("in front: the wheel, and he goes back to his app", quiet: false, { $0.inFront = [true, true, false] }) { $0.wheel(-240, at: middle, on: $1) }
        play("in front: CapCut has to come forward, twice", quiet: false, { $0.inFront = [false, true, true, true, false, true] }) { mac, node in click(mac, node) && mac.tap(.escape, command: false) }
        play("in front: he keeps the front", quiet: false, { _ in }, click)
        play("in front: somebody records the screen", quiet: false, { $0.recorded = true }, click)
        play("in front: the end, and his app does not come", quiet: false, { $0.inFront = [false, true] }) { mac, _ in mac.tap(.tab, command: false) && { mac.finish(); return true }() }
        play("in front: the end, and macOS needs a moment", quiet: false, { $0.inFront = [false, true, true, true, false] }) { mac, _ in mac.tap(.tab, command: false) && { mac.finish(); return mac.frontApp() == PretendMac.user }() }
        play("in front: the end, and he is in his app", quiet: false, { $0.inFront = [false, true, false] }) { mac, _ in mac.tap(.tab, command: false) && { mac.finish(); return true }() }
    }
}
