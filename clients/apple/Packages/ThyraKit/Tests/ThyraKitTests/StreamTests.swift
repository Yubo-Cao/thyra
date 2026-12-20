import Foundation
import SessionKit
import Testing
@testable import ThyraKit

struct StreamTests {
    private func bytes(_ text: String, seq: Int?, base: Int? = nil, width: Int = 4) -> ThyraRPC.WireFrame {
        .byteFrame(.init(terminal_id: "t", width: width, height: 2, full: true,
                         bytes: Data(text.utf8).base64EncodedString(), frame_seq: seq, base_seq: base))
    }

    @Test func sharedRendererCanReuseOnlyAnIndependentBase() {
        var stream = TerminalStream()
        #expect(stream.repaint == nil)
        _ = stream.apply(.byteFrame(.init(terminal_id: "t", width: 4, height: 2, full: true, mouse_reporting: true,
                                          bytes: Data("base".utf8).base64EncodedString(), frame_seq: 1)))
        stream.restart()
        #expect(stream.repaint == Data("base\u{1b}[?1006h\u{1b}[?1002h".utf8))
        _ = stream.apply(bytes("base", seq: 1))
        #expect(stream.repaint == Data("base".utf8))
        _ = stream.apply(bytes("edit", seq: 2, base: 1))
        #expect(stream.repaint == nil)
        _ = stream.apply(bytes("full", seq: 3))
        _ = stream.apply(bytes("gap", seq: 6, base: 5))
        #expect(stream.repaint == nil)
    }

    @Test func replayAdoptsNewSequenceWithoutClearingTheScreen() {
        var stream = TerminalStream()
        _ = stream.apply(bytes("base", seq: 40))
        _ = stream.apply(bytes("", seq: 41, base: 40))
        stream.restart()
        #expect(stream.apply(bytes("base", seq: 1)) == .output(Data(), reset: false, sequence: 1))
        #expect(stream.apply(bytes("edit", seq: 2, base: 1)) == .output(Data("edit".utf8), reset: false, sequence: 2))
        stream.restart()
        #expect(stream.apply(bytes("base", seq: 1)) == .output(Data("base".utf8), reset: true, sequence: 1))
        #expect(stream.apply(bytes("base", seq: 2, width: 5)) == .output(Data("base".utf8), reset: true, sequence: 2))
        stream.restart()
        #expect(stream.apply(bytes("edit", seq: 3, base: 2, width: 5)) == .resync)
    }

