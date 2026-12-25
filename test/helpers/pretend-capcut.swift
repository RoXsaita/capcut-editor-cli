// A pretend CapCut for flow.swift: a clock that only moves when somebody waits, a Home that
// fills up slowly, and every fault the real one has shown us. Prints one JSON line per scenario;
// test/export-flow.test.mjs holds the expectations.
import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif

final class Pretend: Screen {
    // The world, set per scenario. Times are seconds after the start.
    var windowAt = 0.4, cardsAt = 0.6, titlesAt = 0.7, targetAt = 0.0, settlesAt = 0.9
    var busy: [ClosedRange<Double>] = []           // CapCut does not answer
    var library = 12, targetPlace = 0              // ten cards a row
    var overlay: (name: String, range: ClosedRange<Double>)? = nil
    var panel: String? = nil                       // something small over the first card's centre
    var loadSeconds = 1.5
    var swallowed: [String: Int] = [:]             // "card", "menu", "export", "ok": acts that do nothing
    var deaf = false                               // CapCut takes no clicks or keys in the background
    var numbSeconds = 0.0                          // the project is on screen, and nobody hears "Export" yet
    var accountAt = 0.0, advertStays = false       // asked for an export before this, CapCut shows its advert
    var advert = CGRect(x: 614, y: 223, width: 480, height: 600), backToEdit = CGPoint(x: 24, y: 556)
    var above: (name: String, range: ClosedRange<Double>)? = nil   // another app's window over CapCut, seen only in front
    var stolen: [ClosedRange<Double>] = []         // the user is in another app and keeps it
    var unread: [ClosedRange<Double>] = []         // CapCut's windows are on another desktop, and none of them answers from there
    var movesAt = Double.infinity                  // a new project appears on Home and moves every card
    var lands: String? = nil                       // the click on the card opens this project
    var offers: String? = nil                      // the name in the Export window, when it is not the project's
    var writes = true                              // CapCut writes into the folder of the project it opens
    var restored: String? = nil                    // CapCut starts with this project open
    var lingers = 0.0                              // Home is still there so long after a card is opened, without that card
    var english = true                             // the menu bar has English names
    var files: Set<String> = [], cloud = false, cloudStuck = false, format = "mp4"
    var boxAfter = 0.0                             // the cloud backup box shows so long after the Export window
    // These count the looks at the Export window after our name was typed.
    var hidden: Set<Int> = []                      // looks that do not see its button
    var boxOnFrom = Int.max                        // the cloud backup switches itself on
    var forgetsFrom = Int.max                      // the name field takes the project's name again
    var diesAt = Double.infinity, locksAt = Double.infinity
    enum Place { case home, editor, advert, dialog, rendering }
    var place = Place.home

    // What happened.
    var opened: [String] = [], starts = 0, started = "", typed = "", elsewhere = 0, scrolled = 0, uploads = false
    var quiet = true, fronts = 0, adverts = 0, strayClicks = 0
    private var t = 0.0, front = false, loadingUntil = 0.0, numbUntil = 0.0, scroll = 0.0, listing = false, selected = false, focused = false, fileName = "", field = ""
    private var editorAt = Double.infinity, dialogAt = 0.0, looksSince: Int? = nil
    var project = "Take One"

    func now() -> Double { t }
    func wait(_ s: Double) { t += s; if stolen.contains(where: { $0.contains(t) }) { front = false } }
    func alive() -> Bool { t < diesAt }
    func locked() -> Bool { t >= locksAt }
    func exists(_ path: String) -> Bool { files.contains(path) }
    func stamp(_ folder: String) -> String { writes && folder == "/drafts/\(opened.last ?? "")" ? "written" : "as it was" }
    func heldBy() -> String? { !quiet && !front ? "Mail" : nil }
    func onAnotherDesktop() -> Bool { t >= windowAt && !front && unread.contains { $0.contains(t) } }
    /// Behind another app, a click is sent and may still go unheard.
    private var heard: Bool { !quiet || !deaf }
    func ready() -> Bool {
        if quiet { return true }
        if stolen.contains(where: { $0.contains(t) }) { wait(1); front = false; return false }
        if !front { front = true; fronts += 1 }
        return true
    }

