import Foundation
import SessionKit
import SwiftTerm
import Testing
@testable import TerminalKit

private final class EchoSink: TerminalDelegate {
    func send(source: Terminal, data: ArraySlice<UInt8>) {}
}

@MainActor @Test func unifiedGrokComposerUsesFrameCellBounds() async throws {
    await TerminalCore.warmUp()
    let top = "  ╭" + String(repeating: "─", count: 36) + "╮"
    let bottom = "  ╰" + String(repeating: "─", count: 12) + " 模型 · always-approve ─╯"
    let rows = [top, "  │ ❯ Build anything" + String(repeating: " ", count: 19) + "│",
                bottom, "  Shift+Tab:mode   [unified]"]
    let box = try #require(PromptBoxDetector.detect(rows: rows, cursorRow: 1, cursorCol: 6))
    #expect(box.kind == .claudeFramed && box.promptChar == "❯")
    #expect(box.inputLeft == 6 && box.inputRight == 38)
    #expect(box.isEmpty && !box.selectionActive && box.suggestion.isEmpty)
    let multiline = [top, "  │ ❯ first" + String(repeating: " ", count: 28) + "│",
                     "  │   第二行" + String(repeating: " ", count: 27) + "│", bottom]
    #expect(PromptBoxDetector.detect(rows: multiline, cursorRow: 2, cursorCol: 12)?.currentText == "first\n第二行")
    #expect(PromptBoxDetector.screenShowsSelection(rows: ["Do you trust the contents of this directory?"], belowRow: nil))
}

@MainActor @Test func unifiedGrokEchoYieldsToTranscriptSelection() async throws {
    await TerminalCore.warmUp()
    let echo = try #require(TerminalEcho())
    let terminal = Terminal(delegate: EchoSink(), options: TerminalOptions(cols: 40, rows: 8))
    terminal.feed(text: "\u{1b}[?1049h\u{1b}[?1002h\u{1b}[4;1H╭──────────────────╮"
        + "\r\n│ ❯ Build anything │\r\n╰──── Grok · Ask ──╯\r\nShift+Tab:mode   [unified]\u{1b}[5;5H")
    let preview = try #require(echo.update(.insert("hi"), state: terminal.contentSnapshot(region: .viewport),
                                           visible: true, now: 0, rtt: 90))
    #expect(preview.cursorCol == 6 && preview.rows.last?.text == "hi")
    terminal.feed(text: "\u{1b}[7;1HSpace:prompt     [unified]\u{1b}[5;5H")
    #expect(echo.update(.insert(" "), state: terminal.contentSnapshot(region: .viewport),
                        visible: true, now: 10, rtt: 90) == nil)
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
    #expect(overlay == .init(cursorRow: 21, cursorCol: 12, blockCursor: true, rows: [
        .init(row: 21, source: 21, col: 8, text: "中文", width: 4, eraseCols: 1)
    ], ground: .init(row: 20, col: 1)))
    #expect(echo.deadline == 1600)
    #expect(echo.update(nil, state: state, visible: false, now: 80, rtt: 90) == overlay)
    let partial = echo.update(nil, state: claude("中"), visible: false, now: 100, rtt: 90)
    #expect(partial?.rows.last?.col == 10 && partial?.rows.last?.text == "文")
    #expect(echo.update(nil, state: claude("中文"), visible: false, now: 130, rtt: 90) == nil)
    #expect(echo.deadline == nil)
    let deletion = echo.update(.backspace, state: state, visible: false, now: 150, rtt: 90)
    #expect(deletion?.rows.last?.eraseCols == 3 && deletion?.cursorCol == 6)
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
    #expect(echo.update(nil, state: state, visible: false, now: 510, rtt: 90)?.rows.last?.text == "ab")
    #expect(echo.deadline == 10_500)
    // The cursor disappears for one redraw. More typing still belongs to this line.
    let half = claude("a", block: false)
    #expect(echo.update(.backspace, state: half, visible: false, now: 600, rtt: 90, seq: 4)?.rows.last?.text == "a")
    #expect(echo.update(nil, state: nil, visible: false, now: 900, rtt: 90)?.rows.last?.text == "a")
    echo.ack(3, now: 950)
    let deletion = echo.update(nil, state: claude("ab"), visible: false, now: 950, rtt: 90)
    #expect(deletion?.rows.last?.eraseCols == 2 && echo.deadline == 10_600)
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
    #expect(echo.update(nil, state: state, visible: false, now: 380, rtt: 90)?.rows.last?.text == "x")
    #expect(echo.update(nil, state: claude("Esc to cancel"), visible: false, now: 390, rtt: 90) == nil)
    #expect(echo.deadline == nil)
}

