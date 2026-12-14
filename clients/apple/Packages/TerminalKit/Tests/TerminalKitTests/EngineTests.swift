import Foundation
import SwiftTerm
import Synchronization
import Testing
@testable import TerminalKit

private final class Host: TerminalDelegate {
    func send(source: Terminal, data: ArraySlice<UInt8>) {}
}

private final class RecordedFeed: TerminalEngine {
    let bytes = Mutex<[UInt8]>([])
    func feed(byteArray: ArraySlice<UInt8>) { bytes.withLock { $0.append(contentsOf: byteArray) } }
}

@Test func resetDuringAnIncompleteControlStringClearsBothBuffersAndModes() {
    let host = Host()
    let terminal = Terminal(delegate: host, options: TerminalOptions(cols: 12, rows: 3, scrollback: 100))
    terminal.feed(text: String(repeating: "history\r\n", count: 20))
    terminal.feed(text: "\u{1b}[?1049h\u{1b}[?1h\u{1b}=\u{1b}[?2004halt\u{1b}]2;unfinished")
    let feed = RecordedFeed()
    feed.resetScreen(repainting: Data("new".utf8))
    terminal.feed(buffer: feed.bytes.withLock { $0[...] })
    let mode = terminal.inputStateSnapshot()
    #expect(!mode.applicationCursor)
    #expect(!mode.applicationKeypad)
    #expect(!mode.isAlternateBuffer)
    #expect(!mode.bracketedPasteMode)
    let normal = String(decoding: terminal.getBufferAsData(kind: .normal, encoding: .utf8), as: UTF8.self)
    #expect(normal.contains("new"))
    #expect(!normal.contains("history"))
}

@Test func graphemesKeepTheirColumnsAcrossFragmentedReads() {
    let host = Host()
    let terminal = Terminal(delegate: host, options: TerminalOptions(cols: 40, rows: 4))
    let samples: [(String, Int)] = [
        ("\u{4e2d}", 2), ("\u{30ab}", 2), ("\u{d55c}", 2), ("\u{1f680}", 2),
        ("\u{2764}\u{fe0f}", 2), ("\u{1f469}\u{1f3fd}\u{200d}\u{1f4bb}", 2),
        ("e\u{301}", 1), ("\u{e900}", 1), ("\u{e901}", 1), ("\u{f120}", 1),
        ("\u{f0001}", 1), ("\u{e0b0}", 1), ("\u{28ff}", 1),
    ]
    var column = 0
    for (text, width) in samples {
        for byte in text.utf8 { terminal.feed(buffer: [byte][...]) }
        #expect(terminal.getText(col: column, row: 0) == text)
        #expect(terminal.getCharData(col: column, row: 0)?.width == Int8(width))
        if width == 2 { #expect(terminal.getCharData(col: column + 1, row: 0)?.width == 0) }
        column += width
    }
    terminal.feed(text: "|")
    #expect(terminal.getText(col: column, row: 0) == "|")
}

@Test func serverRepaintsAnchorAfterWideCellsWithoutAddingPadding() {
    // frame-to-ansi.ts skips Herdr's continuation cell and emits CHA before
    // the next glyph. TerminalStream passes these row bytes through verbatim.
    let host = Host()
    let terminal = Terminal(delegate: host, options: TerminalOptions(cols: 12, rows: 3))
    let csi = "\u{1b}["
    terminal.feed(text: "\(csi)?7l\(csi)2;1H\(csi)0m\(csi)2K\u{4e2d}\(csi)3G\u{1f680}\(csi)5G\u{e901} |")
    #expect(terminal.getText(col: 2, row: 1) == "\u{1f680}")
    #expect(terminal.getText(col: 4, row: 1) == "\u{e901}")
    #expect(terminal.getText(col: 6, row: 1) == "|")
}

@Test func historyMovementReusesRowsWithoutAddingLocalScrollback() {
    let host = Host()
    let terminal = Terminal(delegate: host, options: TerminalOptions(cols: 12, rows: 3, scrollback: 0))
    terminal.changeScrollback(nil)
    let csi = "\u{1b}["
    terminal.feed(text: "\(csi)?7la\(csi)2;1Hb\(csi)3;1Hc\(csi)1S\(csi)3;1Hd")
    #expect(terminal.getText(col: 0, row: 0) == "b")
    #expect(terminal.getText(col: 0, row: 2) == "d")
    terminal.feed(text: "\(csi)1T\(csi)1;1Ha")
    #expect(terminal.getText(col: 0, row: 0) == "a")
    #expect(terminal.getText(col: 0, row: 2) == "c")
}

@Test func paneWriterRequiresIndependentRepaintAfterEveryHandoff() {
    let sink = RecordedFeed()
    let a = PaneWriter(), b = PaneWriter()
    a.bind(sink)
    a.feed(byteArray: [1])
    #expect(!a.hasRepaint)
    a.repaint(Data([2]))
    #expect(a.hasRepaint)
    a.feed(byteArray: [3])
    a.bind(nil)
    #expect(!a.hasRepaint)
    b.bind(sink)
    a.repaint(Data([4]))
    a.feed(byteArray: [5])
    b.feed(byteArray: [6])
    b.repaint(Data([7]))
    b.bind(nil)
    a.bind(sink)
    #expect(!a.hasRepaint)
    a.feed(byteArray: [8])
    a.repaint(Data([9]))
    let expected = RecordedFeed()
    expected.resetScreen(repainting: Data([2, 3]))
    expected.resetScreen(repainting: Data([7]))
    expected.resetScreen(repainting: Data([9]))
    #expect(sink.bytes.withLock { $0 } == expected.bytes.withLock { $0 })
}
