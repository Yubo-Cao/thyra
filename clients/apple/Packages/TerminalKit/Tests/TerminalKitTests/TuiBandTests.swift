import Foundation
import SwiftTerm
import Testing
@testable import TerminalKit

private final class Sink: TerminalDelegate {
    func send(source: Terminal, data: ArraySlice<UInt8>) {}
}

/// A full-screen app drawn into a real SwiftTerm grid: a transcript band from
/// `line` over a pinned prompt box and footer, on the alternate screen.
private func drawApp(_ terminal: Terminal, line: Int, rows: Int) {
    var text = "\u{1b}[?1049h\u{1b}[H"
    for row in 0..<(rows - 3) {
        let n = line + row
        // Paragraph gaps and styled lines, as Claude Code draws them.
        let body = n % 4 == 3 ? "" : (n % 2 == 0 ? "\u{1b}[1mline \(n)\u{1b}[0m" : "line \(n) text")
        text += "\u{1b}[\(row + 1);1H\u{1b}[2K" + body
    }
    text += "\u{1b}[\(rows - 2);1H\u{1b}[2K\u{1b}[7m> prompt\u{1b}[0m"
    text += "\u{1b}[\(rows - 1);1H\u{1b}[2K? for shortcuts"
    text += "\u{1b}[\(rows);1H\u{1b}[2Kfooter"
    terminal.feed(text: text)
}

@MainActor @Test func detectsAnAppScrollInSwiftTermRows() async throws {
    await TerminalCore.warmUp()
    let follower = try #require(ScrollFollower(height: 20, rowHeight: 20, scale: 2, now: 0, roundTripMs: 90, rowsPerWheel: 1))
    let rows = 20
    let terminal = Terminal(delegate: Sink(), options: TerminalOptions(cols: 30, rows: rows, scrollback: 0))
    func digest() -> TuiScreenDigest {
        let snapshot = terminal.contentSnapshot(region: .viewport)
        return TuiScreenDigest(rows: snapshot.rows, columns: snapshot.dimensions.cols)
    }
    drawApp(terminal, line: 100, rows: rows)
    let before = digest()
    #expect(before.rows == rows)
    #expect(before.nonBlank[rows - 3])
    #expect(!before.nonBlank[3])
    drawApp(terminal, line: 97, rows: rows)
    let after = digest()
    #expect(follower.change(before, after, region: nil) == .shift(0...(rows - 4), -3))
    drawApp(terminal, line: 101, rows: rows)
    #expect(follower.change(after, digest(), region: nil) == .shift(0...(rows - 4), 4))
    // A redraw with identical content is no scroll.
    let still = digest()
    drawApp(terminal, line: 101, rows: rows)
    #expect(digest() == still)
}

/// An app at 0 is at the bottom of its transcript and answers after a delay.
/// Trackpad pushes past it, each a new gesture, must never scroll it back up.
@MainActor @Test(arguments: [20, 80, 200]) func scrollingHardIntoTheBottomNeverBouncesBack(rtt: Int) async throws {
    await TerminalCore.warmUp()
    var now = 0.0, position = 30, end = 0, reached = false, replies: [(due: Double, rows: Int)] = []
    for _ in 0..<4 {
        let follower = try #require(ScrollFollower(height: 60, rowHeight: 20, scale: 2, now: now, roundTripMs: rtt,
                                                   rowsPerWheel: 1, end: end))
        for frame in 0..<400 where follower.active {
            if frame < 60 { follower.drag(-1.5, now: now) } else if frame == 60 { follower.release(velocity: -100, now: now) }
            let before = position
            while let reply = replies.first, reply.due <= now {
                position = max(0, position + reply.rows)
                replies.removeFirst()
            }
            let shift = position - before
            if shift != 0 { follower.redraw(shift, exited: Array(repeating: 1, count: abs(shift)), height: 60, now: now) }
            reached = reached || position == 0
            if reached { #expect(position == 0) }
            let wheels = follower.frame(now: now)
            if wheels != 0 { replies.append((now + Double(rtt) / 1000, wheels)) }
            if end != 0 { #expect(follower.offset == 0) }
            now += 1.0 / 60
        }
        end = follower.end
        #expect(end == -1)
    }
    #expect(reached)
}

/// A transcript with a line per number, 200 ms away. Rows go by their line.
@MainActor private final class FarApp {
    var now = 0.0, position = 0, newest = 0, blanks = 0
    var follower: ScrollFollower
    private var replies: [(due: Double, rows: Int)] = [], lines: [Int: Int] = [:], nextID = 0
    static let height = 40

    init() throws { follower = try Self.make(now: 0) }

