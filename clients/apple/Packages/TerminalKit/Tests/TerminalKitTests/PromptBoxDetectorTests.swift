import Foundation
import Testing
@testable import TerminalKit

struct PromptBoxDetectorTests {
    private let rule = String(repeating: "─", count: 40)

    @Test func ruledClaudeRecognizesEmptyAndGhostText() throws {
        for prompt in ["❯", "❯ ", "❯\u{a0}Try \"edit <filepath> to...\"", "❯ Ask anything..."] {
            let rows = ["response", rule, prompt, rule, "  ⏸ manual mode on · ? for shortcuts"]
            let box = try #require(PromptBoxDetector.detect(rows: rows, cursorRow: 2, cursorCol: 2))
            #expect(box.kind == .claudeRuled)
            #expect(box.boxTop == 1 && box.boxBottom == 3)
            #expect(box.inputTop == 2 && box.inputBottom == 2)
            #expect(box.inputLeft == 2 && box.inputRight == 39)
            #expect(box.promptChar == "❯")
            #expect(box.isEmpty && !box.selectionActive)
        }
    }

    @Test func ruledDraftRetainsLineBreaksAndIndentation() throws {
        let history = "─── History 5/5 " + String(repeating: "─", count: 24)
        let single = [history, "❯ Try \"hello\"", rule]
        let recalled = try #require(PromptBoxDetector.detect(rows: single, cursorRow: 1, cursorCol: 13))
        #expect(recalled.currentText == "Try \"hello\"")
        let rows = [rule, "❯\u{a0}first  ", "  second", "", "    indented", rule]
        let box = try #require(PromptBoxDetector.detect(rows: rows, cursorRow: 4, cursorCol: 12))
        #expect(box.inputTop == 1 && box.inputBottom == 4)
        #expect(box.currentText == "first\nsecond\n\n  indented")
        #expect(!box.isEmpty)
    }

    @Test func rejectsTranscriptMalformedBoxAndOversizedFooter() {
        for rows in [
            ["user@host:~/src$ ", "ls", "user@host % "],
            ["❯ previous prompt", "", "⏺ reply"],
            [rule, "❯ first", "not indented", rule],
            [rule, "❯", rule] + Array(repeating: "footer", count: 11),
            ["  → old prompt", "", "", "", "", "  unrelated output"],
            ["  → /", "", "   → /model", "     /help"],
            ["› draft", "", "a", "b", "c", "d", "e"],
            [],
        ] {
            #expect(PromptBoxDetector.detect(rows: rows, cursorRow: 0, cursorCol: 0) == nil)
        }
    }

    @Test func legacyIndentedAndSquareFrames() throws {
        let rows = ["   ╭────────────╮", "   │ ❯ hello    │", "   │   world    │", "   ╰────────────╯", "  ? for shortcuts"]
        let box = try #require(PromptBoxDetector.detect(rows: rows, cursorRow: 2, cursorCol: 12))
        #expect(box.kind == .claudeFramed)
        #expect(box.promptChar == "❯")
        #expect(box.boxTop == 0 && box.boxBottom == 3)
        #expect(box.inputLeft == 7 && box.inputRight == 15)
        #expect(box.currentText == "hello\nworld")
        let square = ["┌────────┐", "│ >      │", "└────────┘"]
        let empty = try #require(PromptBoxDetector.detect(rows: square, cursorRow: 1, cursorCol: 4))
        #expect(empty.isEmpty && empty.promptChar == ">")
    }

    @Test func codexPaddedRuledAndFooterless() throws {
        let padded = ["• reply", "", "› first", "  second", "", "  GPT-6 medium · ~/src", "  ← for agents · ? for shortcuts"]
        let box = try #require(PromptBoxDetector.detect(rows: padded, cursorRow: 3, cursorCol: 8))
        #expect(box.kind == .codex)
        #expect(box.boxTop == 1 && box.boxBottom == 4)
        #expect(box.inputTop == 2 && box.inputBottom == 3 && box.inputLeft == 2)
        #expect(box.currentText == "first\nsecond")
        let ruled = [rule, "› Ask Codex to do anything", rule]
        let ghost = try #require(PromptBoxDetector.detect(rows: ruled, cursorRow: 1, cursorCol: 2))
        #expect(ghost.kind == .codex && ghost.boxTop == 0 && ghost.boxBottom == 2 && ghost.isEmpty)
        let end = try #require(PromptBoxDetector.detect(rows: ["", "› draft", "  more"], cursorRow: 2, cursorCol: 6))
        #expect(end.currentText == "draft\nmore" && end.boxBottom == 2)
    }

    @Test func cursorShadedComposerAndStartupFooter() throws {
        let rows = ["  Cursor Agent", "", "  → fix the bug", "    second line", "", "", "  Gemini 4 Neon", "  ~/src", "", ""]
        let box = try #require(PromptBoxDetector.detect(rows: rows, cursorRow: 3, cursorCol: 15))
        #expect(box.kind == .cursor && box.promptChar == "→")
        #expect(box.boxTop == 1 && box.boxBottom == 4)
        #expect(box.inputLeft == 4 && box.currentText == "fix the bug\nsecond line")
        for hint in ["Plan, search, build anything", "Add a follow-up", "Add a follow-up      ctrl+c to stop"] {
            let startup = ["", "  → " + hint, "", "  Gemini 4 Neon", "  ~/src"]
            #expect(PromptBoxDetector.detect(rows: startup, cursorRow: 1, cursorCol: 4)?.isEmpty == true)
        }
    }

