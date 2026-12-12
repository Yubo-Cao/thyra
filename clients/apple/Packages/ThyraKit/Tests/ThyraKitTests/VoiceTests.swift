import Foundation
import Testing
@testable import ThyraKit

struct VoiceTests {
    @Test func pcmIsClippedLittleEndianAndIndependentOfTapSize() {
        var audio = VoiceAudio()
        #expect(audio.push([-2, -1, -0.5, 0, 0.5, 1, 2, .nan]).isEmpty)
        let frames = audio.push(Array(repeating: 0, count: 635))
        #expect(frames.map(\.count) == [640, 640])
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
        for invalid in [#"{"type":"transcript"}"#, #"{"type":"ready"}"#, #"{"type":"other"}"#] {
            #expect(throws: (any Error).self) { try decoder.decode(ThyraVoice.Message.self, from: Data(invalid.utf8)) }
        }
        let error = try decoder.decode(ThyraVoice.Message.self, from: Data(#"{"type":"error","message":"busy"}"#.utf8))
        #expect(error == .failure("busy"))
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
