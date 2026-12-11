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
    feed.resetScreen()
    terminal.feed(buffer: feed.bytes.withLock { $0[...] })
    terminal.feed(text: "new")
    let mode = terminal.inputStateSnapshot()
    #expect(!mode.applicationCursor)
    #expect(!mode.applicationKeypad)
    #expect(!mode.isAlternateBuffer)
    #expect(!mode.bracketedPasteMode)
    let normal = String(decoding: terminal.getBufferAsData(kind: .normal, encoding: .utf8), as: UTF8.self)
    #expect(normal.contains("new"))
    #expect(!normal.contains("history"))
}
