// What the export does, as decisions over what CapCut shows. Nothing here touches the Mac:
// export.swift is the hands and eyes, and test/export-flow.test.mjs compiles this file with a
// pretend CapCut that plays back every fault we have met.
//
// One rule everywhere: do a thing, look for its result, and do it again only when nothing
// happened. No step waits a fixed time and hopes.
//
// Clicks and keys go to CapCut alone, behind the app the user is in. Only when CapCut ignores
// them does a step use the front of the screen (`Screen.quiet`).
import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif

/// One element of CapCut's accessibility tree.
struct Node {
    var role = "", title = "", desc = "", value = ""
    var frame: CGRect? = nil
    /// The live element behind it (nil in tests).
    var ref: AnyObject? = nil
    func named(_ name: String) -> Bool { title == name || desc == name }
    var label: String { title.isEmpty ? desc : title }
}

/// One walk over that tree.
struct Look {
    var nodes: [Node]
    /// CapCut's main window.
    var window: CGRect? = nil
    /// Windows that show nothing to a reader: CapCut's adverts are drawn that way.
    var mute: [Node] = []
    func find(_ name: String) -> Node? { nodes.first { $0.named(name) } }
    func has(_ name: String) -> Bool { find(name) != nil }
    var cards: [Node] { nodes.filter { $0.desc == "HomePageDraft" } }
    var titles: Int { nodes.filter { $0.desc.hasPrefix("HomePageDraftTitle:") || $0.title.hasPrefix("HomePageDraftTitle:") }.count }
    var page: CGRect? { window.map { homePage(window: $0, bars: nodes.filter { $0.role == "AXScrollBar" }.compactMap(\.frame)) } }
    /// Where the export dialog says it will write.
    var output: String? { nodes.map(\.value).first { $0.hasPrefix("/") && ["mp4", "mov"].contains(($0 as NSString).pathExtension.lowercased()) } }
    /// The windows on screen, for a message that says what is in the way.
    var windows: [String] {
        nodes.filter { ["AXWindow", "AXSheet", "AXDialog"].contains($0.role) }.map { $0.label.isEmpty ? "untitled window" : $0.label }
    }
}

struct Stop: Error {
    let code: String, text: String
    init(_ code: String, _ text: String) { self.code = code; self.text = text }
}

enum Key: UInt16 { case tab = 48, a = 0, escape = 53 }

/// What lies over a point. A window of CapCut's own stays until a person answers it; another app's may go away.
struct Cover { let name: String, own: Bool }

/// CapCut and the Mac around it. Every `Bool` is false when nothing was sent, so the caller can
/// simply try again.
protocol Screen: AnyObject {
    /// True: clicks and keys go to CapCut's process, and the user keeps the screen, the pointer and
    /// the keyboard. False: CapCut is brought to the front for each, after a notice on the screen.
    var quiet: Bool { get set }
    func now() -> Double
    func wait(_ seconds: Double)
    /// nil while CapCut is too busy to answer, which is never the same as an empty screen.
    func look() -> Look?
    func alive() -> Bool
    /// True once the Mac is locked: CapCut's windows cannot be read or used until it is opened again.
    func locked() -> Bool
    /// Can CapCut take a click now? In the background always; else it comes to the front first.
    func ready() -> Bool
    /// The app that kept the front when CapCut needed it, else nil.
    func heldBy() -> String?
    /// CapCut has its window, on a desktop that the user is not on: behind a full-screen app, for example.
    func onAnotherDesktop() -> Bool
    /// An accessibility press. CapCut answers "done" on cards and on its Export button and then does nothing.
    func press(_ node: Node) -> Bool
    /// Choose an item of CapCut's menu bar, which is not part of a look. False when it is greyed out.
    func menu(_ name: String) -> Bool
    /// The click goes to the window of `node`, also when another window lies over it. False when nothing was sent:
    /// the node is not at that place any more, its window has closed, or the user has the front.
    func click(_ point: CGPoint, on node: Node) -> Bool
    func tap(_ key: Key, command: Bool) -> Bool
    func type(_ text: String) -> Bool
    func wheel(_ pixels: Int32, at point: CGPoint, on node: Node) -> Bool
    /// Who lies over this point of `node`; nil when the point is the node's own.
    func cover(_ point: CGPoint, of node: Node) -> Cover?
    func exists(_ path: String) -> Bool
    /// Changes when CapCut opens the project in this folder: it writes files of its own there at that moment.
    func stamp(_ folder: String) -> String
}