    @Test func continuousStreamKeepsItsBaseAcrossSizeChanges() {
        var stream = TerminalStream()
        stream.continuous = true
        #expect(stream.apply(bytes("paint", seq: 1)) == .output(Data("paint".utf8), reset: true, sequence: 1))
        // herdr-core keeps streaming the program's redraw after a resize.
        #expect(stream.apply(bytes("redraw", seq: 2, base: 1, width: 5))
                == .output(Data("redraw".utf8), reset: false, sequence: 2))
        #expect(stream.apply(bytes("more", seq: 3, base: 2, width: 5))
                == .output(Data("more".utf8), reset: false, sequence: 3))
        // Sequence gaps still lose the base.
        #expect(stream.apply(bytes("gap", seq: 5, base: 4, width: 5)) == .resync)

        var repaints = TerminalStream()
        _ = repaints.apply(bytes("paint", seq: 1))
        #expect(repaints.apply(bytes("redraw", seq: 2, base: 1, width: 5)) == .resync)
    }

    @Test func rowReplayAfterEditsUsesCurrentRowsAndCursor() {
        var stream = TerminalStream()
        func frame(_ row: String, _ tail: String) -> ThyraRPC.WireFrame {
            .rowFrame(.init(rows: [row], tail: tail, terminal_id: "t", width: 4, height: 1, full: true, frame_seq: 1))
        }
        _ = stream.apply(frame("one", "a"))
        _ = stream.apply(.deltaFrame(.init(terminal_id: "t", width: 4, height: 1, full: false,
            frame_seq: 2, base_seq: 1, changed: [.init(0, "two")], tail: "b")))
        stream.restart()
        #expect(stream.repaint == Data("\u{1b}[0m\u{1b}[H\u{1b}[2J\u{1b}[?7ltwob".utf8))
        #expect(stream.apply(frame("two", "b")) == .output(Data(), reset: false, sequence: 1))
        stream.restart()
        #expect(stream.apply(frame("two", "c")) == .output(Data("\u{1b}[0m\u{1b}[?7lc".utf8), reset: false, sequence: 1))
        stream.restart()
        guard case .output(let patch, reset: false, sequence: 1) = stream.apply(frame("new", "c"))
        else { Issue.record("Reattach should patch the retained grid"); return }
        #expect(String(decoding: patch, as: UTF8.self).contains("new"))
    }

    @Test func sequencesANSIAndRecoversWithoutReplayingStaleBytes() {
        var stream = TerminalStream()
        #expect(stream.apply(bytes("delta", seq: 5, base: 2)) == .resync)
        #expect(stream.apply(bytes("delta", seq: 7, base: 5)) == .ignored)
        #expect(stream.apply(bytes("\u{1b}[H", seq: 10)) == .output(Data("\u{1b}[H".utf8), reset: true, sequence: 10))
        #expect(stream.apply(bytes("", seq: 13, base: 10)) == .output(Data(), reset: false, sequence: 13))
        #expect(stream.apply(bytes("duplicate", seq: 10)) == .ignored)
        #expect(stream.apply(bytes("wrong grid", seq: 14, base: 13, width: 5)) == .resync)
        #expect(stream.apply(bytes("legacy", seq: nil)) == .output(Data("legacy".utf8), reset: true, sequence: nil))
        #expect(stream.apply(bytes("gap", seq: 15, base: 14)) == .resync)
        #expect(stream.apply(bytes("", seq: 16)) == .output(Data(), reset: true, sequence: 16))
        #expect(stream.apply(.byteFrame(.init(terminal_id: "t", width: 4, height: 2, full: false,
                                               bytes: "*", frame_seq: 17, base_seq: 16))) == .resync)
    }

    @Test func rowAssemblerReproducesServerANSIExactly() throws {
        let url = try #require(Bundle.module.url(forResource: "protocol", withExtension: "json", subdirectory: "Fixtures"))
        let all = try JSONDecoder().decode([String: ThyraProtocol.Value].self, from: Data(contentsOf: url))
        var rows = TerminalStream(), ansi = TerminalStream()
        for (r, a) in [("full", "ansiFull"), ("delta", "ansiDelta")] {
            let row = try convert(all[r], to: ThyraRPC.FrameMessage.self)
            let byte = try convert(all[a], to: ThyraRPC.FrameMessage.self)
            #expect(rows.apply(row.terminal) == ansi.apply(byte.terminal))
        }
        func delta(_ seq: Int, _ changes: [ThyraRPC.ChangedRow], _ tail: String? = nil) -> ThyraRPC.WireFrame {
            .deltaFrame(.init(terminal_id: "t1", width: 4, height: 3, full: false,
                              frame_seq: seq, base_seq: seq - 1, changed: changes, tail: tail))
        }
        #expect(rows.apply(delta(3, [.init(1, "B")])) == .output(Data(), reset: false, sequence: 3))
        #expect(rows.apply(delta(4, [], "cursor")) == .output(Data("\u{1b}[0m\u{1b}[?7lcursor".utf8), reset: false, sequence: 4))
        #expect(rows.apply(delta(5, [.init(0, "X"), .init(3, "invalid")])) == .resync)
        #expect(rows.apply(delta(6, [])) == .ignored)
    }

    @Test func semanticKeysPreservePhysicalChordsAndTypedText() {
        typealias K = ThyraRPC.TerminalKey
        let slash = K(.init(key: "/", code: "Slash", modifiers: .control))
        #expect(slash?.key == .char && slash?.char == "/" && slash?.mods == 2 && slash?.text == nil)
        let chord = K(.init(key: "?", code: "Slash", modifiers: [.control, .shift, .command, .option]))
        #expect(chord?.char == "/" && chord?.shifted == "?" && chord?.mods == 15)
        #expect(K(.init(key: "\u{1f98a}"))?.text == "\u{1f98a}")
        #expect(K(.init(key: "F24"))?.fn == 24)
        #expect(K(.init(key: "F25")) == nil)
        #expect(K(.init(key: "ArrowDown"))?.key == .down)
        #expect(K(.init(key: "Shift")) == nil)
        #expect(K(.init(key: "e\u{301}")) == nil)
    }

    @Test func reconnectBackoffIsBoundedAndResettable() {
        var retry = ThyraConnection.Retry()
        #expect((0..<8).map { _ in retry.next(initial: .seconds(1)) } == [1, 2, 4, 8, 16, 30, 30, 30].map { .seconds($0) })
        retry = .init()
        #expect(retry.next(initial: .milliseconds(500)) == .milliseconds(500))
    }
}

