import Foundation
import SwiftTerm
import Testing
@testable import TerminalKit

// Ported from web/src/terminalSmoothScroll.test.ts so both clients detect and
// glide a full-screen app's band the same way.

private let cell = 20.0
private let prompt = [9001, 9002, 9003, 9004, 9005, 9006, 9007]
/// Transcript lines `from...`, as distinct row hashes.
private func transcript(_ from: Int, _ count: Int) -> [Int] { (0..<count).map { 1000 + from + $0 } }
private func detect(_ prev: [Int], _ curr: [Int], _ sign: Int = 0, blank: Int? = nil) -> TuiScrollRegionShift? {
    TuiBand.detect(prevHashes: prev, currHashes: curr, prevNonBlank: prev.map { $0 != blank },
                   currNonBlank: curr.map { $0 != blank }, preferredSign: sign)
}
private func shift(_ top: Int, _ bottom: Int, _ lines: Int) -> TuiScrollRegionShift {
    TuiScrollRegionShift(regionTop: top, regionBottom: bottom, shiftLines: lines)
}

@Test func findsClaudeTranscriptAbovePinnedPrompt() {
    // 51 rows: 44 transcript rows over a 7-row prompt box and status bar.
    let prev = transcript(100, 44) + prompt
    let curr = transcript(97, 44) + prompt
    #expect(detect(prev, curr, -1) == shift(0, 43, -3))
    #expect(detect(prev, curr) == shift(0, 43, -3))
    // The wheel turned the other way: not this scroll.
    #expect(detect(prev, curr, 1) == nil)
}

@Test func findsScrollDownBetweenHeaderAndFooter() {
    let header = [7001, 7002]
    let footer = Array(prompt.prefix(6))
    #expect(detect(header + transcript(100, 43) + footer, header + transcript(104, 43) + footer, 1) == shift(2, 44, 4))
}

@Test func trimsPinnedRowThatChangedWithTheScroll() {
    let prev = transcript(100, 44) + prompt.prefix(6) + [8001]
    let curr = transcript(97, 44) + prompt.prefix(6) + [8002]
    #expect(detect(prev, curr, -1) == shift(0, 43, -3))
}

@Test func keepsChangingStatusAndHeaderOutsideTheBand() {
    let prev = [8001] + transcript(100, 44) + [9001] + prompt
    for lines in [-3, 3, 15, -15] {
        let curr = [8002] + transcript(100 + lines, 44) + [9002] + prompt
        #expect(detect(prev, curr, lines) == shift(1, 44, lines))
    }
}

@Test func spinnerAndStreamingOutputAreNotScrolls() {
    let prev = transcript(100, 44) + prompt
    var spinner = prev
    spinner[43] = 5555
    #expect(detect(prev, spinner, -1) == nil)
    let blank = 42
    let before = transcript(100, 30) + Array(repeating: blank, count: 14) + prompt
    let after = transcript(100, 38) + Array(repeating: blank, count: 6) + prompt
    for sign in [-1, 0, 1] { #expect(detect(before, after, sign, blank: blank) == nil) }
    #expect(detect(prev, transcript(500, 44) + prompt) == nil)
    // Output that scrolled the transcript while the wheel turned up.
    #expect(detect(prev, transcript(101, 44) + prompt, -1) == nil)
}

@Test func blankOrRepeatedRowsNeverMatch() {
    let none = Array(repeating: false, count: 20)
    let prev = (0..<20).map { $0 < 12 ? 7 : $0 }
    var curr = prev
    curr[0] = 8
    curr[11] = 9
    #expect(TuiBand.detect(prevHashes: prev, currHashes: curr, prevNonBlank: none, currNonBlank: none) == nil)
    let border = (0..<20).map { $0 < 12 ? 3 : $0 }
    var shifted = border
    shifted[0] = 4
    shifted[11] = 5
    let all = Array(repeating: true, count: 20)
    #expect(TuiBand.detect(prevHashes: border, currHashes: shifted, prevNonBlank: all, currNonBlank: all) == nil)
}

@Test func blankParagraphGapsNeverPinTheBand() {
    // A blank line after every two lines, so a three-line scroll leaves
    // every blank row where a blank row was.
    let blank = 42
    func doc(_ line: Int) -> Int { line % 3 == 1 ? blank : 1000 + line }
    func frame(_ from: Int) -> [Int] { (0..<44).map { doc(from + $0) } + prompt }
    for from in stride(from: 100, to: 85, by: -3) {
        #expect(detect(frame(from), frame(from - 3), -1, blank: blank) == shift(0, 43, -3))
    }
    for from in stride(from: 99, to: 84, by: -3) {
        #expect(doc(from + 43) == blank)
        #expect(detect(frame(from), frame(from - 3), -1, blank: blank) == shift(0, 43, -3))
        #expect(detect(frame(from - 3), frame(from), 1, blank: blank) == shift(0, 43, 3))
    }
}

@Test func blankRowUnderPinnedHeaderJoinsTheBand() {
    let blank = 42
    let header = [7001, blank]
    #expect(detect(header + transcript(100, 42) + prompt, header + transcript(97, 42) + prompt, -1, blank: blank)
        == shift(1, 43, -3))
}