/// The ground of the Export window. It stands beside the controls in a flat list, after them, so a
/// look at the middle of any control finds the ground (seen in CapCut 9.9.0).
let EXPORT_GROUND = "ExportDialog"

// The page is the part of the window left of its vertical scroll bar and level with it
// (CapCut's left sidebar has a shorter bar of its own). Without a bar it is the window.
func homePage(window w: CGRect, bars: [CGRect]) -> CGRect {
    guard let bar = bars.filter({ $0.minX > w.midX }).max(by: { $0.height < $1.height }) else { return w }
    return CGRect(x: w.minX, y: max(w.minY, bar.minY), width: bar.minX - w.minX, height: min(w.maxY, bar.maxY) - max(w.minY, bar.minY))
}
// The card that holds the title, only when the title and the card's centre (where it is
// clicked) are on the page. CapCut lists cards just above or below the page too.
func pickCard(cards: [CGRect], title: CGRect, page: CGRect) -> Int? {
    guard page.contains(title) else { return nil }
    let point = CGPoint(x: title.midX, y: title.midY)
    return cards.firstIndex { $0.contains(point) && page.contains(CGPoint(x: $0.midX, y: $0.midY)) }
}
// A wheel anywhere on the page scrolls it, over a card or not; beside the scroll bar,
// outside the page, it does nothing.
func wheelPoint(page: CGRect) -> CGPoint { CGPoint(x: page.midX, y: page.midY) }
// `hit` and `card` are ancestry chains, the element first and its parents after it.
// CapCut's Qt hit test stops at the window (a sheet when one is open), never the card,
// so a hit is the card's when it is the card, inside the card, or a container the card
// sits in. A sheet, another window or a sibling over the card is none of those.
func cardHitAccepted<T>(hit: [T], card: [T], same: (T, T) -> Bool) -> Bool {
    guard let h = hit.first, let c = card.first else { return false }
    return hit.contains { same($0, c) } || card.contains { same($0, h) }
}

/// CapCut came to the front, `came` = when, so far. Does somebody want to see it? A click on its own window says so, and
/// so does a second try within two seconds. Not in its first ten seconds: then it comes by itself.
func isWanted(came: [Double], openSince: Double, clicked: Bool) -> Bool {
    guard let now = came.last else { return false }
    return clicked || (now - openSince > 10 && came.filter { now - $0 < 2 }.count > 1)
}

/// How long each step may take before it is a failure. Slow machines and cold starts fit well
/// inside; the limits only decide when to stop hoping.
struct Limits {
    /// A cold CapCut, or a project copied a moment ago: its card has taken up to 40 s to appear.
    var home = 60.0
    var open = 60.0, dialog = 60.0, settings = 15.0, start = 15.0, proof = 5.0
    /// CapCut has ignored us for so long: from here on with CapCut in front. A project that is still
    /// loading takes longer to answer, in front as well as behind.
    var deaf = 6.0, loading = 15.0
    /// CapCut's windows have been on another desktop for so long: the user is not on the way back.
    var away = 3.0
    /// A layout must hold still this long before it is clicked.
    var still = 0.3
    /// Home is searched further down only after it has been still this long.
    var search = 1.5
    /// So long after Home showed, CapCut knows that this account may export. Asked sooner it shows an
    /// advert for its paid plan (25 Dec 2026: at 2.3 to 3.0 s in 4 of 4 tries, at 3.4 s and later in none of 6).
    var settle = 3.5
    /// When the advert comes all the same: so long after each one is closed, CapCut is asked again. One more is a no.
    var adverts = [0.0, 3, 8]
}

