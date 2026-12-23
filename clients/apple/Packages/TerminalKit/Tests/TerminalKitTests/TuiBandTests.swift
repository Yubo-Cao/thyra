import Foundation
import SwiftTerm
import Testing
@testable import TerminalKit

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

@Test func detectsCoalescedScrollWithSixRowsLeft() {
    let previous = transcript(100, 28) + prompt
    for lines in [22, -22] {
        #expect(detect(previous, transcript(100 + lines, 28) + prompt, lines) == shift(0, 27, lines))
    }
    #expect(detect(previous, transcript(123, 28) + prompt) == nil)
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

@Test func lostOverlapExcludesPinnedEditsAndNewOutput() {
    func digest(_ rows: [Int]) -> TuiScreenDigest {
        .init(hashes: rows, nonBlank: rows.map { $0 != 0 }, columns: 80)
    }
    let band = transcript(100, 28)
    let previous = digest(band + prompt)
    func lost(_ rows: [Int]) -> Bool {
        TuiBand.lostOverlap(previous, digest(rows), region: 0...27, preferredSign: -1)
    }
    #expect(!lost(band + transcript(30, 7)))
    #expect(!lost(transcript(101, 28) + prompt))
    #expect(!lost([1234] + band.dropFirst() + prompt))
    #expect(lost(transcript(60, 28) + prompt))
    let before = digest(transcript(100, 20) + Array(repeating: 0, count: 8) + prompt)
    #expect(!TuiBand.lostOverlap(before, previous, region: 0...27, preferredSign: -1))
}

@Test func equalEvidencePrefersOutstandingDirection() {
    let before = (0..<20).map { $0 % 2 }
    let after = before.map { 1 - $0 }
    let ink = Array(repeating: true, count: 20)
    for expected in [-1, 1] {
        #expect(TuiBand.detect(prevHashes: before, currHashes: after, prevNonBlank: ink, currNonBlank: ink,
                              expectedShift: expected)?.shiftLines == expected)
    }
}