    @Test func numberedMenusAndApprovalsYieldChoiceKeys() throws {
        for hint in ["❯ 1. Yes", "› 1. Trust", "▸ 2. Retry", "  ● 3. Cancel", "Allow / Deny", "Yes / No",
                     "Continue? [Y/n]", "(y/n)", "Esc to cancel", "Enter to select", "↑/↓ to navigate",
                     "enter to submit answer", "Press enter to confirm"] {
            #expect(PromptBoxDetector.screenShowsSelection(rows: [hint], belowRow: nil))
            #expect(PromptBoxDetector.detect(rows: [hint], cursorRow: 0, cursorCol: 2) == nil)
        }
        #expect(!PromptBoxDetector.screenShowsSelection(rows: ["Steps:", "1. build", "2. test", "", "› "], belowRow: nil))
        #expect(!PromptBoxDetector.screenShowsSelection(rows: ["[Y/n]", "›"], belowRow: 0))
        #expect(!PromptBoxDetector.screenShowsSelection(rows: ["[Y/n]"] + Array(repeating: "ok", count: 14), belowRow: nil))
        #expect(PromptBoxDetector.detect(rows: [rule, "❯ ", rule, "Esc to cancel"], cursorRow: 1, cursorCol: 2) == nil)
        let box = try #require(PromptBoxDetector.detect(rows: [rule, "❯", rule, "Allow / Deny"], cursorRow: 1, cursorCol: 2))
        #expect(box.selectionActive)
    }

    @Test func markdownExtractionPreservesStructureAndCode() throws {
        let rows = ["", "  >_ OpenAI Codex (v0.158.0)", "     /tmp", "", "## Answer  ", "", "", " - one", " - two",
                    "```swift", "    let a = 2  ", "────", "```", "────", "", "› draft", "", "  model · cwd"]
        let box = try #require(PromptBoxDetector.detect(rows: rows, cursorRow: 15, cursorCol: 7))
        let output = PromptBoxDetector.extractRecentOutput(rows: rows, aboveBox: box)
        #expect(output == "## Answer\n\n - one\n - two\n```swift\n    let a = 2\n────\n```")
        #expect(PromptBoxDetector.extractRecentOutput(rows: ["", "# Heading", "  ? for shortcuts"], aboveBox: nil) == "# Heading")
        #expect(PromptBoxDetector.extractRecentOutput(rows: [], aboveBox: nil).isEmpty)
    }
}

extension PromptBoxDetectorTests {
    // Use the same sanitized captures as the web tests.
    private func capture(_ name: String, columns: Int = 82) throws -> [String] {
        let directory = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        let path = directory.appending(path: "../../../../../../web/src/promptBoxFixtures/\(name)-\(columns).txt")
        var rows = try String(contentsOf: path, encoding: .utf8).components(separatedBy: "\n")
        if rows.last == "" { rows.removeLast() }
        return rows
    }

    private struct Run: Decodable {
        let text: String
        let dim, inverse: Bool?
    }

    // Use the same cells as TerminalGridView, including the inverse PTY
    // glyph and the RGB version with the inverse bit cleared by Herdr.
    private func checkInput(_ rows: [String], name: String, columns: Int, index: Int, left: Int) throws {
        let directory = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        let path = directory.appending(path: "../../../../../../web/src/promptBoxFixtures/input-styles.json")
        let styles = try JSONDecoder().decode([String: [Run]].self, from: Data(contentsOf: path))
        let agent = String(name.prefix { $0 != "-" })
        for key in agent == "cursor" ? [agent, "cursorInverse"] : [agent] {
            let runs = try #require(styles[key])
            try #require(runs.map(\.text).joined() == rows[index])
            for styled in [true, false] {
                let cells = runs.flatMap { run in
                    run.text.map { (text: String($0), dim: styled && run.dim == true, inverse: styled && run.inverse == true) }
                }
                let box = try #require(PromptBoxDetector.detect(rows: rows, cursorRow: index, cursorCol: left,
                                                               columns: columns, undimmed: { range in
                    range.map { $0 == index ? PromptBoxDetector.undimmedLine(cells) : rows[$0] }
                }))
                #expect(box.inputTop == index && box.inputBottom == index && box.inputLeft == left)
                #expect(box.isEmpty == styled)
            }
        }
    }

    @Test func compactCaptures() throws {
        for (name, columns, index) in [("claude-landscape", 90, 5), ("codex-compact", 48, 16), ("cursor-compact", 48, 9)] {
            let rows = try capture(name, columns: columns)
            try checkInput(rows, name: name, columns: columns, index: index, left: name.hasPrefix("cursor") ? 4 : 2)
            if name == "claude-landscape" {
                #expect(PromptBoxDetector.detect(rows: Array(rows.dropLast()), cursorRow: index - 1,
                                                cursorCol: 0, columns: columns) == nil)
            }
        }
    }

    @Test func mobileCaptures() throws {
        for (name, index, left) in [("claude-retry", 2, 2), ("codex-inline", 9, 2), ("cursor-auto", 9, 4), ("cursor-error", 2, 4)] {
            let rows = try capture(name)
            try checkInput(rows, name: name, columns: 82, index: index, left: left)
        }
        for name in ["claude-approval", "codex-approval", "cursor-approval"] {
            let rows = try capture(name)
            #expect(PromptBoxDetector.screenShowsSelection(rows: rows, belowRow: nil))
            #expect(PromptBoxDetector.detect(rows: rows, cursorRow: 0, cursorCol: 0, columns: 82) == nil)
        }
        for name in ["codex-permissions-loading", "codex-presets", "cursor-commands"] {
            let rows = try capture(name)
            #expect(PromptBoxDetector.detect(rows: rows, cursorRow: 0, cursorCol: 0, columns: 82) == nil)
        }
    }
}
