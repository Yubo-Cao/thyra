import Foundation
import Testing
@testable import TerminalKit

struct PredictiveEchoEngineTests {
    @Test func appendBackspaceAndClampWithoutWrapping() {
        var echo = PredictiveEchoEngine()
        #expect(echo.overlay == nil)
        echo.predictInsert("ab", cursorRow: 1, cursorCol: 2, maxCols: 5)
        echo.predictInsert("cdef", cursorRow: 1, cursorCol: 2, maxCols: 5)
        #expect(echo.overlay == .init(row: 1, startCol: 2, text: "abc", predictedCursorCol: 5))
        echo.predictBackspace(cursorRow: 1, cursorCol: 2)
        #expect(echo.overlay?.text == "ab")
        echo.predictBackspace(cursorRow: 1, cursorCol: 2)
        echo.predictBackspace(cursorRow: 1, cursorCol: 2)
        echo.predictBackspace(cursorRow: 1, cursorCol: 2)
        #expect(echo.overlay == nil)
        echo.predictInsert("x", cursorRow: 1, cursorCol: 5, maxCols: 5)
        #expect(echo.overlay == nil)
    }

    @Test func partialAndFullEchoesConsumeOnlyAcknowledgedCells() {
        var echo = PredictiveEchoEngine()
        echo.predictInsert("git ", cursorRow: 0, cursorCol: 2, maxCols: 80)
        echo.reconcile(rows: ["$ "], cursorRow: 0, cursorCol: 2, cursorVisible: true)
        #expect(echo.overlay?.text == "git ")
        echo.reconcile(rows: ["$ gi"], cursorRow: 0, cursorCol: 4, cursorVisible: true)
        #expect(echo.overlay == .init(row: 0, startCol: 4, text: "t ", predictedCursorCol: 6))
        echo.predictInsert("s", cursorRow: 0, cursorCol: 4, maxCols: 80)
        echo.reconcile(rows: ["$ git"], cursorRow: 0, cursorCol: 6, cursorVisible: true)
        #expect(echo.overlay?.text == "s")
        echo.reconcile(rows: ["$ git s"], cursorRow: 0, cursorCol: 7, cursorVisible: true)
        #expect(echo.overlay == nil)
    }

    @Test func wideCellsAndCombinedGraphemesUseTerminalColumns() {
        var echo = PredictiveEchoEngine()
        echo.predictInsert("中e\u{301}🚀", cursorRow: 0, cursorCol: 3, maxCols: 7)
        #expect(echo.overlay == .init(row: 0, startCol: 3, text: "中é", predictedCursorCol: 6))
        echo.reconcile(rows: ["文 中"], cursorRow: 0, cursorCol: 5, cursorVisible: true)
        #expect(echo.overlay == .init(row: 0, startCol: 5, text: "é", predictedCursorCol: 6))
        echo.predictBackspace(cursorRow: 0, cursorCol: 5)
        #expect(echo.overlay == nil)
    }

    @Test func redrawsOfAnUnchangedPlaceholderAreNotAcknowledgments() {
        var echo = PredictiveEchoEngine()
        let hint = "› Ask Codex to do anything"
        echo.predictInsert("Ask me", cursorRow: 0, cursorCol: 2, maxCols: 80, rowText: hint)
        echo.reconcile(rows: [hint], cursorRow: 0, cursorCol: 2, cursorVisible: true)
        #expect(echo.overlay?.text == "Ask me")
        echo.reconcile(rows: ["› Ask"], cursorRow: 0, cursorCol: 5, cursorVisible: true)
        #expect(echo.overlay?.text == " me")
        echo.reconcile(rows: ["› bad"], cursorRow: 0, cursorCol: 5, cursorVisible: true)
        #expect(echo.overlay == nil)
    }

    @Test func rollsBackDivergentEchoCursorMovementAndInvisibleCursor() {
        for (rows, row, col, visible) in [
            (["$ ax"], 0, 4, true), (["$ x"], 0, 2, true), (["$ abcdef"], 0, 8, true),
            (["$"], 0, 1, true), (["$ ", ""], 1, 2, true), (["$ "], 0, 2, false), ([], 0, 2, true),
        ] {
            var echo = PredictiveEchoEngine()
            echo.predictInsert("abc", cursorRow: 0, cursorCol: 2, maxCols: 80)
            echo.reconcile(rows: rows, cursorRow: row, cursorCol: col, cursorVisible: visible)
            #expect(echo.overlay == nil)
        }
    }

    @Test func expiresFromTheOldestUnconfirmedKeystroke() {
        let start = ContinuousClock.now
        var echo = PredictiveEchoEngine()
        echo.predictInsert("a", cursorRow: 0, cursorCol: 0, maxCols: 80, now: start)
        echo.predictInsert("b", cursorRow: 0, cursorCol: 0, maxCols: 80, now: start + .seconds(1))
        echo.reconcile(rows: ["a"], cursorRow: 0, cursorCol: 1, cursorVisible: true, now: start + .seconds(2))
        echo.reconcile(rows: ["a"], cursorRow: 0, cursorCol: 1, cursorVisible: true, now: start + .seconds(3))
        #expect(echo.overlay?.text == "b")
        echo.reconcile(rows: ["a"], cursorRow: 0, cursorCol: 1, cursorVisible: true, now: start + .milliseconds(3500))
        #expect(echo.overlay == nil)
    }

    @Test func controlSequencesAndExplicitCancellationNeverLeaveAnOverlay() {
        var echo = PredictiveEchoEngine()
        for control in ["\n", "\r", "\t", "\u{03}", "\u{1b}[A", "\u{7f}", "a\nb"] {
            echo.predictInsert("abc", cursorRow: 0, cursorCol: 0, maxCols: 80)
            echo.predictInsert(control, cursorRow: 0, cursorCol: 0, maxCols: 80)
            #expect(echo.overlay == nil)
        }
        echo.predictInsert("x", cursorRow: 0, cursorCol: 0, maxCols: 80)
        echo.cancelAll()
        #expect(echo.overlay == nil)
    }

    @Test func latencyModesAndSafetyGates() throws {
        func allowed(_ mode: PredictiveEchoMode, _ rtt: Int?, visible: Bool = true, mouse: Bool = false,
                     alt: Bool = false, line: String = "$ ", box: DetectedPromptBox? = nil) -> Bool {
            PredictiveEchoEngine.shouldPredict(mode: mode, rttMs: rtt, cursorVisible: visible, mouseReporting: mouse,
                                               alternateScreen: alt, rowText: line, promptBox: box)
        }
        #expect(!allowed(.off, 1000))
        #expect(!allowed(.automatic, nil))
        #expect(!allowed(.automatic, 79))
        #expect(allowed(.automatic, 80))
        #expect(allowed(.always, nil))
        #expect(!allowed(.always, 500, visible: false))
        #expect(!allowed(.always, 500, mouse: true))
        #expect(!allowed(.always, 500, alt: true))
        let box = try #require(PromptBoxDetector.detect(rows: ["›"], cursorRow: 0, cursorCol: 2))
        #expect(allowed(.automatic, 500, alt: true, line: "›", box: box))
        #expect(!allowed(.always, 500, mouse: true, alt: true, line: "›", box: box))
        for line in ["Password:", "ENTER PASSWORD", "Enter passphrase:", "Enter passphrase for key 'id':",
                     "[sudo]", "PIN:", "Otp:", "Verification code"] {
            #expect(!allowed(.always, 500, line: line))
            #expect(!allowed(.always, 500, alt: true, line: line, box: box))
        }
    }
}