@Test func identicalOrTinyScreensAreNotScrolls() {
    let frame = transcript(100, 44) + prompt
    #expect(detect(frame, frame, -1) == nil)
    #expect(detect([1, 2, 3, 4, 5, 6, 7], [9, 1, 2, 3, 4, 5, 6]) == nil)
    #expect(detect(frame, Array(frame.dropFirst())) == nil)
}

private let up = shift(0, 43, -3)

private func run(_ glide: inout TuiRegionGlide<String>, from: Double) -> [Double] {
    var offsets: [Double] = []
    var t = from + 1000 / 120
    while glide.tick(t) {
        offsets.append(glide.offset)
        t += 1000 / 120
    }
    offsets.append(glide.offset)
    return offsets
}

@Test func glideStartsWhereTheBandWasAndSettles() {
    var glide = TuiRegionGlide<String>()
    glide.shifted(up, cellHeight: cell, exited: ["x41", "x42", "x43"], now: 0)
    #expect(glide.active)
    // Line p of the old frame now sits at row p + 3, drawn at p.
    #expect(glide.offset == Double(up.shiftLines) * cell)
    #expect(glide.exiting == ["x41", "x42", "x43"])
    let offsets = run(&glide, from: 0)
    var previous = Double(up.shiftLines) * cell
    for offset in offsets {
        #expect(offset >= previous)
        #expect(offset <= 0)
        previous = offset
    }
    #expect(offsets.last == 0)
    #expect(Double(offsets.count) * 1000 / 120 < 250)
    #expect(!glide.active)
    #expect(glide.exiting.isEmpty)
}

