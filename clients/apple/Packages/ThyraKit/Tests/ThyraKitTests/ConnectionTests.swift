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

extension ConnectionTests {
    @Test func retriesEscalateAcrossBriefConnectionsUntilStable() {
        let start = ContinuousClock.now
        var retry = ThyraConnection.Retry()
        for seconds in [1, 2, 4, 8, 16, 30] {
            retry.connected(at: start)
            #expect(retry.next(initial: .seconds(1), at: start + .seconds(4)) == .seconds(seconds))
        }
        retry.connected(at: start)
        #expect(retry.next(initial: .seconds(1), at: start + .seconds(30)) == .seconds(1))
    }

    @Test func pathChurnAndSnapshotInvalidationKeepAWorkingSocket() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let origin = try #require(URL(string: "http://127.0.0.1:\(port.rawValue)"))
        let connection = try ThyraConnection(origin: origin, options: .init(timeout: .seconds(2), monitorPath: false))
        async let start = connection.connect()
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.send(ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2,
            default_connection_id: "local", capabilities: .init()))
        _ = try await start
        let scope = try await connection.context()
        for reachable in [true, true, false, true, true] {
            await connection.networkChanged(reachable: reachable)
        }
        for event in ["session.resync_required", "connection.status", "connections.updated"] {
            try await peer.send(ThyraRPC.HerdrEventMsg(connection_id: "local", event: event, data: [:]))
        }
        // The ordered reply proves the receiver has processed every notification.
        let ping = try await connection.begin(.bridgePing, ThyraRPC.BridgePingParams(), in: nil)
        let rpc = try await peer.receive(ThyraRPC.RpcRequest.self)
        try await peer.reply(rpc, result: ThyraRPC.BridgePingResult(ok: true))
        _ = try await ping.value(ThyraRPC.BridgePingResult.self)
        #expect(try await connection.context() == scope)
        await connection.close()
    }
}

extension ConnectionTests {
    @Test func foregroundKeepsHealthyGenerationAndWakesSuspendedRetry() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let origin = try #require(URL(string: "http://127.0.0.1:\(port.rawValue)"))
        let connection = try ThyraConnection(origin: origin, options: .init(initialRetry: .seconds(30), monitorPath: false))
        let hello = ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2, default_connection_id: "one", capabilities: .init())
        let stream = await connection.subscribe(UUID(), frames: false)
        async let startup = connection.connect()
        let peer = try await server.accept()
        try await peer.send(hello)
        _ = try await startup
        let original = try await connection.context()
        async let probe: Void = connection.foreground()
        let ping = try await peer.receive(ThyraRPC.RpcRequest.self)
        #expect(ping.method == "bridge.ping")
        try await peer.reply(ping, result: ThyraRPC.BridgePingResult(ok: true))
        await probe
        #expect(try await connection.context() == original)
        peer.close()
        for await update in stream {
            if case .offline = update { break }
        }
        let deadline = ContinuousClock.now + .seconds(5)
        async let wake: Void = connection.foreground()
        let next = try await server.accept()
        defer { next.close() }
        try await next.send(hello)
        await wake
        #expect(ContinuousClock.now < deadline)
        #expect(try await connection.context() != original)
        await connection.close()
    }
}