    private static func make(now: Double, end: Int = 0, above: [Int] = [], below: [Int] = []) throws -> ScrollFollower {
        try #require(ScrollFollower(height: height, rowHeight: 20, scale: 2, now: now, roundTripMs: 200, rowsPerWheel: 1,
                                    end: end, keep: 2000, above: above, below: below))
    }

    /// Line `position` is the last on screen; older lines have higher numbers.
    func row(_ line: Int) -> TuiSeenRow {
        TuiSeenRow(TerminalContentRowSnapshot(absoluteRow: 0, cells: []), hash: line + 1_000_000, nonBlank: true)
    }

    func run(_ frames: Int, drag: Double = 0) {
        for _ in 0..<frames {
            if drag != 0 { follower.drag(drag, now: now) }
            let before = position
            while let reply = replies.first, reply.due <= now {
                position = max(newest, position + reply.rows)
                replies.removeFirst()
            }
            let shift = position - before
            if shift != 0 {
                // Older lines push the bottom rows out, top to bottom.
                let left = shift > 0 ? Array((before..<before + shift).reversed())
                    : Array((position + Self.height..<before + Self.height).reversed())
                let ids = left.map { line in nextID += 1; lines[nextID] = line; return nextID }
                follower.redraw(shift, exited: ids, height: Self.height, now: now)
            }
            let wheels = follower.frame(now: now)
            if wheels != 0 { replies.append((now + 0.2, wheels)) }
            check()
            now += 1.0 / 60
        }
    }

    /// Every row that shows is the one that belongs there.
    private func check() {
        let offset = follower.offset, far = Int(abs(offset).rounded(.up))
        if far > follower.skipped + follower.showing.count { blanks += 1 }
        for (i, id) in follower.showing.enumerated() {
            let line = offset > 0 ? position + Self.height + follower.skipped + follower.showing.count - 1 - i
                : position - 1 - follower.skipped - i
            #expect(lines[id] == line)
        }
    }

    /// Lifts, lets the scroll settle, then starts another gesture after
    /// `output` new lines have moved the screen.
    func next(output: Int = 0) throws {
        follower.release(velocity: 0, now: now)
        run(240)
        let rows = follower.rows()
        func seen(_ ids: [Int]) -> [TuiSeenRow] { ids.compactMap { lines[$0] }.map(row) }
        func screen() -> [Int] { (position..<position + Self.height).reversed() }
        let text = TuiTranscript(columns: 80, band: 0...(Self.height - 1), rows: screen().map(row),
                                 above: seen(rows.above), below: seen(rows.below))
        newest -= output
        position -= output
        let hashes = screen().map { row($0).hash }
        let around = try #require(text.around(TuiScreenDigest(hashes: hashes, nonBlank: hashes.map { _ in true }, columns: 80)))
        func ids(_ rows: [TuiSeenRow]) -> [Int] { rows.map { nextID += 1; lines[nextID] = $0.hash - 1_000_000; return nextID } }
        follower = try Self.make(now: now, end: follower.end, above: ids(around.above), below: ids(around.below))
    }
}

@MainActor @Test func seenRowsReturnAtOnceInThisGestureAndTheNext() async throws {
    await TerminalCore.warmUp()
    let app = try FarApp()
    app.run(240, drag: 0.5)
    app.follower.release(velocity: 0, now: app.now)
    app.run(240)
    #expect(app.position > 80)
    app.follower.touch(now: app.now)
    app.blanks = 0
    app.run(40, drag: -1.5)
    app.run(30, drag: 1.5)
    #expect(app.blanks == 0)
    try app.next()
    app.run(40, drag: -1.5)
    #expect(app.blanks == 0)
}

@MainActor @Test func outputBetweenGesturesKeepsSeenRowsAligned() async throws {
    await TerminalCore.warmUp()
    let app = try FarApp()
    app.run(240, drag: 0.5)
    try app.next()
    app.run(200, drag: -1.5)
    try app.next(output: 7)
    #expect(app.position == -7)
    app.blanks = 0
    app.run(60, drag: 1)
    #expect(app.blanks == 0)
    #expect(app.follower.offset > 0 || app.position > 0)
}

@Test func aHalfWrittenScreenWaitsForTheRest() {
    func screen(_ rows: [Int]) -> TuiScreenDigest { TuiScreenDigest(hashes: rows, nonBlank: rows.map { _ in true }, columns: 80) }
    for rate in [60.0, 120.0] {
        var steady = SteadyScreen(), tick = 0.0
        func accepts(_ rows: [Int]) -> Bool {
            tick += 1
            return steady.accepts(screen(rows), now: tick / rate)
        }
        let torn = accepts([3, 4, 3, 4]), whole = accepts([3, 4, 5, 6])
        #expect(!torn && !whole)
        // The same time passes at any refresh rate.
        let ticks = (1...9).first { _ in accepts([3, 4, 5, 6]) }
        #expect(ticks == (rate == 60 ? 1 : 2))
        // An app that never stops writing is still followed.
        let taken = (0..<Int(rate / 4)).filter { accepts([$0]) }
        #expect(taken.count == 3)
    }
}