    private let window = CGRect(x: 0, y: 33, width: 1728, height: 999)
    private var names: [String] {
        // Near-namesakes sit around the target: only the exact title counts.
        var all = (0..<library).map { $0 % 2 == 0 ? "Take One \($0 + 2)" : "Take On\($0)" }
        if t >= targetAt { all.insert(project, at: min(targetPlace, all.count)) }
        if t >= movesAt { all.insert("Client Video", at: 0) }
        if editorAt < .infinity { all.removeAll { $0 == project } }
        return all
    }
    private func card(_ i: Int) -> CGRect {
        let jump = t < settlesAt ? (t * 10).truncatingRemainder(dividingBy: 2) * 90 : 0
        return CGRect(x: 240 + 146 * Double(i % 10), y: 200 + 178 * Double(i / 10) - scroll + jump, width: 134, height: 174)
    }
    private func title(_ r: CGRect) -> CGRect { CGRect(x: r.minX + 5, y: r.maxY - 22, width: 100, height: 14) }

    /// A look takes time, so what it saw is a little old when it is there.
    func look() -> Look? {
        if t >= editorAt { place = .editor; editorAt = .infinity }
        if busy.contains(where: { $0.contains(t) }) { wait(1.5); return nil }
        defer { wait(0.05) }
        var nodes = [Node(role: "AXApplication", title: "CapCut")]
        guard t >= windowAt, !onAnotherDesktop() else { return Look(nodes: nodes) }
        nodes.append(Node(role: "AXWindow", title: "CapCut", frame: window))
        if let o = overlay, o.range.contains(t) { nodes.append(Node(role: "AXWindow", title: o.name, frame: window)) }
        guard place == .home || t >= loadingUntil else { return Look(nodes: nodes, window: window) }
        var mute: [Node] = []
        switch place {
        case .home:
            nodes.append(Node(role: "AXScrollBar", frame: CGRect(x: 1684, y: 77, width: 10, height: 947)))
            for (i, name) in names.enumerated() where t >= cardsAt {
                let r = card(i)
                // Only cards near the page are in CapCut's tree.
                guard r.maxY > -100, r.minY < 1300 else { continue }
                nodes.append(Node(role: "AXGroup", desc: "HomePageDraft", frame: r, ref: name as NSString))
                if t >= titlesAt { nodes.append(Node(role: "AXStaticText", desc: "HomePageDraftTitle:" + name, frame: title(r))) }
            }
        case .editor, .advert, .dialog, .rendering:
            nodes.append(Node(role: "AXButton", title: "MainWindowTitleBarExportBtn", frame: CGRect(x: 1600, y: 40, width: 60, height: 24)))
            mute.append(Node(role: "AXWindow", frame: CGRect(x: 1533, y: 936, width: 183, height: 88)))   // CapCut's own button, always there
            if place == .advert { mute.append(Node(role: "AXWindow", frame: advert)) }
            if place == .editor || place == .advert { break }
            nodes.append(Node(role: "AXWindow", title: "ExportDialog", frame: CGRect(x: 504, y: 201, width: 720, height: 663)))
            if place == .rendering { break }
            looksSince = looksSince.map { $0 + 1 }
            if (looksSince ?? 0) >= boxOnFrom { cloud = true }
            if (looksSince ?? 0) >= forgetsFrom { fileName = project }
            nodes.append(Node(role: "AXTextField", title: "ExportFileNameInput", value: field, frame: CGRect(x: 800, y: 300, width: 300, height: 24)))
            nodes.append(Node(role: "AXButton", title: "ExportFormatInput", frame: CGRect(x: 800, y: 400, width: 300, height: 24)))
            nodes.append(Node(role: "AXStaticText", value: "/exports/\(fileName).\(format)"))
            if t >= dialogAt + boxAfter { nodes.append(Node(role: "AXCheckBox", title: "automationbackupCheckBox", value: cloud ? "1" : "0", frame: CGRect(x: 520, y: 800, width: 16, height: 16))) }
            if !hidden.contains(looksSince ?? 0) { nodes.append(Node(role: "AXButton", title: "ExportOkBtn", frame: CGRect(x: 1100, y: 800, width: 90, height: 30))) }
            if listing { nodes.append(Node(role: "AXStaticText", title: "mp4", frame: CGRect(x: 800, y: 430, width: 300, height: 24))) }
        }
        return Look(nodes: nodes, window: window, mute: mute)
    }

