import Testing
@testable import SessionKit

@Test func controlLetters() {
    #expect(KeyEncoder.xterm(TerminalKey(key: "c", modifiers: .control)) == "\u{03}")
    #expect(KeyEncoder.xterm(TerminalKey(key: "ArrowUp", modifiers: .control)) == "\u{1b}[1;5A")
    #expect(KeyEncoder.xterm(TerminalKey(key: "b", modifiers: .option)) == "\u{1b}b")
}