final class ExportFlow {
    /// `stage` is the file name that is typed: a file gets its final name only after it is checked.
    let screen: Screen, folder: String, project: String, stage: String, limits: Limits
    /// What each step took, in milliseconds.
    private(set) var steps: [(name: String, ms: Int)] = []
    /// Everything CapCut was asked, with the second, and the last thing it showed: the failure report.
    private(set) var asked: [String] = []
    private(set) var last: Look?
    private var homeAt: Double?
    /// The folder's stamp from before the project was opened.
    private var untouched = ""

    /// A project has the name of its folder.
    init(screen: Screen, folder: String, stage: String, limits: Limits = Limits()) {
        self.screen = screen; self.folder = folder; self.stage = stage; self.limits = limits
        project = (folder as NSString).lastPathComponent
    }

    /// Export the project; returns the file CapCut is writing.
    func run() throws -> String {
        try timed("home") { try openProject() }
        try timed("dialog") { try openDialog() }
        let output = try timed("settings") { try settings() }
        try timed("start") { try start(output) }
        return output
    }

    private func note(_ what: String) { asked.append(String(format: "%5.1f s  ", screen.now()) + what) }

    private func timed<T>(_ name: String, _ work: () throws -> T) throws -> T {
        let from = screen.now()
        defer { steps.append((name, Int(((screen.now() - from) * 1000).rounded()))) }
        return try work()
    }

    private func see() throws -> Look? {
        guard screen.alive() else { throw Stop("EXPORT_APP_CLOSED", "CapCut closed during the export") }
        guard !screen.locked() else { throw Stop("EXPORT_SESSION_LOCKED", "the Mac was locked, or its lid closed, before the export had started") }
        guard let look = screen.look() else { return nil }
        last = look
        follow(look)
        return look
    }

    private var awayFrom: Double?
    /// The user is in a full-screen app, or swiped to another desktop, and CapCut's main window does not answer from
    /// there: then CapCut has to come to the front for the clicks, or it waits until they come back.
    private func follow(_ look: Look) {
        guard look.windows.isEmpty, screen.onAnotherDesktop() else { awayFrom = nil; return }
        let from = awayFrom ?? screen.now()
        awayFrom = from
        guard screen.now() - from >= limits.away else { return }
        if screen.quiet { screen.quiet = false; note("CapCut is on another desktop: from here on with CapCut in front") }
        _ = screen.ready()
    }

    /// A step that ran out of time because another app kept the keyboard says so.
    private func failure(_ stop: Stop) -> Stop {
        screen.heldBy().map { Stop("EXPORT_FOCUS_LOST", "CapCut could not work in the background, and \($0) kept the front. Export again when the Mac is free") } ?? stop
    }

    /// CapCut ignored at least two clicks or keys, and had time to hear them: from here on with the front.
    private func after(_ acts: Int, since first: Double, patience: Double? = nil) {
        guard acts >= 2, screen.quiet, screen.now() - first >= patience ?? limits.deaf else { return }
        screen.quiet = false
        note("ignored \(acts) times: from here on with CapCut in front")
    }

    /// `act` until `done` sees the result; again only after `patience` seconds without one.
    private func reach<T>(within limit: Double, patience: Double, act: (Look, Int) throws -> Bool,
                          done: (Look, Int) throws -> T?, missing: (Look?) -> Stop) throws -> T {
        let from = screen.now()
        var acts = 0, first = from, actedAt = -Double.infinity, covered: Stop? = nil
        while true {
            if let look = try see() {
                if let result = try done(look, acts) { return result }
                if screen.now() - actedAt >= patience {
                    after(acts, since: first)
                    do {
                        covered = nil
                        if try act(look, acts) { acts += 1; actedAt = screen.now(); if acts == 1 { first = actedAt } }
                    } catch let stop as Stop where Self.covered.contains(stop.code) { covered = stop }   // it may go away
                }
            }
            if screen.now() - from >= limit { throw covered ?? failure(missing(last)) }
            screen.wait(0.08)
        }
    }

    private func shown(_ look: Look?) -> String {
        guard let look = look, !look.windows.isEmpty else { return "CapCut shows no window" }
        return "CapCut shows: " + look.windows.prefix(4).joined(separator: ", ")
    }

    private static let covered = ["EXPORT_POINT_OCCLUDED", "EXPORT_WINDOW_IN_WAY"]