    private func swallow(_ what: String) -> Bool {
        guard let n = swallowed[what], n > 0 else { return false }
        swallowed[what] = n - 1; return true
    }

    /// CapCut says yes to many presses it then ignores: cards, its Export button, the backup box here.
    func press(_ node: Node) -> Bool { true }

    func menu(_ name: String) -> Bool {
        wait(0.05)
        guard english, name == "Export", place == .editor, t >= loadingUntil else { return false }
        if !swallow("menu") { openDialog() }
        return true
    }
    private func openDialog() {
        guard t >= numbUntil else { return }
        if t < accountAt || advertStays { place = .advert; adverts += 1; return }
        place = .dialog; dialogAt = t; loadingUntil = t + 0.4; fileName = offers ?? opened.last ?? ""; field = fileName
    }

    /// A card is where its project is now.
    private func frame(_ node: Node) -> CGRect? {
        guard let name = node.ref as? String else { return node.frame }
        return names.firstIndex(of: name).map(card)
    }

    func click(_ p: CGPoint, on node: Node) -> Bool {
        guard ready(), !onAnotherDesktop() else { return false }
        wait(0.15)
        guard frame(node)?.contains(p) == true else { return false }
        wait(0.05)
        guard heard else { return true }
        switch place {
        case .home:
            // The click lands on whatever is there now, not on what was there a moment ago.
            if let i = names.indices.first(where: { card($0).contains(p) }), !swallow("card") {
                opened.append(lands ?? names[i]); editorAt = t + lingers; loadingUntil = editorAt + loadSeconds; numbUntil = loadingUntil + numbSeconds
                if lingers == 0 { place = .editor; editorAt = .infinity }
            }
        case .editor:
            // Behind another app, the title bar takes no clicks.
            if !quiet, CGRect(x: 1600, y: 40, width: 60, height: 24).contains(p), !swallow("export") { openDialog() }
        case .advert:
            // It lies under the main window: a click on anything else never reaches it.
            if node.frame == advert, CGRect(x: advert.minX + backToEdit.x, y: advert.minY + backToEdit.y, width: 94, height: 28).contains(p) { place = .editor }
            else { strayClicks += 1 }                                                                                                     // Join Pro is one of them
        case .dialog:
            focused = CGRect(x: 800, y: 300, width: 300, height: 24).contains(p)
            if listing, CGRect(x: 800, y: 430, width: 300, height: 24).contains(p) { format = "mp4"; listing = false }
            else if CGRect(x: 800, y: 400, width: 300, height: 24).contains(p) { listing = true }
            else if focused { selected = false }
            else if CGRect(x: 520, y: 800, width: 16, height: 16).contains(p), !cloudStuck { cloud.toggle() }
            else if CGRect(x: 1100, y: 800, width: 90, height: 30).contains(p), !swallow("ok") { starts += 1; uploads = cloud; started = fileName; place = .rendering }
        default: break
        }
        return true
    }

    func tap(_ key: Key, command: Bool) -> Bool {
        guard ready() else { return false }
        wait(0.05)
        guard heard else { return true }
        if !quiet, !front { elsewhere += 1; return true }
        if key == .escape, place == .advert, !quiet { place = .editor }
        if key == .a, command, focused { selected = true }
        if key == .tab, focused { fileName = field; focused = false; looksSince = 0 }        // CapCut takes the name when its field is left
        return true
    }

    func type(_ text: String) -> Bool {
        guard ready() else { return false }
        guard heard else { return true }
        if place == .dialog, focused { field = selected ? text : field + text; typed = text; selected = false }
        return true
    }

