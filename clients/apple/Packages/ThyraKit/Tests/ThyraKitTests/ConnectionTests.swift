import Foundation
import Testing
@testable import ThyraKit

struct ConnectionTests {
    @Test func rejectsExpiredAndMismatchedRepliesAndResumesImmediately() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let origin = try #require(URL(string: "http://127.0.0.1:\(port.rawValue)"))
        let connection = try ThyraConnection(origin: origin, options: .init(timeout: .seconds(2), heartbeat: .seconds(60),
            initialRetry: .seconds(30), monitorPath: false))
        let hello = ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2, default_connection_id: "one", capabilities: .init())
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                let peer = try await server.accept()
                defer { peer.close() }
                try await peer.send(hello)
                let expired = try await peer.receive(ThyraRPC.RpcRequest.self)
                let live = try await peer.receive(ThyraRPC.RpcRequest.self)
                try await peer.reply(expired, result: ThyraRPC.BridgePingResult(ok: true))
                try await peer.send(ThyraRPC.RpcSuccess(connection_id: "other", id: live.id, result: .object(["ok": .bool(true)])))
                let new = try await server.accept()
                defer { new.close() }
                try await new.send(hello)
                let ping = try await new.receive(ThyraRPC.RpcRequest.self)
                try await new.reply(ping, result: ThyraRPC.BridgePingResult(ok: true))
                _ = try? await new.receive(ThyraRPC.RpcRequest.self)
            }
            group.addTask {
                let id = UUID()
                let stream = await connection.subscribe(id, frames: false)
                try await connection.connect()
                let old = try await connection.context()
                let reply = try await connection.begin(.bridgePing, ThyraRPC.BridgePingParams(), in: nil, timeout: .milliseconds(60))
                await #expect(throws: ThyraClient.Failure.timedOut) { try await reply.value(ThyraRPC.BridgePingResult.self) }
                await #expect(throws: ThyraClient.Failure.unexpectedResponse) {
                    try await connection.call(.bridgePing, ThyraRPC.BridgePingParams(), as: ThyraRPC.BridgePingResult.self)
                }
                await connection.resume()
                for await event in stream {
                    guard case .ready(let new, _) = event, new != old else { continue }
                    await #expect(throws: ThyraClient.Failure.disconnected) {
                        try await connection.call(.paneList, ThyraRPC.PaneListParams(), as: ThyraRPC.PaneListResult.self, in: old)
                    }
                    _ = try await connection.call(.bridgePing, ThyraRPC.BridgePingParams(), as: ThyraRPC.BridgePingResult.self)
                    break
                }
                await connection.unsubscribe(id)
            }
            group.addTask {
                try await Task.sleep(for: .seconds(10))
                throw LoopbackWebSocket.Failure.timedOut
            }
            defer { group.cancelAll() }
            try await group.next()
            try await group.next()
        }
    }

    @Test func heartbeatDetectsAnUnresponsiveSocket() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let origin = try #require(URL(string: "http://127.0.0.1:\(port.rawValue)"))
        let connection = try ThyraConnection(origin: origin, options: .init(timeout: .seconds(1), heartbeat: .milliseconds(30),
            initialRetry: .milliseconds(10), monitorPath: false))
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                let peer = try await server.accept()
                defer { peer.close() }
                try await peer.send(try WireFixtures.load().hello)
                let ping = try await peer.receive(ThyraRPC.RpcRequest.self)
                #expect(ping.method == "bridge.ping")
                let replacement = try await server.accept()
                replacement.close()
            }
            group.addTask {
                try await connection.connect()
            }
            group.addTask {
                try await Task.sleep(for: .seconds(8))
                throw LoopbackWebSocket.Failure.timedOut
            }
            defer { group.cancelAll() }
            try await group.next()
            try await group.next()
        }
        await connection.close()
    }
}
