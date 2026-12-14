import Foundation
import Network
import SessionKit
import Testing
@testable import ThyraKit

struct ResilienceTransportTests {
    @Test(arguments: ["shell", "codex", "cursor"])
    func binaryAttachChunkAckResumeAndOrderedBatches(agent: String) async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let origin = try #require(URL(string: "http://127.0.0.1:\(port.rawValue)"))
        let request = try ThyraConnection.upgrade(origin: origin, cookie: nil, nonce: "sample")
        #expect(request.url?.query == "client_session=sample&events=compact")
        let connection = try ThyraConnection(origin: origin, options: .init(timeout: .seconds(3),
            heartbeat: .seconds(60), initialRetry: .milliseconds(20), monitorPath: false))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: "Shell"), connection: connection)
        let hello = ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2, default_connection_id: "c",
            default_connection_generation: 42, capabilities: .init(connection_runtime_generation: true,
                terminal_input_pipeline: true, terminal_stream_ansi: true, terminal_stream_delta_v2: true,
                terminal_stream_chunked: true, terminal_binary_frames: true,
                terminal_stream_adaptive: true, terminal_attach_host_theme: true))
        let (acks, signal) = AsyncStream<Void>.makeStream()
        defer { signal.finish() }
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                for round in 0...1 {
                    let peer = try await server.accept()
                    defer { peer.close() }
                    try await peer.send(hello)
                    let list = try await peer.receive(ThyraRPC.RpcRequest.self)
                    try #require(list.method == "pane.list")
                    #expect(list.connection_generation == 42)
                    let pane = ThyraRPC.Pane(pane_id: "p", terminal_id: "t", workspace_id: "w", tab_id: "a",
                                             focused: true, agent: agent, agent_status: "idle", revision: 1)
                    try await peer.reply(list, result: ThyraRPC.PaneListResult(panes: [pane]))
                    let attach = try await peer.receive(ThyraRPC.RpcRequest.self)
                    try #require(attach.method == "terminal.attach")
                    let params = try convert(attach.params, to: ThyraRPC.TerminalAttachParams.self)
                    #expect(params.binary == true && params.delta_v2 == true && params.adaptive == true)
                    #expect(params.chunk_bytes == 1536)
                    #expect(params.host_theme?.background == "#000000")
                    #expect(params.resume_seq == (round == 0 ? nil : 8))
                    try await peer.reply(attach, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil))
                    if round == 0 {
                        try await peer.sendBinary(Data([1, 0xd1, 4, 0, 80, 0, 24, 1, 99, 1, 116,
                                                        0, 0, 0, 7, 0, 0, 0, 2, 97, 98, 99]))
                        #expect(try await peer.bytes() == Self.ack(7))
                        // Short copy at distance 3 from the preceding chunk.
                        try await peer.sendBinary(Data([1, 0x78, 0, 80, 0, 24, 1, 99, 1, 116,
                                                        0, 0, 0, 8, 0, 0, 0, 7, 0, 1, 0, 2, 0x80, 2]))
                        #expect(try await peer.bytes() == Self.ack(8))
                        continue
                    }
                    // This match needs the history retained across socket epochs.
                    try await peer.sendBinary(Data([1, 0x38, 0, 80, 0, 24, 1, 99, 1, 116,
                                                    0, 0, 0, 9, 0, 0, 0, 8, 0x8c, 5]))
                    #expect(try await peer.bytes() == Self.ack(9))
                    signal.yield()
                    let park = try await peer.receive(ThyraRPC.RpcRequest.self)
                    try #require(park.method == "terminal.detach")
                    try await peer.reply(park, result: ThyraRPC.TerminalDetachResult(ok: true))
                    let reopen = try await peer.receive(ThyraRPC.RpcRequest.self)
                    try #require(reopen.method == "terminal.attach")
                    #expect(reopen.params?["resume_seq"] == .number(9))
                    try await peer.reply(reopen, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil))
                    try await peer.sendBinary(Data([1, 0x30, 0, 80, 0, 24, 1, 99, 1, 116,
                                                    0, 0, 0, 10, 0, 0, 0, 9, 81]))
                    #expect(try await peer.bytes() == Self.ack(10))
                    signal.yield()
                    for count in [64, 6] {
                        let keys = try await peer.receive(ThyraRPC.RpcRequest.self)
                        #expect(keys.method == "terminal.key")
                        let batch = try convert(keys.params, to: ThyraRPC.TerminalKeyParams.self)
                        #expect(batch.keys.count == count)
                        try await peer.reply(keys, result: ThyraRPC.TerminalKeyResult(ok: true))
                    }
                    let text = try await peer.receive(ThyraRPC.RpcRequest.self)
                    #expect(text.method == "terminal.input" && text.params?["data"] == .string("YWJj"))
                    try await peer.reply(text, result: ThyraRPC.TerminalInputResult(ok: true))
                    let key = try await peer.receive(ThyraRPC.RpcRequest.self)
                    #expect(key.method == "terminal.key")
                    try await peer.reply(key, result: ThyraRPC.TerminalKeyResult(ok: true))
                    for text in ["ok", "multi\rline"] {
                        let prompt = try await peer.receive(ThyraRPC.RpcRequest.self)
                        if agent == "shell", text == "ok" {
                            #expect(prompt.method == "terminal.input" && prompt.params?["data"] == .string("b2sN"))
                            try await peer.reply(prompt, result: ThyraRPC.TerminalInputResult(ok: true))
                            continue
                        }
                        #expect(prompt.method == "pane.send_input")
                        let line = try convert(prompt.params, to: ThyraRPC.PaneSendInputParams.self)
                        #expect(line.text == text && line.keys == (agent == "cursor" ? [] : ["Enter"]))
                        try await peer.reply(prompt, result: ThyraRPC.PaneSendInputResult(type: "ok"))
                        if agent == "cursor" {
                            let submit = try await peer.receive(ThyraRPC.RpcRequest.self)
                            let returnKey = try convert(submit.params, to: ThyraRPC.PaneSendInputParams.self)
                            #expect(returnKey.text == "" && returnKey.keys == ["Enter"])
                            try await peer.reply(submit, result: ThyraRPC.PaneSendInputResult(type: "ok"))
                        }
                    }
                    let transcript = try await peer.receive(ThyraRPC.RpcRequest.self)
                    #expect(transcript.method == "pane.send_input")
                    let dictated = try convert(transcript.params, to: ThyraRPC.PaneSendInputParams.self)
                    #expect(dictated.text == "voice" && dictated.keys == [])
                    try await peer.reply(transcript, result: ThyraRPC.PaneSendInputResult(type: "ok"))
                    let release = try await peer.receive(ThyraRPC.RpcRequest.self)
                    #expect(release.method == "collaboration.release")
                    try await peer.reply(release, result: ThyraRPC.CollaborationReleaseResult(released: true))
                    let detach = try await peer.receive(ThyraRPC.RpcRequest.self)
                    #expect(detach.method == "terminal.detach")
                    try await peer.reply(detach, result: ThyraRPC.TerminalDetachResult(ok: true))
                }
            }
            group.addTask {
                await session.preparePresentation(active: true, mode: .view)
                await session.setLowBandwidthMode(true)
                await session.setViewerTheme(.init(appearance: .dark, foreground: "#ffffff", background: "#000000"))
                try await session.start(size: .default)
                var displays = [Data]()
                var resets = 0
                var ready = 0
                for await event in session.events {
                    if case .reset = event { resets += 1 }
                    if case .output(let data) = event { displays.append(data) }
                    if event == .status(nil) { ready += 1 }
                    if displays.count == 3 && ready == 2 { break }
                }
                #expect(displays == ["abc", "abc", "abcabc"].map { Data($0.utf8) })
                #expect(resets == 1)
                var iterator = acks.makeAsyncIterator()
                _ = await iterator.next()
                try Task.checkCancellation()
                await session.setActive(false)
                await session.requestRepaint()
                await session.setActive(true)
                _ = await iterator.next()
                try Task.checkCancellation()
                var replay = [Data]()
                for await event in session.events {
                    if case .output(let data) = event { replay.append(data) }
                    if replay.count == 2 { break }
                }
                #expect(replay == [Data("abcabcabcabc".utf8), Data("Q".utf8)])
                try await connection.enqueueBurst(session.id)
                try await session.submitPrompt("ok", asPaste: false)
                try await session.submitPrompt("multi\nline", asPaste: true)
                try await session.insertTranscript("voice")
                await session.close()
            }
            group.addTask {
                try await Task.sleep(for: .seconds(12))
                throw LoopbackWebSocket.Failure.timedOut
            }
            defer { group.cancelAll() }
            try await group.next()
            try await group.next()
        }
    }

    private static func ack(_ seq: UInt8) -> Data {
        Data([2, 6, 0, 0, 0, seq, 0, 0, 0, 42, 1, 99, 1, 116])
    }

    @Test func slowForegroundPongSurvivesAndActiveTrafficSuppressesProbes() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let origin = try #require(URL(string: "http://127.0.0.1:\(port.rawValue)"))
        let connection = try ThyraConnection(origin: origin, options: .init(heartbeat: .milliseconds(300), monitorPath: false))
        async let start = connection.connect()
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.send(ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2, default_connection_id: "c",
                                                 capabilities: .init()))
        _ = try await start
        let context = try await connection.context()
        async let probe: Void = connection.foreground()
        let ping = try await peer.receive(ThyraRPC.RpcRequest.self)
        #expect(ping.method == "bridge.ping")
        try await Task.sleep(for: .milliseconds(1200))
        try await peer.reply(ping, result: ThyraRPC.BridgePingResult(ok: true))
        await probe
        #expect(try await connection.context() == context)
        #expect(await connection.linkQuality().tier == .poor)
        for _ in 0..<10 {
            try await peer.send(ThyraRPC.HerdrEventMsg(connection_id: "c", event: "pane.changed", data: [:]))
            try await Task.sleep(for: .milliseconds(50))
        }
        await connection.foreground()
        let reply = try await connection.begin(.paneList, ThyraRPC.PaneListParams(), in: context)
        let rpc = try await peer.receive(ThyraRPC.RpcRequest.self)
        try #require(rpc.method == "pane.list")
        try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: []))
        _ = try await reply.value(ThyraRPC.PaneListResult.self)
        await connection.close()
    }
}

private extension ThyraConnection {
    // Admit a burst in one actor turn, independently of the CI scheduler.
    func enqueueBurst(_ viewer: UUID) throws {
        let scope = try context()
        let key = Input.key([.init(key: .enter, mods: 0)])
        let burst = Array(repeating: key, count: 70) + [Input.text(Data("a".utf8)), .text(Data("bc".utf8)), key]
        for item in burst {
            input(item, terminal: "t", viewer: viewer, context: scope) { error in Issue.record(error) }
        }
    }
}

private extension LoopbackWebSocket.Peer {
    func sendBinary(_ data: Data) async throws {
        let metadata = NWProtocolWebSocket.Metadata(opcode: .binary)
        let context = NWConnection.ContentContext(identifier: "terminal", metadata: [metadata])
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            connection.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { error in
                if let error { continuation.resume(throwing: error) }
                else { continuation.resume() }
            })
        }
    }
}