@MainActor @Test func bridgeKeepsWheelUnitsAndExitIDs() async throws {
    await TerminalCore.warmUp()
    let f = try #require(ScrollFollower(height: 28, rowHeight: 20, scale: 3, now: 0, roundTripMs: 80, rowsPerWheel: 1))
    f.drag(2, now: 0.01)
    f.release(velocity: 0, now: 0.01)
    #expect(f.frame(now: 0.02) == 2)
    // Strict zero-blank coverage: no remembered rows above -> offset stays 0 until redraw arrives.
    #expect(f.inFlight && f.offset == 0)
    f.redraw(2, exited: [42, 43], height: 28, now: 0.10)
    #expect(f.frame(now: 0.50) == 0)
    #expect(f.rows().below == [42, 43] && f.rows().above.isEmpty)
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

@Test func promptLineBreakKeys() throws {
    var accessory = AccessoryModifiers()
    accessory.tap(.shift, at: 0)
    let enter = TerminalKey(key: "Enter")
    let shift = try #require(KeyboardLayout.key(usage: 40, characters: "\r", base: "\r",
                                                modifiers: .shift, optionIsMeta: true))
    let option = try #require(KeyboardLayout.key(usage: 40, characters: "", base: "\r",
                                                 modifiers: .option, optionIsMeta: false))
    let controlJ = try #require(KeyboardLayout.key(usage: 13, characters: "\n", base: "j",
                                                   modifiers: .control, optionIsMeta: true))
    for key in [accessory.apply(to: enter), shift, option, controlJ] {
        let edit = TerminalEcho.Edit(key)
        #expect(edit == .insert("\n"))
        #expect(edit?.matches(Array(KeyEncoder.xterm(key).utf8)[...]) == true)
    }
    #expect(TerminalEcho.Edit(accessory.apply(to: enter)) == nil)
    #expect(TerminalEcho.Edit(.init(key: "Enter", modifiers: .control)) == nil)
}

@MainActor @Test func hardwareEchoCommands() async throws {
    await TerminalCore.warmUp()
    let terminal = Terminal(delegate: EchoSink(), options: TerminalOptions(cols: 40, rows: 8))
    terminal.feed(text: "$ abc def\u{1b}[2D")
    let state = terminal.contentSnapshot(region: .viewport)
    #expect(state.cursorColumn == 7)
    let esc = "\u{1b}"
    let cases: [(Int, String, TerminalKey.Modifiers, String, Int)] = [
        (80, "", [], esc + "[D", 6), (79, "", [], esc + "[C", 8),
        (74, "", [], esc + "[H", 2), (77, "", [], esc + "[F", 9),
        (76, "", [], esc + "[3~", 7), (42, "", .option, esc + "\u{7f}", 6),
        (4, "a", .control, "\u{1}", 2), (8, "e", .control, "\u{5}", 9),
        (26, "w", .control, "\u{17}", 6), (24, "u", .control, "\u{15}", 2),
        (14, "k", .control, "\u{b}", 7),
    ]
    for (usage, base, mods, bytes, target) in cases {
        let key = try #require(KeyboardLayout.key(usage: usage, characters: bytes, base: base,
                                                  modifiers: mods, optionIsMeta: true))
        let edit = try #require(TerminalEcho.Edit(key))
        #expect(edit == .command(key))
        #expect(KeyEncoder.xterm(key) == bytes)
        for application in [false, true] {
            let sent = KeyEncoder.xterm(key, applicationCursor: application, applicationKeypad: true)
            #expect(edit.matches(Array(sent.utf8)[...]))
            #expect(!edit.matches(Array((sent + "x").utf8)[...]))
        }
        let echo = try #require(TerminalEcho())
        let overlay = echo.update(edit, state: state, visible: true, now: 0, rtt: 90)
        #expect(overlay?.cursorCol == target, "usage \(usage)")
    }
}

