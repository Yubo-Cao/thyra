import Foundation
import Testing
@testable import ThyraKit

struct WireFixtures: Decodable {
    // Thyra web/src/api.test.ts:1044–1058 (hello and event).
    let hello: ThyraProtocol.Hello
    let event: ThyraProtocol.Push
    // Thyra server/src/rpc/dispatch.test.ts:185–203.
    let error: ThyraProtocol.Response
    let response: ThyraProtocol.Response
    // Rows from server/src/bridge/terminal-frame-stream.test.ts:14–15, :71–83;
    // visible cursor tail from web/src/terminalFrameDecoder.test.ts:13.
    let full: ThyraProtocol.Push
    let delta: ThyraProtocol.Push
    // web/src/api.test.ts:1701–1714.
    let ack: ThyraProtocol.Request<ThyraProtocol.FrameAck>

    static func load() throws -> Self {
        let url = try #require(Bundle.module.url(forResource: "protocol", withExtension: "json", subdirectory: "Fixtures"))
        return try JSONDecoder().decode(Self.self, from: Data(contentsOf: url))
    }
}

struct ProtocolTests {
    @Test func decodesThyraTestMessages() throws {
        let fixtures = try WireFixtures.load()
        #expect(fixtures.hello.hello)
        #expect(fixtures.hello.bridge_protocol_version == 2)
        #expect(fixtures.hello.default_connection_id == "alpha")
        #expect(fixtures.hello.supports("connection_id"))
        #expect(!fixtures.hello.supports("terminal_frame_ack_notify"))
        #expect(fixtures.event.event == "workspace.updated")
        #expect(fixtures.event.data == .object(["type": .string("workspace")]))
        #expect(fixtures.error.id == "leave-1")
        #expect(fixtures.error.error?.message == "herdr unavailable")
        #expect(fixtures.error.connection_generation == 1)
        #expect(fixtures.response.connection_id == "local")
        #expect(fixtures.response.result == .object(["ok": .bool(true)]))
        #expect(fixtures.full.terminal?.rows == ["a", "b", "c"])
        #expect(fixtures.delta.terminal?.changed?.first?.index == 1)
        #expect(fixtures.delta.terminal?.changed?.first?.row == "B")

        let ack = fixtures.ack
        #expect(ack.id == nil)
        #expect(ack.params == .init(terminalID: "t1", sequence: 3))
        let encoded = try JSONEncoder().encode(ack)
        let json = try JSONDecoder().decode(ThyraProtocol.Value.self, from: encoded)
        #expect(json == .object([
            "method": .string("terminal.frame_ack"),
            "params": .object(["terminal_id": .string("t1"), "seq": .number(3)]),
            "connection_id": .string("alpha"),
        ]))
    }

    @Test func decodesCurrentHelloAndNullRPCResult() throws {
        // Thyra server/src/app/websocket.ts:119–142 and server/src/auth/principal.ts:94–102.
        let data = Data("""
            {"hello":true,"bridge_protocol_version":2,"default_connection_id":"local","participant_id":"p1",
             "principal":{"kind":"local","role":"admin","user":null,"capabilities":["host"]},
             "capabilities":{"connection_runtime_generation":true,"terminal_frame_ack_notify":true,"other":42}}
            """.utf8)
        let hello = try JSONDecoder().decode(ThyraProtocol.Hello.self, from: data)
        #expect(hello.participant_id == "p1")
        #expect(hello.principal?.kind.rawValue == "local")
        #expect(hello.principal?.user == nil)
        #expect(hello.supports("terminal_frame_ack_notify"))
        #expect(!hello.supports("other"))

        let value = try JSONDecoder().decode(ThyraProtocol.Response.self, from: Data(#"{"id":"1","result":null}"#.utf8))
        #expect(value.result == .null)
        let encoded = try JSONEncoder().encode(value)
        let roundTrip = try JSONDecoder().decode(ThyraProtocol.Response.self, from: encoded)
        #expect(roundTrip.result == .null)
    }
    @Test func acceptsLegacyPrincipalCapabilityObjectWithoutGrantingPermissions() throws {
        let data = Data(#"{"hello":true,"bridge_protocol_version":2,"default_connection_id":"local","principal":{"kind":"local","role":"admin","capabilities":{"instance_admin":true}},"capabilities":{}}"#.utf8)
        let hello = try ThyraConnection.decodeHello(data)
        #expect(hello.principal?.capabilities == nil)
        #expect(hello.principal?.role.rawValue == "admin")
    }

}