    /// Click a node at a place that no other CapCut window covers. Throws only when something covers all of it.
    private func click(_ node: Node, called name: String) throws -> Bool {
        guard screen.ready(), let r = node.frame, r.width > 0, r.height > 0 else { return false }
        var cover = Cover(name: "", own: false)
        // The centre first, then the quarters: a small panel over the middle does not matter.
        for (dx, dy) in [(0.5, 0.5), (0.25, 0.3), (0.75, 0.3), (0.25, 0.7), (0.75, 0.7)] {
            let p = CGPoint(x: r.minX + r.width * CGFloat(dx), y: r.minY + r.height * CGFloat(dy))
            guard let over = screen.cover(p, of: node) else { note("click: \(name)"); return screen.click(p, on: node) }
            cover = over
        }
        throw cover.own
            ? Stop("EXPORT_WINDOW_IN_WAY", "\(cover.name) is over \(name). Open the project in CapCut once, answer that window, close CapCut, and export again")
            : Stop("EXPORT_POINT_OCCLUDED", "\(cover.name) is over \(name); close it and export again")
    }

    // MARK: Home

    /// Find this project's card on Home and open it. The exact title is the project's identity:
    /// never the first card, never a name that only starts the same.
    private func openProject() throws {
        let target = "HomePageDraftTitle:" + project, from = screen.now()
        untouched = screen.stamp(folder)
        var layout: [CGRect] = [], stillFrom = from, clickedAt = -Double.infinity, clicks = 0, first = from
        var covered: Stop? = nil, direction: Int32 = -240, dead = 0, scrolled = false, sawCards = false
        while true {
            if let look = try see() {
                if look.has("MainWindowTitleBarExportBtn"), clicks > 0 { return }
                let frames = look.cards.compactMap(\.frame)
                if frames != layout { layout = frames; stillFrom = screen.now() }
                let still = screen.now() - stillFrom
                if !frames.isEmpty { sawCards = true; homeAt = homeAt ?? screen.now() }
                if let page = look.page, let title = look.find(target)?.frame,
                   let i = pickCard(cards: look.cards.map { $0.frame ?? .null }, title: title, page: page) {
                    // Cards move while Home fills up: click only what has stopped moving.
                    if still >= limits.still, screen.now() - clickedAt >= 5 {
                        after(clicks, since: first)
                        do {
                            if try click(look.cards[i], called: "the project card") { clicks += 1; clickedAt = screen.now(); covered = nil; if clicks == 1 { first = clickedAt } }
                        } catch let stop as Stop { covered = stop; clickedAt = screen.now() - 4.5 }
                    }
                } else if !frames.isEmpty, still >= (scrolled ? limits.still : limits.search), clicks == 0, look.titles > 0, let page = look.page {
                    // Not on this part of Home. Look further down, then back up, and go round
                    // again: a project copied a moment ago can still be on its way.
                    if screen.wheel(direction, at: wheelPoint(page: page), on: look.cards[0]) {
                        screen.wait(0.15)
                        let moved = (try see()).map { $0.cards.compactMap(\.frame) != frames } ?? true
                        dead = moved ? 0 : dead + 1
                        if moved { scrolled = true }
                        if dead >= 2 {
                            if direction > 0 { scrolled = false; stillFrom = screen.now() }
                            direction = -direction; dead = 0
                        }
                    }
                }
            }
            if screen.now() - from >= limits.home + (clicks > 0 ? limits.open : 0) {
                if let covered = covered { throw covered }
                if clicks > 0 { throw failure(Stop("EXPORT_PROJECT_NOT_OPENED", "the card was clicked \(clicks) time(s) and the project did not open; \(shown(last))")) }
                if !sawCards { throw failure(Stop("EXPORT_HOME_UNAVAILABLE", "no project cards on CapCut Home after \(Int(limits.home)) s; \(shown(last))")) }
                throw failure(Stop("EXPORT_PROJECT_NOT_ON_HOME", "no card titled \"\(project)\" on CapCut Home after \(Int(limits.home)) s; \(shown(last))"))
            }
            screen.wait(0.08)
        }
    }

    // MARK: Export dialog

