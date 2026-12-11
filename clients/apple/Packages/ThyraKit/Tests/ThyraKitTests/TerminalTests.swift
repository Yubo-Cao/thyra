import Foundation
import Testing
@testable import ThyraKit

private let escape = "\u{1b}"

struct TerminalTests {
    @Test func parsesAllSGRAttributesAndUnderlineStyles() {
        let cells = ThyraTerminal.parseRow(
            "\(escape)[1;2;3;4;5;7;8;9;39;49mX\(escape)[0mY" +
            (1...5).map { "\(escape)[0m\(escape)[4:\($0);39;49mu" }.joined(),
            columns: 20
        )
        #expect(cells.map(\.character) == Array("XYuuuuu"))
        #expect(cells.first?.attributes == [.bold, .dim, .italic, .blink, .reverse, .hidden, .strike])
        #expect(cells.first?.underline == .single)
        #expect(cells.dropFirst().first?.attributes == [])
        #expect(cells.dropFirst().first?.underline == nil)
        #expect(cells.dropFirst(2).map(\.underline) == [.single, .double, .curly, .dotted, .dashed])
    }

    @Test func parsesAllColorEncodingsIncludingStyledSpaces() {
        // Thyra server/src/bridge/frame-to-ansi.test.ts:34–38, :74–82.
        let cells = ThyraTerminal.parseRow(
            "\(escape)[0m\(escape)[31;42m \(escape)[91;102mb\(escape)[38;5;123;48;5;255mc" +
            "\(escape)[38;2;18;52;86;48;2;171;205;239md\(escape)[39;49me",
            columns: 20
        )
        #expect(cells.map(\.character) == Array(" bcde"))
        #expect(cells.map(\.foreground) == [.indexed(1), .indexed(9), .indexed(123), .rgb(18, 52, 86), .standard])
        #expect(cells.map(\.background) == [.indexed(2), .indexed(10), .indexed(255), .rgb(171, 205, 239), .standard])
    }

    @Test func parsesHyperlinksAndErasesRows() {
        // Thyra server/src/bridge/frame-to-ansi.test.ts:85–94; shared/terminalFrame.ts:42–44.
        let cells = ThyraTerminal.parseRow(
            "old\(escape)[1G\(escape)[0m\(escape)[2K\(escape)]8;;https://example.com\(escape)\\L\(escape)]8;;\(escape)\\x",
            columns: 10
        )
        #expect(cells.map(\.character) == ["L", "x"])
        #expect(cells.map(\.hyperlink) == ["https://example.com", nil])
    }

    @Test(arguments: ["你", "中", "🙂", "👩‍💻", "🇨🇳", "ｶﾞ", "❤️", "1️⃣", "각", "𠀀"])
    func wideGraphemesMatchBridge(_ symbol: String) {
        // Thyra server/src/bridge/frame-to-ansi.test.ts:51–67.
        let anchored = ThyraTerminal.parseRow("\(symbol)\(escape)[3G x", columns: 4)
        #expect(anchored.map(\.character) == [Character(symbol), " ", "x"])
        #expect(anchored.map(\.column) == [0, 2, 3])
        #expect(anchored.map(\.width) == [2, 1, 1])
        // No anchor when this is the last emitted cell.
        let atEdge = ThyraTerminal.parseRow("x\(symbol)", columns: 3)
        #expect(atEdge.map(\.width) == [1, 2])
        #expect(ThyraTerminal.parseRow("x\(symbol)", columns: 2).map(\.character) == ["x"])
    }

    @Test func keepsNarrowAndCombiningClustersAndHonorsAbsoluteColumn() {
        // Thyra server/src/bridge/frame-to-ansi.test.ts:69–72.
        let cells = ThyraTerminal.parseRow("e\u{301}x☀︎·\u{E0B0}🇨1️", columns: 8)
        #expect(cells.map(\.width) == [1, 1, 1, 1, 1, 1, 1])
        let anchored = ThyraTerminal.parseRow("a\(escape)[3Gx", columns: 3)
        #expect(anchored.map(\.width) == [2, 1])
        #expect(anchored.map(\.column) == [0, 2])
        #expect(ThyraTerminal.parseRow("abc\(escape)[2GZ", columns: 4).map(\.character) == ["a", "Z"])
    }

    @Test func appliesFullAndDeltaAndRetainsTailWhenOmitted() throws {
        let fixtures = try WireFixtures.load()
        var screen = ThyraTerminal()
        #expect(screen.apply(try #require(fixtures.full.terminal)) == .applied(sequence: 1))
        let cursor = screen.cursor
        #expect(cursor.isVisible)
        #expect(cursor.row == 0)
        #expect(cursor.column == 1)
        #expect(cursor.shape == .block)
        #expect(screen.apply(try #require(fixtures.delta.terminal)) == .applied(sequence: 2))
        #expect(screen.rows.map { String($0.map(\.character)) } == ["a", "B", "c"])
        #expect(screen.cursor == cursor)
    }

    @Test func rejectsGapAndOutOfBoundsChangesUntilFullRepaint() throws {
        let fixtures = try WireFixtures.load()
        let full = try #require(fixtures.full.terminal)
        let delta = try #require(fixtures.delta.terminal)
        var screen = ThyraTerminal()
        #expect(screen.apply(delta) == .requestFullFrame)
        #expect(screen.apply(delta) == .ignored)
        #expect(screen.apply(full) == .applied(sequence: 1))
        // web/src/terminalFrameDecoder.test.ts:81–87 rejects the entire update.
        let invalid = try JSONDecoder().decode(ThyraProtocol.TerminalFrame.self, from: Data("""
            {"terminal_id":"t1","width":4,"height":3,"full":true,
             "frame_seq":2,"base_seq":1,"changed":[[1,"x"],[5,"y"]]}
            """.utf8))
        #expect(screen.apply(invalid) == .requestFullFrame)
        #expect(screen.rows[1].first?.character == "b")
        #expect(screen.apply(delta) == .ignored)
        #expect(screen.apply(full) == .applied(sequence: 1))
        #expect(screen.apply(delta) == .applied(sequence: 2))
        #expect(screen.apply(delta) == .requestFullFrame)
    }

    @Test func appliesCursorOnlyDeltaAcrossNonConsecutiveSequences() throws {
        let fixtures = try WireFixtures.load()
        var screen = ThyraTerminal()
        screen.apply(try #require(fixtures.full.terminal))
        let tails = ["\(escape)[?7h\(escape)[0m\(escape)[3;2H\(escape)[5 q\(escape)[?25h",
                     "\(escape)[?7h\(escape)[?25l"]
        for (base, seq, tail) in [(1, 12, tails[0]), (12, 15, tails[1])] {
            let frame = try JSONDecoder().decode(ThyraProtocol.TerminalFrame.self, from: JSONEncoder().encode([
                "terminal_id": ThyraProtocol.Value.string("t1"), "width": .number(4), "height": .number(3), "full": .bool(true),
                "frame_seq": .number(Double(seq)), "base_seq": .number(Double(base)), "changed": .array([]), "tail": .string(tail),
            ]))
            #expect(screen.apply(frame) == .applied(sequence: seq))
            #expect(screen.cursor.isVisible == (seq == 12))
            if seq == 12 {
                #expect(screen.cursor.shape == .blinkingBar)
                #expect(screen.cursor.row == 2)
                #expect(screen.cursor.column == 1)
            }
        }
    }
}