@MainActor @Test func liftedPromptKeepsStyledCellsWithoutOldBlock() async throws {
    await TerminalCore.warmUp()
    let echo = try #require(TerminalEcho())
    let state = claude("\u{1b}[1;3;4;31;48;2;10;20;30mabc\u{1b}[0m")
    let split = try #require(echo.update(.insert("\n"), state: state, visible: false, now: 0, rtt: 80))
    #expect(split.cursorRow == 21 && split.cursorCol == 2 && split.blockCursor)
    #expect(split.rows.map(\.source) == [19, 20, 21, nil])
    let runs = split.runs(on: state)
    #expect(runs.contains { $0.row == 18 && $0.text == String(repeating: "─", count: 80) })
    #expect(runs.contains { $0.row == 19 && $0.col == 4 && $0.text == "好" && $0.width == 2 })
    let styled = try #require(runs.first { $0.text == "abc" })
    #expect(styled.row == 20 && styled.col == 8 && styled.width == 3)
    #expect(styled.attribute == state.rows[21].cells[8].attribute)
    #expect(styled.attribute.style.contains([.bold, .italic, .underline]))
    #expect(!runs.contains { $0.attribute.style.contains(.inverse) })
    #expect(runs.contains { $0.row == 21 && $0.col == 0 && $0.width == 80 && $0.text.isEmpty })
    let blank = claude("", block: false)
    #expect(echo.update(nil, state: blank, visible: false, now: 0.5, rtt: 80) == split)
    let previous = try #require(echo.sourceScreen)
    #expect(echo.partial && split.runs(on: previous, restoring: true) == runs)
    let word = String(repeating: "x", count: 77)
    let wrap = try #require(echo.update(.insert(word), state: state, visible: false, now: 1, rtt: 80))
    #expect(wrap.cursorRow == 21 && wrap.cursorCol == 3)
    #expect(wrap.rows.suffix(2).map(\.width) == [76, 1])
    #expect(wrap.runs(on: state).last?.text == "x")
}

/// Cursor draws in the main screen, hides the cursor and parks it below.
@MainActor @Test func cursorPromptGrowsDownWithItsBackground() async throws {
    await TerminalCore.warmUp()
    let echo = try #require(TerminalEcho())
    let terminal = Terminal(delegate: EchoSink(), options: TerminalOptions(cols: 40, rows: 16, scrollback: 0))
    let edge = String(repeating: "\u{2584}", count: 38), foot = String(repeating: "\u{2580}", count: 38)
    let shade = "\u{1b}[48;2;30;30;30m", ink = "\u{1b}[38;2;30;30;30m"
    terminal.feed(text: "\u{1b}[?25l out\r\n\r\n " + ink + edge + "\u{1b}[0m\r\n " + shade + " \u{2192} hi\u{1b}[7m \u{1b}[27m"
        + String(repeating: " ", count: 31) + "\u{1b}[0m\r\n " + ink + foot + "\u{1b}[0m\r\n  Auto\r\n  /tmp/work\r\n")
    let state = terminal.contentSnapshot(region: .viewport)
    let split = try #require(echo.update(.insert("\n"), state: state, visible: false, now: 0, rtt: 80))
    #expect(split.cursorRow == 4 && split.cursorCol == 4 && split.blockCursor)
    let runs = split.runs(on: state)
    #expect(runs.contains { $0.row == 5 && $0.text == foot })
    #expect(runs.contains { $0.row == 7 && $0.text.hasPrefix("  /tmp/work") })
    let ground = state.rows[3].cells[3].attribute.bg
    #expect(runs.contains { $0.row == 4 && $0.col == 1 && $0.text.isEmpty && $0.attribute.bg == ground })
    #expect(!runs.contains { $0.attribute.style.contains(.inverse) })
}
