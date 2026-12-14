import Foundation
import Synchronization
import Testing
@testable import ThyraKit

struct CompactVoiceTests {
    private func pcm(_ samples: [Int16]) -> Data {
        samples.map(\.littleEndian).withUnsafeBytes { Data($0) }
    }

    @Test func silenceTrimmingKeepsSpeechPaddingAndQuietTakes() {
        let silence = Data(count: 16_000)
        let speech = pcm(Array(repeating: 900, count: 1600))
        let middle = speech + silence + speech
        let trimmed = VoiceAudio.trimSilence(pcm: silence + middle + silence)
        let padding = Data(count: 3840)
        #expect(trimmed == padding + middle + padding)
        #expect(VoiceAudio.trimSilence(pcm: silence) == silence)
        #expect(VoiceAudio.trimSilence(pcm: speech) == speech)
        #expect(VoiceAudio.trimSilence(pcm: silence + speech, paddingMs: 0) == speech)
    }

    @Test func matchesServerTADPFixtureAndRejectsTruncation() throws {
        let input = pcm([-1, 10, -20, 43])
        let encoded = try VoiceAudio.adpcm(input)
        #expect(encoded == Data([84, 65, 68, 80, 1, 1, 160, 0, 4, 0, 0, 0, 255, 255, 0, 0, 0xf7, 7]))
        #expect(try VoiceAudio.decodeADPCM(encoded) == input)
        #expect(try VoiceAudio.decodeADPCM(VoiceAudio.adpcm(pcm([.min]))) == pcm([.min]))
        for index in [0, 4, 5, 6, 8, 14, 15] {
            var invalid = encoded
            invalid[index] = 255
            #expect(throws: VoiceError.self) { try VoiceAudio.decodeADPCM(invalid) }
        }
        #expect(throws: VoiceError.self) { try VoiceAudio.decodeADPCM(encoded.dropLast()) }
        #expect(throws: VoiceError.self) { try VoiceAudio.adpcm(Data()) }
        #expect(throws: VoiceError.self) { try VoiceAudio.adpcm(Data([1])) }
    }

    @Test func harmonicSignalHasHighSNR() throws {
        let samples: [Int16] = (0..<32_001).map { index in
            let time = Double(index)
            return Int16(14_000 * sin(time * 0.09) + 2500 * sin(time * 0.35))
        }
        let encoded = try VoiceAudio.adpcm(pcm(samples))
        #expect(encoded.count == 16_016)
        let decoded = try VoiceAudio.decodeADPCM(encoded)
        var signal = 0.0
        var error = 0.0
        decoded.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            for (i, original) in samples.enumerated() {
                let value = Int16(littleEndian: raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self))
                let delta = Double(original) - Double(value)
                signal += Double(original) * Double(original)
                error += delta * delta
            }
        }
        #expect(10 * log10(signal / error) > 30)
    }

    @Test func warmCachesStatusAndPostsOncePerRecording() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [VoiceProtocol.self]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        let origin = try #require(URL(string: "https://voice.invalid"))
        let upgrade = try ThyraConnection.upgrade(origin: origin, cookie: "test=mock", nonce: "voice")
        let voice = ThyraVoice(network: session, upgrade: upgrade, connection: "c", terminal: "t")
        VoiceProtocol.requests.withLock { $0.removeAll() }
        await voice.warm()
        let capabilities = await voice.serverVoiceCapabilities()
        #expect(capabilities?.gzip == true && capabilities?.encodings == ["wav", "adpcm"])
        let audio = pcm([-1, 10, -20, 43])
        #expect(try await voice.uploadAudio(pcm: audio) == "transcribed")
        #expect(try await voice.uploadAudio(pcm: audio, preferredEncodings: ["wav"]) == "transcribed")
        let requests = VoiceProtocol.requests.withLock { $0 }
        #expect(requests.filter { $0.url?.path == "/api/voice/status" }.count == 1)
        let posts = requests.filter { $0.httpMethod == "POST" }
        #expect(posts.map { $0.value(forHTTPHeaderField: "Content-Type") } == ["audio/x-thyra-adpcm", "audio/wav"])
        #expect(posts.allSatisfy { $0.url?.path == "/api/voice/transcribe" && $0.timeoutInterval == 90 })
    }

    @MainActor @Test func queuesMultipleTakesAndRecoversWithoutLosingPCM() async throws {
        let calls = Mutex<[Data]>([])
        let queue = VoiceUploadQueue { data in
            let n = calls.withLock { $0.append(data); return $0.count }
            if n == 1 { throw URLError(.networkConnectionLost) }
            return String(decoding: data, as: UTF8.self)
        }
        var transcripts = [String]()
        queue.onTranscript = { transcripts.append($0) }
        let first = Data("one".utf8)
        let second = Data("two".utf8)
        let entry = queue.enqueue(pcm: first)
        queue.enqueue(pcm: second)
        let removed = queue.enqueue(pcm: Data([0]))
        #expect(entry.state == .uploading(bytes: 3))
        queue.discard(removed.id)
        try await waitForDelivery {
            if case .failed = queue.entries[0].state { return true }
            return false
        }
        queue.connectionRecovered()
        try await waitForDelivery { transcripts.count == 2 }
        #expect(transcripts == ["one", "two"])
        #expect(calls.withLock { $0 } == [first, first, second])
        #expect(queue.entries[0].state == .completed("one"))
    }

    @MainActor @Test func manualRetryOfFailedTake() async throws {
        let failing = Mutex(true)
        let queue = VoiceUploadQueue { _ in
            if failing.withLock({ $0 }) { throw VoiceError("Not available") }
            return "ok"
        }
        let entry = queue.enqueue(pcm: Data([1, 2]))
        try await waitForDelivery { queue.entries[0].state == .failed("Not available") }
        failing.withLock { $0 = false }
        queue.retry(entry.id)
        try await waitForDelivery { queue.entries[0].state == .completed("ok") }
        queue.discard(entry.id)
        #expect(queue.entries.isEmpty)
    }
}

private final class VoiceProtocol: URLProtocol, @unchecked Sendable {
    static let requests = Mutex<[URLRequest]>([])

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        Self.requests.withLock { $0.append(request) }
        guard let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        let json: String = switch url.path {
        case "/api/voice/status": #"{"available":true,"encodings":["wav","adpcm"],"gzip":true}"#
        case "/api/remote-mic": #"{"available":false}"#
        default: #"{"text":"transcribed"}"#
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(json.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}
