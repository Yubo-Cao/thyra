import Foundation
import Synchronization
import Testing
@testable import ThyraKit

private typealias Request = ThyraProtocol.Request<ThyraProtocol.Value>
private typealias JSON = ThyraProtocol.Value

struct ClientTests {
    @Test func setsOriginOnUpgradeAndCorrelatesReplies() async throws {
        let origins = Mutex<[String]>([])
        let server = try LoopbackWebSocket { headers in
            origins.withLock { $0 = headers.filter { $0.name.lowercased() == "origin" }.map(\.value) }
            return true
        }
        defer { server.stop() }
        let port = try await server.start()
        let origin = try #require(URL(string: "http://127.0.0.1:\(port.rawValue)"))
        let events = Mutex<[String]>([])
        let client = try ThyraClient(origin: origin, session: URLSession(configuration: .ephemeral)) { push in
            if let event = push.event { events.withLock { $0.append(event) } }
        }

        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                let peer = try await server.accept()
                defer { peer.close() }
                let fixtures = try WireFixtures.load()
                try await peer.send(fixtures.hello)
                try await peer.send(fixtures.event)
                let first = try await peer.receive(Request.self)
                let second = try await peer.receive(Request.self)
                #expect(first.id != second.id)
                #expect(Set([first.method, second.method]) == ["terminal.attach", "bridge.ping"])
                // A bridge without the notify capability receives an acknowledgement RPC.
                try await peer.send(fixtures.full)
                let legacyAck = try await peer.receive(ThyraProtocol.Request<ThyraProtocol.FrameAck>.self)
                #expect(legacyAck.method == "terminal.frame_ack")
                #expect(legacyAck.params == .init(terminalID: "t1", sequence: 1))
                try await peer.send(["id": JSON.string(try #require(legacyAck.id)), "connection_id": .string("alpha"),
                                     "result": .object(["ok": .bool(true)])])
                // Complete in reverse arrival order and give only ping an RPC error.
                for request in [second, first] {
                    let id = try #require(request.id)
                    if request.method == "terminal.attach" {
                        #expect(request.connection_id == "alpha")
                        try await peer.send(["id": JSON.string(id), "connection_id": .string("alpha"),
                                             "result": .object(["ok": .bool(true), "endpoint": .null])])
                    } else {
                        try await peer.send(["id": JSON.string(id), "error": .object(["message": .string("ping rejected")])])
                    }
                }
                // Hold the peer until the client closes after consuming both replies.
                _ = try? await peer.receive(Request.self)
            }
            group.addTask {
                let hello = try await client.connect()
                #expect(hello.default_connection_id == "alpha")
                async let ping: Void = client.ping()
                async let attachment = client.attach(terminalID: "t1", columns: 80, rows: 24)
                let stream = try await attachment
                do {
                    try await ping
                    Issue.record("The ping should have failed")
                } catch let error as ThyraProtocol.RPCError {
                    #expect(error.message == "ping rejected")
                }
                #expect(origins.withLock { $0 } == [origin.absoluteString])
                #expect(events.withLock { $0 } == ["workspace.updated"])
                var iterator = stream.makeAsyncIterator()
                let first = try await iterator.next()
                #expect(first?.sequence == 1)
                await client.close()
                let end = try await iterator.next()
                #expect(end == nil)
            }
            group.addTask { try await deadline() }
            defer { group.cancelAll() }
            try await group.next()
            try await group.next()
        }
    }

    @Test func attachesReadOnlyAcknowledgesFramesAndRetriesResyncOnQuietPane() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let origin = try #require(URL(string: "http://127.0.0.1:\(port.rawValue)"))
        let client = try ThyraClient(origin: origin, session: URLSession(configuration: .ephemeral))
        let fixtures = try WireFixtures.load()
        let generation = 7

        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                let peer = try await server.accept()
                defer { peer.close() }
                // Thyra server/src/app/websocket.ts:131–141 advertises scoped generations.
                try await peer.send([
                    "hello": JSON.bool(true), "bridge_protocol_version": .number(2),
                    "default_connection_id": .string("alpha"),
                    "capabilities": .object(["connection_runtime_generation": .bool(true),
                                             "terminal_frame_ack_notify": .bool(true)]),
                ])
                let discovery = try await peer.receive(Request.self)
                #expect(discovery.method == "connections.list")
                #expect(discovery.connection_id == nil)
                try await peer.send([
                    "id": JSON.string(try #require(discovery.id)),
                    "result": .object(["default_connection_id": .string("alpha"), "connections": .array([.object([
                        "label": .string("Alpha"), "source": .string("local"), "is_default": .bool(true), "state": .string("ready"),
                        "id": .string("alpha"), "generation": .number(Double(generation)),
                    ])])]),
                ])

                let attach = try await peer.receive(ThyraProtocol.Request<ThyraProtocol.Attach>.self)
                #expect(attach.method == "terminal.attach")
                #expect(attach.connection_id == "alpha")
                #expect(attach.connection_generation == generation)
                #expect(attach.params.terminal_id == "t1")
                #expect(attach.params.cols == 80)
                #expect(attach.params.rows == 24)
                #expect(attach.params.frame_delta == true)
                #expect(attach.params.preserve_size == true)

                // The bridge can replay the first frame ahead of the attach response.
                let full = try frameObject(fixtures.full)
                try await peer.send(wrap(full, generation: generation))
                let ack = try await peer.receive(ThyraProtocol.Request<ThyraProtocol.FrameAck>.self)
                #expect(ack.method == "terminal.frame_ack")
                #expect(ack.id == nil)
                #expect(ack.connection_generation == generation)
                #expect(ack.params == .init(terminalID: "t1", sequence: 1))
                try await peer.send([
                    "id": JSON.string(try #require(attach.id)), "connection_id": .string("alpha"),
                    "connection_generation": .number(Double(generation)), "result": .object(["ok": .bool(true)]),
                ])

                try await peer.send(try wrap(frameObject(fixtures.delta), generation: generation - 1))
                try await peer.send(wrap(frameObject(fixtures.delta), generation: generation))
                let deltaAck = try await peer.receive(ThyraProtocol.Request<ThyraProtocol.FrameAck>.self)
                #expect(deltaAck.id == nil)
                #expect(deltaAck.params.seq == 2)

                var gap = try frameObject(fixtures.delta)
                gap["frame_seq"] = .number(4)
                gap["base_seq"] = .number(3)
                try await peer.send(wrap(gap, generation: generation))
                let resync = try await peer.receive(ThyraProtocol.Request<ThyraProtocol.FrameAck>.self)
                #expect(resync.method == "terminal.frame_ack")
                #expect(resync.id != nil)
                #expect(resync.params == .init(resyncTerminalID: "t1"))
                // No more deltas and no reply to the resync. It must still be retried.
                let retry = try await peer.receive(ThyraProtocol.Request<ThyraProtocol.FrameAck>.self)
                #expect(retry.id != nil && retry.id != resync.id)
                #expect(retry.params == resync.params)
                var recovered = full
                recovered["frame_seq"] = .number(5)
                try await peer.send(wrap(recovered, generation: generation))
                let finalAck = try await peer.receive(ThyraProtocol.Request<ThyraProtocol.FrameAck>.self)
                #expect(finalAck.id == nil)
                #expect(finalAck.params.seq == 5)
            }
            group.addTask {
                _ = try await client.connect()
                let screens = try await client.attach(terminalID: "t1", columns: 80, rows: 24)
                for try await screen in screens {
                    if screen.sequence == 5 {
                        #expect(screen.rows.map { String($0.map(\.character)) } == ["a", "b", "c"])
                        return
                    }
                }
                Issue.record("Missing recovered frame")
            }
            group.addTask { try await deadline() }
            defer { group.cancelAll() }
            try await group.next()
            try await group.next()
        }
        await client.close()
    }
}

private func deadline() async throws {
    try await Task.sleep(for: .seconds(15))
    throw LoopbackWebSocket.Failure.timedOut
}

private func frameObject(_ push: ThyraProtocol.Push) throws -> [String: JSON] {
    let frame = try #require(push.terminal)
    return try JSONDecoder().decode([String: JSON].self, from: JSONEncoder().encode(frame))
}

private func wrap(_ frame: [String: JSON], generation: Int) -> [String: JSON] {
    ["connection_id": .string("alpha"), "connection_generation": .number(Double(generation)), "terminal": .object(frame)]
}