    /// Ask for the Export window until it is there. Two things come instead: nothing, while CapCut still
    /// loads the project, and CapCut's advert, a window that no reader can read.
    private func openDialog() throws {
        while let home = homeAt, screen.now() - home < limits.settle { _ = try see(); screen.wait(0.08) }
        let from = screen.now()
        var asks = 0, askAt = from, heardAt = from, covered: Stop? = nil
        var advertAt: Double? = nil, adverts = 0, tries = 0, closedAt = -Double.infinity
        while true {
            if let look = try see() {
                if look.has(EXPORT_GROUND), look.output != nil { return }
                let t = screen.now()
                if let window = look.mute.first(where: { ($0.frame?.width ?? 0) >= 300 && ($0.frame?.height ?? 0) >= 300 }) {
                    if advertAt == nil { advertAt = t; tries = 0 }
                    // The Export window is unread for a fifth of a second too, longer on a busy Mac; the advert for ever.
                    if t - advertAt! >= (isAdvert(window) ? 1 : limits.deaf), t - closedAt >= 2 {
                        if tries == 0 { adverts += 1 }
                        guard adverts <= limits.adverts.count else {
                            throw Stop("EXPORT_NOT_OFFERED", "CapCut shows a window of its own in place of the Export window, and shows it again after it was closed \(adverts - 1) time(s). It cannot be read from here: open the project in CapCut, choose Export and read it. An advert for the paid plan can mean that this account has no free export left for now")
                        }
                        close(window, byPlace: isAdvert(window) && tries < 2)
                        tries += 1; closedAt = t
                    }
                    // It answers, only not with what we asked for: that is no reason to take the front.
                    asks = 0; heardAt = t; askAt = t + limits.adverts[max(adverts, 1) - 1]
                } else {
                    advertAt = nil
                    if t >= askAt {
                        after(asks, since: heardAt, patience: limits.loading)
                        do {
                            covered = nil
                            if try ask(look, asks) { asks += 1; askAt = t + 2 }
                        } catch let stop as Stop where Self.covered.contains(stop.code) { covered = stop }
                    }
                }
            }
            if screen.now() - from >= limits.dialog { throw covered ?? failure(Stop("EXPORT_DIALOG_MISSING", "CapCut's Export window did not open; \(shown(last))")) }
            screen.wait(0.08)
        }
    }

    /// By the menu: behind another app nobody hears a click on the button in the title bar.
    private func ask(_ look: Look, _ asks: Int) throws -> Bool {
        if screen.quiet || asks % 2 == 0, screen.menu("Export") { english = true; note("menu: Export"); return true }
        guard let button = look.find("MainWindowTitleBarExportBtn") else { return false }
        return try click(button, called: "the Export button")
    }

    /// CapCut's menu has English names, so its advert has "Back to edit" in the lower left corner.
    private var english = false

    /// The one window whose "Back to edit" is known by its place: none of its buttons can be read.
    private func isAdvert(_ window: Node) -> Bool {
        window.frame.map { english && abs($0.width - 480) <= 2 && abs($0.height - 600) <= 2 } ?? false
    }

    /// In front, Esc closes a window of CapCut's own. Behind another app Esc is not heard, a click is. The advert can lie
    /// under CapCut's main window, which takes every click that does not name the window (25 Dec 2026).
    private func close(_ window: Node, byPlace: Bool) {
        if screen.quiet, byPlace, let r = window.frame {
            note("click: Back to edit, in CapCut's advert")
            _ = screen.click(CGPoint(x: r.minX + 71, y: r.maxY - 30), on: window)
            return
        }
        if screen.quiet { screen.quiet = false; note("it does not close from behind: from here on with CapCut in front") }
        note("Esc: a window of CapCut's own is in the way")
        _ = screen.tap(.escape, command: false)
    }