    func wheel(_ pixels: Int32, at point: CGPoint, on node: Node) -> Bool {
        guard ready(), node.frame != nil else { return false }
        guard heard else { return true }
        scrolled += 1
        let rows = Double((names.count + 9) / 10), most = max(0, 200 + rows * 178 - 1024)
        scroll = min(most, max(0, scroll - Double(pixels))); wait(0.05)
        return true
    }

    func cover(_ p: CGPoint, of node: Node) -> Cover? {
        if let o = overlay, o.range.contains(t) { return Cover(name: "Another CapCut window (\(o.name))", own: true) }
        if let a = above, !quiet, a.range.contains(t) { return Cover(name: a.name, own: false) }
        if let panel = panel, place == .home, let r = node.frame, CGRect(x: r.midX - 20, y: r.midY - 20, width: 40, height: 40).contains(p) { return Cover(name: panel, own: true) }
        return nil
    }
}

func play(_ name: String, limits: Limits = Limits(), _ set: (Pretend) -> Void) {
    let world = Pretend(); set(world)
    if let open = world.restored { world.opened = [open]; world.place = .editor }
    let flow = ExportFlow(screen: world, folder: "/drafts/\(world.project)", stage: "stage-1", limits: limits)
    var result: [String: Any] = ["name": name]
    do { result["output"] = try flow.run() } catch let stop as Stop { result["code"] = stop.code; result["text"] = stop.text } catch { result["code"] = "\(error)" }
    result["seconds"] = (world.now() * 100).rounded() / 100
    result["opened"] = world.opened; result["starts"] = world.starts; result["typed"] = world.typed; result["elsewhere"] = world.elsewhere
    result["scrolled"] = world.scrolled; result["uploads"] = world.uploads; result["started"] = world.started; result["fronts"] = world.fronts; result["adverts"] = world.adverts; result["strayClicks"] = world.strayClicks
    result["steps"] = flow.steps.map(\.name)
    print(String(data: try! JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]), encoding: .utf8)!)
}