extension StreamTests {
    @Test func mouseModeFollowsMetadataAcrossDeltasAndResets() {
        var stream = TerminalStream()
        func frame(_ seq: Int, _ base: Int?, _ reporting: Bool, text: String = "") -> ThyraRPC.WireFrame {
            .byteFrame(.init(terminal_id: "t", width: 40, height: 20, full: base == nil,
                             mouse_reporting: reporting, bytes: Data(text.utf8).base64EncodedString(),
                             frame_seq: seq, base_seq: base))
        }
        let on = Data("\u{1b}[?1006h\u{1b}[?1002h".utf8)
        let off = Data("\u{1b}[?1002l\u{1b}[?1006l".utf8)
        #expect(stream.apply(frame(1, nil, true)) == .output(on, reset: true, sequence: 1))
        #expect(stream.apply(frame(2, 1, true)) == .output(Data(), reset: false, sequence: 2))
        stream.restart()
        #expect(stream.apply(frame(1, nil, true)) == .output(Data(), reset: false, sequence: 1))
        stream.restart()
        #expect(stream.apply(frame(1, nil, false)) == .output(off, reset: false, sequence: 1))
        #expect(stream.apply(frame(2, nil, true)) == .output(on, reset: false, sequence: 2))
        #expect(stream.apply(frame(3, nil, true, text: "X")) == .output(Data("X".utf8) + on, reset: true, sequence: 3))
        #expect(stream.apply(frame(4, 3, false)) == .output(off, reset: false, sequence: 4))
    }
}

extension StreamTests {
    @Test func pasteUsesThePanesAuthoritativeModeAndDoesNotSubmit() {
        let params = ThyraSession.pasteParams("a\r\nb\nc\rd", pane: "p")
        #expect(params.pane_id == "p")
        #expect(params.keys == [])
        #expect(params.text == "a\rb\rc\rd")
    }
}

extension StreamTests {
    @Test func routesFramesWithoutLosingEnvelopeOrFallbackMessages() throws {
        let decoder = JSONDecoder()
        let encoder = JSONEncoder()
        let frames: [ThyraRPC.WireFrame] = [
            bytes("a", seq: 1),
            .rowFrame(.init(rows: ["b"], tail: "", terminal_id: "t", width: 4, height: 1, full: true, frame_seq: 2)),
            .deltaFrame(.init(terminal_id: "t", width: 4, height: 1, full: false, frame_seq: 3,
                              base_seq: 2, changed: [.init(0, "c")]))
        ]
        for frame in frames {
            let value = ThyraRPC.FrameMessage(connection_id: "c", connection_generation: 7, terminal: frame)
            let bytes = try encoder.encode(value)
            guard case .push(.frameMessage(let parsed)) = try decoder.decode(ThyraConnection.Incoming.self, from: bytes)
            else { Issue.record("Expected frame"); return }
            #expect(parsed.connection_id == "c" && parsed.connection_generation == 7)
            #expect(parsed.terminal.frame_seq == frame.frame_seq)
        }
        #expect(throws: DecodingError.self) {
            try decoder.decode(ThyraConnection.Incoming.self, from: Data(#"{"terminal":{"changed":{}}}"#.utf8))
        }
    }

    @Test func historyShiftsReuseRowsAndRepairEdits() {
        var stream = TerminalStream()
        func history(_ top: Int) -> ThyraRPC.TerminalHistoryViewport {
            .init(revision: 1, top: top, total: 7, cols: 4, rows: 3)
        }
        _ = stream.apply(.rowFrame(.init(rows: ["a", "b", "c"], tail: "end", terminal_id: "t", width: 4,
                                           height: 3, full: true, history: history(1), frame_seq: 1)))
        func move(_ seq: Int, top: Int, changes: [ThyraRPC.ChangedRow]) -> TerminalStream.Update {
            stream.apply(.deltaFrame(.init(terminal_id: "t", width: 4, height: 3, full: false,
                history: history(top), frame_seq: seq, base_seq: seq - 1, changed: changes)))
        }
        let prefix = "\u{1b}[0m\u{1b}[?7l"
        let erase = "\u{1b}[0m\u{1b}[2K"
        #expect(move(2, top: 2, changes: [.init(0, "b"), .init(1, "c"), .init(2, "d")]) ==
                .output(Data((prefix + "\u{1b}[1S\u{1b}[3;1H" + erase + "dend").utf8), reset: false, sequence: 2))
        #expect(move(3, top: 1, changes: [.init(0, "a"), .init(1, "b"), .init(2, "x")]) ==
                .output(Data((prefix + "\u{1b}[1T\u{1b}[1;1H" + erase + "a\u{1b}[3;1H" + erase + "xend").utf8),
                        reset: false, sequence: 3))
        #expect(move(4, top: 1, changes: [.init(2, "stale"), .init(0, "a"), .init(2, "x")]) ==
                .output(Data(), reset: false, sequence: 4))
    }
}