    /// The last proof that the right card was opened: CapCut offers the project's name, or it wrote into the project's
    /// folder. The name alone is not enough for a no: CapCut cuts a long one, leaves out what a file name cannot hold,
    /// and offers "Name(1)" when Name.mp4 is there already (25 Dec 2026). So "Name(1)" is not enough for a yes either.
    private func rightProject() throws {
        let from = screen.now(), offered = last?.output.map(name) ?? ""
        if offered == project, project.range(of: "\\(\\d+\\)$", options: .regularExpression) == nil { return }
        while screen.stamp(folder) == untouched {
            guard screen.now() - from < limits.proof else {
                throw Stop("EXPORT_WRONG_PROJECT", "CapCut opened \"\(offered)\", not \"\(project)\"; nothing was exported")
            }
            screen.wait(0.1)
        }
    }

    /// The right project, MP4, our own file name and no copy to CapCut's cloud. Returns the output path.
    private func settings() throws -> String {
        try rightProject()
        try reach(within: limits.settings, patience: 1.5, act: { look, _ in
            if let mp4 = look.find("mp4") { return try self.click(mp4, called: "the mp4 choice") }
            guard let format = look.find("ExportFormatInput") else { return false }
            return try self.click(format, called: "the format list")
        }, done: { look, _ in look.output?.lowercased().hasSuffix(".mp4") == true ? () : nil },
        missing: { _ in Stop("EXPORT_FORMAT", "the Export window does not switch to mp4: set its format to mp4 once by hand") })
        let output: String = try reach(within: limits.settings, patience: 1.5, act: { look, _ in
            guard let field = look.find("ExportFileNameInput"), try self.click(field, called: "the name field") else { return false }
            self.screen.wait(0.15)
            return self.screen.tap(.a, command: true) && self.screen.type(self.stage) && self.screen.tap(.tab, command: false)
        }, done: { look, _ in look.output.flatMap { self.name($0) == self.stage ? $0 : nil } },
        missing: { Stop("EXPORT_NAME_NOT_SET", "the Export window kept \($0?.output ?? "no path")") })
        if screen.exists(output) { throw Stop("EXPORT_STAGE_EXISTS", output) }
        // No copy to CapCut's cloud: off means the box says 0, and an export that cannot get it there stops.
        var looksWithout = 0
        try reach(within: limits.settings, patience: 1, act: { look, n in
            guard let box = look.find(self.cloud) else { return false }
            return n == 0 ? self.screen.press(box) : try self.click(box, called: "the cloud backup box")
        }, done: { look, _ -> Void? in
            guard look.has("ExportOkBtn"), !look.has(self.cloud) else {
                looksWithout = 0
                return look.has("ExportOkBtn") && self.staysHere(look) ? () : nil
            }
            // A CapCut without the box is believed only after ten whole looks in a row without one.
            looksWithout += 1
            self.noBox = looksWithout >= 10
            return self.noBox ? () : nil
        }, missing: { _ in self.cloudIsOn })
        return output
    }

    private let cloud = "automationbackupCheckBox"
    private let cloudIsOn = Stop("EXPORT_CLOUD_BACKUP_ON", "CapCut's cloud backup box did not switch off, so nothing was exported. Switch it off once by hand in the Export window")
    /// True when this export makes no copy in CapCut's cloud: read again right before the start.
    private func staysHere(_ look: Look) -> Bool { look.find(cloud).map { $0.value == "0" } ?? noBox }
    /// Set once the Export window has shown itself whole, and without the box, long enough.
    private var noBox = false

    private func name(_ path: String) -> String { ((path as NSString).lastPathComponent as NSString).deletingPathExtension }

    /// The button is clicked again only while the window still offers to start this very file, so one
    /// export can never become two. Started = our click, and then the button gone in two looks or the file there.
    private func start(_ output: String) throws {
        var gone = 0
        try reach(within: limits.start, patience: 3, act: { look, _ in
            guard let go = look.find("ExportOkBtn"), look.output == output, self.staysHere(look) else { return false }
            return try self.click(go, called: "the Export window's own button")
        }, done: { look, clicks in
            gone = clicks > 0 && !look.has("ExportOkBtn") ? gone + 1 : 0
            return gone >= 2 || (clicks > 0 && self.screen.exists(output)) ? () : nil
        }, missing: { $0.map(self.staysHere) == false ? self.cloudIsOn : Stop("EXPORT_NOT_STARTED", "CapCut did not start the export; \(self.shown($0))") })
    }
}