@main enum Scenarios {
    static func main() {
        play("ready at once") { _ in }
        // 13 Dec 2026: the bridge gave a cold CapCut 10 s, then said there were no cards. A fixed
        // 25 s sleep hid it, on every export, until this test took its place.
        play("cold start, cards after 14 s, titles after 16 s") { $0.windowAt = 4; $0.cardsAt = 14; $0.titlesAt = 16; $0.settlesAt = 17 }
        play("the same cold start with the old limit of 10 s", limits: Limits(home: 10)) { $0.windowAt = 4; $0.cardsAt = 14; $0.titlesAt = 16; $0.settlesAt = 17 }
        play("project copied a moment ago, listed after 38 s") { $0.targetAt = 38; $0.library = 60 }
        play("CapCut too busy to answer while it starts") { $0.busy = [0.5...6, 7...9] }
        play("a window lies over Home for 12 s") { $0.overlay = ("Link media", 0...12) }
        play("a window stays over Home") { $0.overlay = ("Link media", 0...900) }
        play("a window lies over the Export window for 3 s") { $0.overlay = ("What is new", 5.2...8.2) }
        play("a window stays over the Export window") { $0.overlay = ("What is new", 5.2...900) }
        play("something small over the middle of the card") { $0.panel = "A CapCut tip" }
        play("the card comes a second after the others") { $0.targetAt = 1.9 }
        play("the titles come three seconds after the cards") { $0.titlesAt = 3.7 }
        play("Home stays for three seconds after the click") { $0.lingers = 3; $0.library = 60 }
        play("CapCut starts with another project open") { $0.restored = "Client Video" }
        play("an old project far down Home") { $0.library = 290; $0.targetPlace = 250 }
        play("a project Home never lists") { $0.targetAt = 9999; $0.library = 40 }
        play("no cards at all") { $0.cardsAt = 9999 }
        play("the first click on the card is swallowed") { $0.swallowed = ["card": 1] }
        play("the menu and the Export button are swallowed once") { $0.swallowed = ["menu": 1, "export": 1] }
        // 25 Dec 2026: 4 of 14 real exports asked too early and got the advert; one asked while the project was loading.
        play("asked too early, CapCut shows its advert") { $0.accountAt = 5 }
        play("the advert has its size and other buttons") { $0.accountAt = 5; $0.backToEdit.x = 200 }
        play("the advert has another size, and nobody knows its buttons") { $0.accountAt = 5; $0.advert.size.width = 560 }
        play("CapCut knows the account only after 12 s") { $0.accountAt = 12 }
        play("the advert comes back every time") { $0.advertStays = true }
        play("a CapCut in another language") { $0.english = false }
        play("a CapCut in another language shows its advert") { $0.english = false; $0.accountAt = 25 }
        play("a project on screen that hears no Export for 9 s") { $0.numbSeconds = 9 }
        play("CapCut is busy for 16 s with the project, and misses the first Export") { $0.busy = [3.5...20]; $0.swallowed = ["menu": 1] }
        play("the start is swallowed twice") { $0.swallowed = ["ok": 2] }
        // 25 Dec 2026: a click that waited landed on the card that had moved under it.
        for ms in stride(from: 900, through: 2100, by: 25) { play("a new project appears on Home after \(ms) ms") { $0.movesAt = Double(ms) / 1000 } }
        play("the click opens another project") { $0.lands = "Client Video" }
        play("the click opens the neighbour, and CapCut offers our name for it") { $0.project = "Take One(1)"; $0.lands = "Take One"; $0.offers = "Take One(1)" }
        play("a file with the project's name is there") { $0.offers = "Take One(1)" }
        play("a project whose name ends in a number") { $0.project = "Take One(1)" }
        play("a long name that CapCut cuts") { $0.project = "A name with a colon: and more letters than CapCut offers"; $0.offers = "A name with a colon and more letters than C" }
        play("a CapCut that writes nothing into the folder") { $0.writes = false }
        play("a CapCut that writes nothing, and a file with the project's name") { $0.writes = false; $0.offers = "Take One(1)" }
        play("CapCut hears nothing in the background") { $0.deaf = true }
        // 24 Dec 2026: the user went back to another app between the check and the key.
        play("it hears nothing, and the user keeps taking the front") { $0.deaf = true; $0.stolen = [12...14, 16...18, 19...20] }
        play("it hears nothing, and another app's window lies over it for a while") { $0.deaf = true; $0.above = ("Google Chrome", 0...20) }
        play("it hears nothing, and another app's window stays over it") { $0.deaf = true; $0.above = ("Google Chrome", 0...900) }
        play("it hears nothing, and the user stays in another app") { $0.deaf = true; $0.stolen = [1.2...9999] }
        // 25 Dec 2026: the user was in a full-screen window, and the export stood still for 45 s, until he left it.
        // CapCut's main window answers from its own desktop; here not even that does.
        play("CapCut is on another desktop and cannot be read there") { $0.unread = [0...9999] }
        play("it goes there while the Export window is open") { $0.unread = [5.2...9999] }
        play("the user looks at another desktop for two seconds") { $0.unread = [1...3] }
        play("CapCut is on another desktop, and the user stays in another app") { $0.unread = [0...9999]; $0.stolen = [0...9999] }
        play("cloud backup is on and the format is mov") { $0.cloud = true; $0.format = "mov" }
        play("the cloud backup box appears late, and is on") { $0.cloud = true; $0.boxAfter = 1.6 }
        play("a CapCut without a cloud backup box") { $0.boxAfter = 9999 }
        for look in 1...8 { play("the cloud backup switches itself on at look \(look)") { $0.cloudStuck = true; $0.boxOnFrom = look } }
        for look in 1...8 { play("the name is forgotten at look \(look)") { $0.forgetsFrom = look } }
        play("two looks do not see the button, before our click") { $0.hidden = [3, 4] }
        for look in 1...8 { play("the start is missed, and look \(look) does not see the button") { $0.swallowed = ["ok": 1]; $0.hidden = [look] } }
        play("cloud backup will not switch off") { $0.cloud = true; $0.cloudStuck = true }
        play("the file is there already") { $0.files = ["/exports/stage-1.mp4"] }
        play("CapCut closes in the middle") { $0.diesAt = 2 }
        play("the lid is closed in the middle") { $0.locksAt = 2 }
    }
}