/// Claude Code floats a label over the last line while it is scrolled up.
@MainActor @Test func aFloatingLabelStaysOutOfTheBand() async throws {
    await TerminalCore.warmUp()
    let follower = try #require(ScrollFollower(height: 20, rowHeight: 20, scale: 2, now: 0, roundTripMs: 90, rowsPerWheel: 1))
    let rows = 20, label = 16
    let terminal = Terminal(delegate: Sink(), options: TerminalOptions(cols: 60, rows: rows, scrollback: 0))
    func digest(line: Int, floats: Bool) -> TuiScreenDigest {
        drawApp(terminal, line: line, rows: rows)
        if floats { terminal.feed(text: "\u{1b}[\(label + 1);25H Jump to bottom (ctrl+end) \u{2193} ") }
        let snapshot = terminal.contentSnapshot(region: .viewport)
        var digest = TuiScreenDigest(rows: snapshot.rows, columns: snapshot.dimensions.cols)
        digest.pin(snapshot.rows)
        return digest
    }
    let bottom = digest(line: 100, floats: false)
    let up = digest(line: 97, floats: true)
    let further = digest(line: 92, floats: true)
    #expect(bottom.floating == nil && up.floating == label && further.floating == label)
    for (from, to, shift) in [(bottom, up, -3), (up, further, -5), (further, up, 5), (up, bottom, 3)] {
        guard case .shift(let band, let found) = follower.change(from, to, region: nil) else {
            Issue.record("no scroll")
            continue
        }
        #expect(found == shift)
        #expect(from.clear(to.clear(band)) == 0...(label - 1))
    }
}

@MainActor @Test func backgroundOnlyStyledRowPreservesPaintRunsWhileStayingTextuallyBlank() {
    let terminal = Terminal(delegate: Sink(), options: TerminalOptions(cols: 20, rows: 4, scrollback: 0))
    terminal.feed(text: "\u{1b}[1;1H\u{1b}[48;2;40;60;90m     \u{1b}[0m\r\nplain text")
    let snapshot = terminal.contentSnapshot(region: .viewport)
    let digest = TuiScreenDigest(rows: snapshot.rows, columns: snapshot.dimensions.cols)
    // Row 0 has colored background spaces only: textually blank for band matching,
    // yet TuiSeenRow preserves its painted runs so overlays never flash default bg.
    #expect(!digest.nonBlank[0])
    #expect(digest.nonBlank[1])
    let styledBlank = TuiSeenRow(snapshot.rows[0], hash: digest.hashes[0], nonBlank: digest.nonBlank[0])
    #expect(!styledBlank.runs.isEmpty)
    // Detached copy preserves immutable cell runs for safe cross-window caching.
    let detached = styledBlank.detached
    #expect(detached.hash == styledBlank.hash)
    #expect(detached.nonBlank == styledBlank.nonBlank)
    #expect(detached.runs == styledBlank.runs)
}

@MainActor @Test func scrollFollowerAcceptsLateRedrawAfterTimeout() async throws {
    await TerminalCore.warmUp()
    let follower = try #require(ScrollFollower(
        height: 20, rowHeight: 20, scale: 2, now: 0, roundTripMs: 60, rowsPerWheel: 1
    ))
    follower.drag(3, now: 0.01)
    let wheels = follower.frame(now: 0.01)
    #expect(wheels > 0)
    #expect(follower.inFlight)
    #expect(follower.acceptsRedraw(now: 0.01))
    // After timeout (> 600 ms) clears inFlight, acceptsRedraw remains true during late-reply window.
    _ = follower.frame(now: 0.75)
    #expect(!follower.inFlight)
    #expect(follower.acceptsRedraw(now: 0.75))
    #expect(follower.end == 1)
    let recordedEndAt = try #require(follower.endAt)
    // Persisting original endAt across recreated followers lets boundary expire after TTL.
    let recreated = try #require(ScrollFollower(
        height: 20, rowHeight: 20, scale: 2, now: recordedEndAt + 15.0,
        roundTripMs: 60, rowsPerWheel: 1, end: follower.end, endAt: recordedEndAt
    ))
    recreated.drag(3, now: recordedEndAt + 15.0)
    #expect(recreated.frame(now: recordedEndAt + 15.0) > 0)
    // Late redraw on original follower clears end and endAt immediately.
    follower.redraw(3, exited: [1, 2, 3], height: 20, now: 0.85)
    #expect(follower.end == 0)
    #expect(follower.endAt == nil)
}
