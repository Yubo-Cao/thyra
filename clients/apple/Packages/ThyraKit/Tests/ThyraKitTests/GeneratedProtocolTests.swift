import Foundation
import Testing
@testable import ThyraKit

struct GeneratedProtocolTests {
    @Test func decodesOpenEnumsAndFutureFields() throws {
        let json = Data(#"{"encoding":"future","paused":true,"extra":1}"#.utf8)
        let stream = try JSONDecoder().decode(ThyraRPC.TerminalStreamParams.self, from: json)
        #expect(stream.encoding?.rawValue == "future")
        #expect(stream.paused == true)
        let params = ThyraRPC.TerminalStreamParams(encoding: .ansi, terminal_id: "t")
        let encoded = try JSONDecoder().decode(ThyraProtocol.Value.self, from: JSONEncoder().encode(params))
        #expect(encoded == .object(["terminal_id": .string("t"), "encoding": .string("ansi")]))
    }

    @Test func readsChangedRowsAndEncodesRequiredNull() throws {
        let row = try JSONDecoder().decode(ThyraRPC.ChangedRow.self, from: Data(#"[0,"abc"]"#.utf8))
        #expect(row.item0 == 0 && row.item1 == "abc")
        let params = ThyraRPC.PaneRenameParams(label: nil, pane_id: "p")
        let value = try JSONDecoder().decode(ThyraProtocol.Value.self, from: JSONEncoder().encode(params))
        #expect(value == .object(["pane_id": .string("p"), "label": .null]))
    }
}
