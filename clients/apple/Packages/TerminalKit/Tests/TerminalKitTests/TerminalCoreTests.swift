import Foundation
import SwiftTerm
import Testing
@testable import TerminalKit

private final class EchoSink: TerminalDelegate {
    func send(source: Terminal, data: ArraySlice<UInt8>) {}
}

// termglide/tests/claude-fullscreen.json, Claude Code 2.1.356. Replay its
// two input rows through SwiftTerm so the actual continuation slots cross JS.
private func claude(_ suffix: String, block: Bool = true) -> TerminalContentSnapshot {
    let terminal = Terminal(delegate: EchoSink(), options: TerminalOptions(cols: 80, rows: 24, scrollback: 0))
    let rule = String(repeating: "─", count: 80)
    terminal.feed(text: "\u{1b}[?1049h\u{1b}[?1000h\u{1b}[?25l\u{1b}[20;1H" + rule
        + "\r\n❯\u{a0}你好\r\n  第二行" + suffix
        + (block ? "\u{1b}[7m \u{1b}[0m\u{1b}[D" : "") + "\u{1b}7"
        + "\r\n" + rule + "\r\n  ⏵⏵ auto mode on\u{1b}8")
    return terminal.contentSnapshot(region: .viewport)
}

@MainActor @Test func recordedClaudeEcho() async throws {
    await TerminalCore.warmUp()
    let echo = try #require(TerminalEcho())
    let state = claude("")
    #expect(state.cursorRow == 21)
    #expect(state.cursorColumn == 8)
    #expect(state.inputState.isAlternateBuffer && state.inputState.mouseMode != .off)
    let box = try #require(PromptBoxDetector.detect(rows: state.rows.map(\.text), cursorRow: 21, cursorCol: 8))
    #expect(box.currentText == "你好\n第二行")
    #expect(box.inputLeft == 2 && box.inputRight == 79)
    let overlay = echo.update(.insert("中文"), state: state, visible: false, now: 0, rtt: 90)
    #expect(overlay == .init(row: 21, col: 8, text: "中文", width: 4, eraseCols: 0, cursorCol: 12, blockCursor: true))
    #expect(echo.deadline == 1600)
    #expect(echo.update(nil, state: state, visible: false, now: 80, rtt: 90) == overlay)
    let partial = echo.update(nil, state: claude("中"), visible: false, now: 100, rtt: 90)
    #expect(partial?.col == 10 && partial?.text == "文")
    #expect(echo.update(nil, state: claude("中文"), visible: false, now: 130, rtt: 90) == nil)
    #expect(echo.deadline == nil)
    let deletion = echo.update(.backspace, state: state, visible: false, now: 150, rtt: 90)
    #expect(deletion?.eraseCols == 2 && deletion?.cursorCol == 6)
}

@MainActor @Test func echoWaitsForUnpredictedInputEvenWhenIdle() async throws {
    await TerminalCore.warmUp()
    let echo = try #require(TerminalEcho())
    let state = claude("")
    echo.ack(1, now: 100)
    echo.reset(now: 110, seq: 2) // Enter while no preview is visible.
    #expect(echo.update(.insert("ab"), state: state, visible: false, now: 500, rtt: 90, seq: 3) == nil)
    #expect(echo.deadline == 10_500)
    echo.ack(2, now: 510)
    #expect(echo.update(nil, state: state, visible: false, now: 510, rtt: 90)?.text == "ab")
    #expect(echo.deadline == 10_500)
    // The cursor disappears for one redraw. More typing still belongs to this line.
    let half = claude("a", block: false)
    #expect(echo.update(.backspace, state: half, visible: false, now: 600, rtt: 90, seq: 4)?.text == "a")
    #expect(echo.update(nil, state: nil, visible: false, now: 900, rtt: 90)?.text == "a")
    echo.ack(3, now: 950)
    let deletion = echo.update(nil, state: claude("ab"), visible: false, now: 950, rtt: 90)
    #expect(deletion?.eraseCols == 1 && echo.deadline == 10_600)
    #expect(echo.update(nil, state: claude("a"), visible: false, now: 990, rtt: 90) == nil)
    #expect(echo.deadline == nil)
}

@MainActor @Test func echoUsesTimingWithoutSequencesAndStopsAtMenus() async throws {
    await TerminalCore.warmUp()
    let echo = try #require(TerminalEcho())
    let state = claude("")
    echo.reset(now: 100)
    #expect(echo.update(.insert("x"), state: state, visible: false, now: 360, rtt: 90) == nil)
    #expect(echo.deadline != nil)
    #expect(echo.update(nil, state: state, visible: false, now: 380, rtt: 90)?.text == "x")
    #expect(echo.update(nil, state: claude("Esc to cancel"), visible: false, now: 390, rtt: 90) == nil)
    #expect(echo.deadline == nil)
}

@MainActor @Test func bridgeKeepsWheelUnitsAndExitIDs() async throws {
    await TerminalCore.warmUp()
    let f = try #require(ScrollFollower(height: 28, rowHeight: 20, scale: 3, now: 0, roundTripMs: 80, rowsPerWheel: 1))
    f.drag(2, now: 0.01)
    f.release(velocity: 0, now: 0.01)
    #expect(f.frame(now: 0.02) == 2)
    #expect(f.inFlight && f.offset == 1)
    f.redraw(2, exited: [42, 43], height: 28, now: 0.10)
    #expect(f.frame(now: 0.50) == 0)
    #expect(f.below == [42, 43] && f.above.isEmpty)
    #expect(!f.active && f.offset == 0)
    #expect(PredictiveEchoMode.automatic.enabled(rttMs: 61, previous: false))
    #expect(PredictiveEchoMode.automatic.enabled(rttMs: 40, previous: true))
    #expect(!PredictiveEchoMode.automatic.enabled(rttMs: 39, previous: true))
}

@MainActor @Test func exceptionDisablesContext() throws {
    let core = try #require(CoreFunctions(source: """
        var termglide = {bridge: {
          follower() { return {frame() { throw new Error() }} },
          echoEnabled() { return 1 }
        }}
        """))
    let handle = try #require(core.make("follower", [], methods: ["frame"]))
    #expect(handle.call("frame") == nil)
    #expect(core.failed)
    #expect(core.call("echoEnabled") == nil)
}
