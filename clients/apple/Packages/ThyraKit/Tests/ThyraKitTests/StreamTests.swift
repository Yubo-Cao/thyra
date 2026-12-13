import Foundation
import SessionKit
import Testing
@testable import ThyraKit

struct StreamTests {
    private func bytes(_ text: String, seq: Int?, base: Int? = nil, width: Int = 4) -> ThyraRPC.WireFrame {
        .byteFrame(.init(terminal_id: "t", width: width, height: 2, full: true,
                         bytes: Data(text.utf8).base64EncodedString(), frame_seq: seq, base_seq: base))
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

    @Test func reconnectRetainsOnlyRowFramesAndAcceptsRestart() {
        var stream = TerminalStream()
        let row = ThyraRPC.WireFrame.rowFrame(.init(rows: ["A"], tail: "", terminal_id: "t", width: 4,
                                                    height: 1, full: true, frame_seq: 7))
        _ = stream.apply(row)
        #expect(stream.reconnect() == 7)
        let delta = ThyraRPC.WireFrame.deltaFrame(.init(terminal_id: "t", width: 4, height: 1, full: true,
                                                       frame_seq: 9, base_seq: 7, changed: []))
        #expect(stream.apply(delta) == .output(Data(), reset: false, sequence: 9))
        #expect(stream.reconnect() == 9)
        #expect(stream.apply(bytes("new", seq: 1)) == .output(Data("new".utf8), reset: true, sequence: 1))
        #expect(stream.reconnect() == nil)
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
