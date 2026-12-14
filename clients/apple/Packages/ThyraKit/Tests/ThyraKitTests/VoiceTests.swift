import Foundation
import Testing
@testable import ThyraKit

struct VoiceTests {
    @Test func pcmIsClippedLittleEndianAndIndependentOfTapSize() {
        var audio = VoiceAudio()
        #expect(audio.push([-2, -1, -0.5, 0, 0.5, 1, 2, .nan]).isEmpty)
        let frames = audio.push(Array(repeating: 0, count: 635))
        #expect(frames.map(\.count) == [320, 320, 320, 320])
        #expect(Array(frames[0].prefix(16)) == [0,128, 0,128, 0,192, 0,0, 0,64, 255,127, 255,127, 0,0])
        #expect(audio.flush() == Data(count: 6))
        #expect(audio.flush().isEmpty)
    }

    @Test func canonicalWav() throws {
        let wav = try VoiceAudio.wav(Data([1, 2]))
        #expect(Array(wav) == [
            82,73,70,70, 38,0,0,0, 87,65,86,69, 102,109,116,32, 16,0,0,0, 1,0,1,0,
            128,62,0,0, 0,125,0,0, 2,0,16,0, 100,97,116,97, 2,0,0,0, 1,2
        ])
        for count in [0, 3, VoiceAudio.maxBytes + 2] {
            #expect(throws: VoiceError.self) { try VoiceAudio.wav(Data(count: count)) }
        }
    }

    private func voice(_ origin: String) throws -> ThyraVoice {
        let req = try ThyraConnection.upgrade(origin: #require(URL(string: origin)), cookie: "test=value", nonce: "nonce")
        return ThyraVoice(network: .shared, upgrade: req, connection: "a+b", terminal: "t&1")
    }

    @Test func micRequestsUseSessionCredentialsAndSeparateQuery() throws {
        let client = try voice("https://example.org:9321")
        let req = try client.request("/ws/mic", dictate: true)
        #expect(req.url?.absoluteString == "wss://example.org:9321/ws/mic?connection_id=a%2Bb&terminal_id=t%261&mode=dictate")
        #expect(req.value(forHTTPHeaderField: "Origin") == "https://example.org:9321")
        #expect(req.value(forHTTPHeaderField: "Cookie") == "test=value")
        #expect(!req.httpShouldHandleCookies)
        #expect(try client.request("/api/remote-mic").url?.absoluteString == "https://example.org:9321/api/remote-mic")
        #expect(try client.request("/ws/mic").url?.query?.contains("dictate") == false)
    }

    @Test func rejectsMalformedOrUnknownControlFrames() throws {
        let decoder = JSONDecoder()
        for invalid in [#"{"type":"transcript"}"#, #"{"type":"ready"}"#, #"{"type":"other","source":"wrong"}"#] {
            #expect(throws: (any Error).self) { try decoder.decode(ThyraVoice.Message.self, from: Data(invalid.utf8)) }
        }
        let error = try decoder.decode(ThyraVoice.Message.self, from: Data(#"{"type":"error","message":"busy"}"#.utf8))
        guard case .micError(let failure) = error else { Issue.record("Expected mic error"); return }
        #expect(failure.message == "busy")
        let status = try decoder.decode(ThyraVoice.Status.self, from: Data(#"{"available":true,"connections":["a"],"dictation":true}"#.utf8))
        #expect(status.available && status.connections == ["a"] && status.dictation == true)
    }

    @Test func loopbackDictationWaitsForReadyThenStopsAndReturnsText() async throws {
        let server = try LoopbackWebSocket { headers in
            headers.contains { $0.name.lowercased() == "cookie" && $0.value == "test=value" }
        }
        defer { server.stop() }
        let port = try await server.start()
        let client = try voice("http://127.0.0.1:\(port)")
        async let text = client.stream(.dictate) {
            ThyraVoice.Samples { stream in
                // s16le (0x3231) is also the JSON number 12.
                stream.yield([Float(0x3231) / 32767])
                stream.finish()
            }
        }
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.send(["type": "ready", "source": "thyra_remote_mic"])
        #expect(try await peer.receive(Int.self) == 12)
        #expect(try await peer.receive([String: String].self) == ["type": "stop"])
        try await peer.send(["type": "transcript", "text": "\u{4f60}\u{597d}"])
        let result = try await text
        #expect(result == "\u{4f60}\u{597d}")
    }
}

extension VoiceTests {
    @Test func touchTimestampsDistinguishTapsFromHoldsDespiteDelayedDelivery() {
        let now = ContinuousClock.now
        var tap = VoiceHold()
        #expect(tap.handle(.down, dictate: true, now: now, touchTimestamp: 10) == .start)
        _ = tap.handle(.ready, dictate: true)
        #expect(tap.handle(.up, dictate: true, now: now + .seconds(1), touchTimestamp: 10.05) == nil)
        #expect(tap.phase == .recording)

        var hold = VoiceHold()
        #expect(hold.handle(.down, dictate: true, now: now, touchTimestamp: 11) == .start)
        _ = hold.handle(.ready, dictate: true)
        #expect(hold.handle(.up, dictate: true, now: now, touchTimestamp: 12) == .sendTail)
        #expect(hold.phase == .tail)
    }

    @Test func holdToggleAndCancellation() {
        var hold = VoiceHold()
        let start = ContinuousClock.now
        #expect(hold.handle(.down, dictate: false, now: start) == .start)
        #expect(hold.handle(.up, dictate: false, now: start + .milliseconds(299)) == nil)
        #expect(hold.phase == .starting)
        #expect(hold.handle(.ready, dictate: false) == nil)
        #expect(hold.phase == .recording)
        #expect(hold.handle(.toggle, dictate: false) == .sendTail)
        #expect(hold.handle(.toggle, dictate: false) == nil)
        #expect(hold.handle(.tailSent, dictate: false) == .releaseKey)
        #expect(hold.handle(.released, dictate: false) == .close)
        #expect(hold.handle(.reset, dictate: false) == .cancel)
        #expect(hold.handle(.down, dictate: true, now: start) == .start)
        #expect(hold.handle(.up, dictate: true, now: start + .seconds(1)) == .cancel)
        #expect(hold.handle(.ready, dictate: true) == nil)
        #expect(hold.phase == .idle)
        #expect(hold.handle(.down, dictate: true, now: start) == .start)
        _ = hold.handle(.ready, dictate: true)
        #expect(hold.handle(.up, dictate: true, now: start + .milliseconds(300)) == .sendTail)
        #expect(hold.handle(.tailSent, dictate: true) == .transcribe)
        #expect(hold.phase == .transcribing)
    }

    @Test func channelAndPrewarm() throws {
        #expect(MicChannel.packet(0x12345678, .start) == Data([0, 1, 18, 52, 86, 120]))
        #expect(MicChannel.packet(42, .audio, Data([1, 2])) == Data([0, 2, 0, 0, 0, 42, 1, 2]))
        #expect(MicChannel.packet(1, .stop)[1] == 3)
        #expect(MicChannel.packet(1, .close)[1] == 4)
        let post = try voice("https://example.org").request("/api/remote-mic", prepare: true)
        #expect(post.httpMethod == "POST")
        #expect(post.url?.absoluteString == "https://example.org/api/remote-mic?connection_id=a%2Bb&terminal_id=t%261")
        let status = ThyraVoice.Status(available: true, connections: ["host"], dictation: true)
        #expect(try ThyraVoice.route(status, connection: "host", agent: "Claude Code.exe") == .microphone)
        #expect(try ThyraVoice.route(status, connection: "host", agent: "codex") == .dictate)
        #expect(try ThyraVoice.route(status, connection: "other", agent: "claude") == .dictate)
        #expect(throws: VoiceError.self) { try ThyraVoice.route(.init(available: false), connection: "host", agent: nil) }
    }
}

extension VoiceTests {
    @Test func orderedTakeWaitsForItsOwnReadyAndKeepsTheBridgeOpen() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let origin = try #require(URL(string: "http://127.0.0.1:\(port.rawValue)"))
        let connection = try ThyraConnection(origin: origin, options: .init(monitorPath: false))
        async let handshake = connection.connect()
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.send(ThyraProtocol.Value.object([
            "hello": .bool(true), "default_connection_id": .string("local"), "bridge_protocol_version": .number(2),
            "capabilities": .object(["remote_mic_channel": .bool(true)]),
        ]))
        _ = try await handshake
        let scope = try await connection.context()
        let client = try await connection.voice(for: "t", in: scope)
        #expect(client.multiplex)
        async let result = client.stream(.microphone) {
            ThyraVoice.Samples { sink in
                sink.yield(Array(repeating: 0.5, count: 161))
                sink.finish()
            }
        }
        let grant = try await peer.receive(ThyraRPC.RpcRequest.self)
        #expect(grant.method == "terminal.remote_mic")
        #expect(grant.connection_id == "local")
        #expect(grant.params == ["mode": .string("agent"), "terminal_id": .string("t")])
        try await peer.reply(grant, result: ThyraRPC.TerminalRemoteMicResult(channel: 5))
        #expect(try await peer.bytes() == MicChannel.packet(5, .start))
        try await peer.send(ThyraRPC.ControlMessage(control: .remoteMicControl(.init(type: "remote_mic", channel: 4, code: 4100))))
        try await peer.send(ThyraRPC.ControlMessage(control: .remoteMicControl(.init(type: "remote_mic", channel: 5,
            message: #"{"type":"ready","source":"thyra_remote_mic"}"#))))
        let pcm = Data(Array(repeating: [UInt8(0), UInt8(64)], count: 160).joined())
        #expect(try await peer.bytes() == MicChannel.packet(5, .audio, pcm))
        #expect(try await peer.bytes() == MicChannel.packet(5, .audio, Data([0, 64])))
        let text = try await result
        #expect(text == nil)
        #expect(try await peer.bytes() == MicChannel.packet(5, .close))
        #expect(try await connection.context() == scope)
        await connection.close()
    }
}

extension VoiceTests {
    @Test(arguments: [true, false])
    func releaseWhileHostStartsDrainsCapturedSpeech(readyBeforeTail: Bool) {
        var hold = VoiceHold()
        let start = ContinuousClock.now
        #expect(hold.handle(.down, dictate: true, now: start) == .start)
        hold.captureBegan()
        #expect(hold.handle(.up, dictate: true, now: start + .milliseconds(310)) == .sendTail)
        let first: VoiceHold.Event = readyBeforeTail ? .ready : .tailSent
        let second: VoiceHold.Event = readyBeforeTail ? .tailSent : .ready
        #expect(hold.handle(first, dictate: true) == nil)
        #expect(hold.handle(second, dictate: true) == .transcribe)
        #expect(hold.phase == .transcribing)
        #expect(hold.handle(.reset, dictate: true) == .cancel)
        #expect(hold.handle(.ready, dictate: true) == nil)
    }

    @Test func shortToggleStillDrainsSpeechWhileWaitingForTheGrant() {
        var hold = VoiceHold()
        #expect(hold.handle(.toggle, dictate: false) == .start)
        hold.captureBegan()
        #expect(hold.handle(.toggle, dictate: false) == .sendTail)
        #expect(hold.handle(.tailSent, dictate: false) == nil)
        #expect(hold.handle(.ready, dictate: false) == .releaseKey)
        #expect(hold.handle(.released, dictate: false) == .close)
    }

    @Test func pacedAudioKeepsEarlyBlocksWithoutOverrunningHost() {
        var pacer = VoicePacer()
        let start = ContinuousClock.now
        for _ in 0..<10 { #expect(pacer.admit(at: start) == nil) }
        for frame in 1...200 {
            #expect(pacer.admit(at: start) == start + .milliseconds(frame * 10))
        }
        #expect(pacer.playedThrough == start + .milliseconds(2100))
        #expect(pacer.admit(at: start + .seconds(12)) == nil)
        #expect(pacer.playedThrough == start + .milliseconds(12010))
    }
}

extension VoiceTests {
    @Test func delayedReadyPreservesBeginningAndDrainsBeforeStop() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let client = try voice("http://127.0.0.1:\(port)")
        let (samples, sink) = ThyraVoice.Samples.makeStream()
        let (drained, done) = AsyncStream<Void>.makeStream()
        async let result = client.stream(.dictate, source: { samples }, drained: { done.yield() })
        let peer = try await server.accept()
        defer { peer.close() }
        // A complete hold finishes before ready. Each frame is a distinct
        // JSON-compatible integer pair followed by whitespace on the wire.
        for n in 10..<23 {
            sink.yield([Float(0x3030 + (n / 10) + (n % 10) * 256) / 32767] +
                       Array(repeating: Float(0x2020) / 32767, count: 159))
        }
        sink.finish()
        try await peer.send(["type": "ready", "source": "loopback"])
        for n in 10..<23 { #expect(try await peer.receive(Int.self) == n) }
        #expect(try await peer.receive([String: String].self) == ["type": "stop"])
        done.finish()
        var iterator = drained.makeAsyncIterator()
        #expect(await iterator.next() != nil)
        try await peer.send(["type": "transcript", "text": "complete"])
        let text = try await result
        #expect(text == "complete")
    }
}
