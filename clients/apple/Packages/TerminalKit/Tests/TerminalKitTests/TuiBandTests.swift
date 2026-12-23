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