@Test func glideIsFrameRateIndependent() {
    func at(_ hz: Double, _ ms: Double) -> Double {
        var glide = TuiRegionGlide<String>()
        glide.shifted(up, cellHeight: cell, exited: [], now: 0)
        var t = 1000 / hz
        while t <= ms + 1e-9 {
            _ = glide.tick(t)
            t += 1000 / hz
        }
        return glide.offset
    }
    for ms in [50.0, 100] {
        let reference = at(240, ms)
        #expect(reference < -TuiRegionGlide<String>.snapEpsilon)
        for hz in [60.0, 120] { #expect(abs(at(hz, ms) - reference) < 0.05) }
    }
}

@Test func scrollDownStartsBelowAndSettles() {
    var glide = TuiRegionGlide<String>()
    glide.shifted(shift(2, 44, 4), cellHeight: cell, exited: ["a", "b", "c", "d"], now: 0)
    #expect(glide.offset == 4 * cell)
    let offsets = run(&glide, from: 0)
    for i in 1..<offsets.count { #expect(offsets[i] <= offsets[i - 1]) }
    #expect(offsets.min() == 0)
}

@Test func sameWayScrollsCompoundWithoutJumping() {
    var glide = TuiRegionGlide<String>()
    glide.shifted(up, cellHeight: cell, exited: ["a41", "a42", "a43"], now: 0)
    _ = glide.tick(16)
    let before = glide.offset
    func exitY(_ index: Int) -> Double { Double(44 + index) * cell + glide.offset }
    let a41 = exitY(0)
    glide.shifted(shift(0, 43, -2), cellHeight: cell, exited: ["b42", "b43"], now: 16)
    #expect(abs(glide.offset - (before - 2 * cell)) < 1e-9)
    #expect(glide.exiting.first == "b42")
    if let index = glide.exiting.firstIndex(of: "a41") { #expect(abs(exitY(index) - a41) < 1e-9) }
    #expect(glide.exiting.count == Int((abs(glide.offset) / cell).rounded(.up)))
    // A fling caps at 12 lines.
    for _ in 0..<10 { glide.shifted(shift(0, 43, -6), cellHeight: cell, exited: [], now: 16) }
    #expect(glide.offset == -12 * cell)
}

@Test func glideContinuesThroughABandEdgeThatMovedSlightly() {
    var glide = TuiRegionGlide<String>()
    glide.shifted(up, cellHeight: cell, exited: ["a41", "a42", "a43"], now: 0)
    _ = glide.tick(16)
    var before = glide.offset
    let shorter = shift(1, 42, -3)
    #expect(glide.band(for: shorter) == up)
    glide.shifted(shorter, cellHeight: cell, exited: ["b41", "b42", "b43"], now: 16)
    #expect(abs(glide.offset - (before - 3 * cell)) < 1e-9)
    #expect(glide.regionTop == 0 && glide.regionBottom == 43)
    _ = glide.tick(32)
    before = glide.offset
    glide.shifted(shift(2, 41, -1), cellHeight: cell, exited: ["c43"], now: 32)
    #expect(abs(glide.offset - (before - cell)) < 1e-9)
    #expect(glide.regionTop == 0 && glide.regionBottom == 43)
    #expect(glide.exiting.first == "c43")
    // Three rows off is another band: it starts over.
    let other = shift(3, 43, -2)
    #expect(glide.band(for: other) == other)
    glide.shifted(other, cellHeight: cell, exited: ["d42", "d43"], now: 32)
    #expect(glide.offset == -2 * cell)
    #expect(glide.regionTop == 3)
}

@Test func reversalOrAnotherBandStartsOver() {
    var glide = TuiRegionGlide<String>()
    glide.shifted(up, cellHeight: cell, exited: ["a", "b", "c"], now: 0)
    _ = glide.tick(8)
    glide.shifted(shift(0, 43, 2), cellHeight: cell, exited: ["d", "e"], now: 8)
    #expect(glide.offset == 2 * cell)
    #expect(glide.exiting == ["d", "e"])
    glide.shifted(shift(0, 40, 1), cellHeight: cell, exited: ["f"], now: 8)
    #expect(glide.offset == cell)
    #expect(glide.regionBottom == 40)
    glide.reset()
    #expect(!glide.active)
    #expect(glide.offset == 0)
    #expect(glide.exiting.isEmpty)
    let moved = glide.tick(100)
    #expect(!moved)
}

@Test func streamOfRedrawsGlidesSteadily() {
    // Redraws every 80 ms of 3 lines: the glide keeps moving between them
    // instead of stopping at each one.
    var glide = TuiRegionGlide<String>()
    var stalls = 0
    var t = 0.0
    for step in 0..<8 {
        glide.shifted(up, cellHeight: cell, exited: [], now: t)
        let start = glide.offset
        for _ in 0..<9 {
            t += 1000 / 120
            _ = glide.tick(t)
        }
        if step > 2, glide.offset == start { stalls += 1 }
        #expect(glide.offset >= -12 * cell && glide.offset <= 0)
    }
    #expect(stalls == 0)
}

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

@Test func detectsAnAppScrollInSwiftTermRows() {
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
    #expect(TuiBand.detect(before, after, preferredSign: -1) == shift(0, rows - 4, -3))
    drawApp(terminal, line: 101, rows: rows)
    #expect(TuiBand.detect(after, digest(), preferredSign: 1) == shift(0, rows - 4, 4))
    // A redraw with identical content is no scroll.
    let still = digest()
    drawApp(terminal, line: 101, rows: rows)
    #expect(digest() == still)
}

@Test func rowsTheFingerAlreadyShowedAreNotGlidedAgain() {
    // The finger led by one row before the redraw of three landed: only two glide.
    var glide = TuiRegionGlide<String>()
    glide.shifted(up, cellHeight: cell, exited: ["a", "b", "c"], now: 0)
    glide.absorb(cell)
    #expect(glide.offset == -2 * cell)
    #expect(glide.active)
    // Every row already shown: nothing left to glide.
    glide.absorb(2 * cell)
    #expect(!glide.active)
    #expect(glide.offset == 0)
    // Never past the redraw to the other side.
    glide.shifted(up, cellHeight: cell, exited: [], now: 10)
    glide.absorb(5 * cell)
    #expect(!glide.active && glide.offset == 0)
}
