import Foundation

struct VoiceError: LocalizedError {
    let errorDescription: String?
    let retryable: Bool
    init(_ message: String, retryable: Bool = false) {
        errorDescription = message
        self.retryable = retryable
    }
}

public struct VoiceCapabilities: Sendable, Decodable, Equatable {
    public let available: Bool
    public let encodings: [String]?
    public let gzip: Bool?
}

/// A session creates short-lived ThyraVoice values; keep status single-flight
/// across those values, but never share a warmup across authenticated sockets.
struct VoiceStatusCache: Sendable {
    actor Entry<Value: Sendable> {
        private var cached: (value: Value, expires: ContinuousClock.Instant)?
        private var loading: Task<Value, any Error>?

        func value(_ fetch: @escaping @Sendable () async throws -> Value) async throws -> Value {
            if let cached, cached.expires > .now { return cached.value }
            if let loading { return try await loading.value }
            let task = Task { try await fetch() }
            loading = task
            defer { loading = nil }
            let result = try await task.value
            cached = (result, .now + .seconds(60))
            return result
        }
    }
    let remote = Entry<ThyraRPC.RemoteMicStatus>()
    let provider = Entry<VoiceCapabilities>()
}

/// Use the bridge channel when negotiated, or a dedicated authenticated mic socket.
/// Scope every request to the authenticated upgrade that displayed this pane.
public struct ThyraVoice: Sendable {
    public enum Mode: Sendable { case microphone, dictate }
    public typealias Samples = AsyncThrowingStream<[Float], any Error>
    public typealias Capture = @MainActor @Sendable () throws -> Samples

    let network: URLSession
    let upgrade: URLRequest
    let connection: String
    let terminal: String

    typealias Status = ThyraRPC.RemoteMicStatus
    var cache = VoiceStatusCache()
    var bridge: (ThyraConnection, ThyraConnection.Context)?
    var multiplex = false
    var onRecord: (@Sendable () async -> Void)?
    private(set) var trace: @Sendable (StaticString) -> Void = { _ in }

    public func tracing(_ handler: @escaping @Sendable (StaticString) -> Void) -> Self {
        var copy = self
        copy.trace = handler
        return copy
    }

    typealias Message = ThyraRPC.RemoteMicServerMessage

    func request(_ path: String, dictate: Bool = false, prepare: Bool = false) throws -> URLRequest {
        guard let url = upgrade.url, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else { throw ThyraClient.Failure.invalidOrigin }
        parts.path = path
        parts.query = nil
        if path == "/ws/mic" || prepare {
            var items = [URLQueryItem(name: "connection_id", value: connection),
                         URLQueryItem(name: "terminal_id", value: terminal)]
            if dictate { items.append(.init(name: "mode", value: "dictate")) }
            parts.queryItems = items
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        }
        if path != "/ws/mic" {
            parts.scheme = parts.scheme == "wss" ? "https" : "http"
        }
        guard let target = parts.url else { throw ThyraClient.Failure.invalidOrigin }
        var request = URLRequest(url: target, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        if prepare { request.httpMethod = "POST" }
        request.httpShouldHandleCookies = false
        for field in ["Origin", "Cookie"] {
            request.setValue(upgrade.value(forHTTPHeaderField: field), forHTTPHeaderField: field)
        }
        return request
    }

    private func response<T: Decodable & Sendable>(_ request: URLRequest) async throws -> T {
        let (data, response) = try await network.data(for: request)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            throw VoiceError("The server could not handle this voice request.",
                             retryable: status == 408 || status == 429 || status >= 500)
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    private func remoteStatus() async throws -> Status {
        try await cache.remote.value { try await response(request("/api/remote-mic")) }
    }

    public func serverVoiceCapabilities() async -> VoiceCapabilities? {
        try? await cache.provider.value { try await response(request("/api/voice/status")) }
    }

    public func warm() async {
        async let remote = try? remoteStatus()
        async let provider = serverVoiceCapabilities()
        _ = await (remote, provider)
    }

    /// Finish the sample stream to stop normally. Cancelling the task discards the take.
    public func record(_ mode: Mode, capture: @escaping Capture) async throws -> String? {
        let status = try? await remoteStatus()
        try Task.checkCancellation()
        if mode == .dictate, status?.available != true || status?.dictation != true {
            guard let provider = await serverVoiceCapabilities(), provider.available else {
                throw VoiceError("Server transcription is unavailable. Try keyboard dictation.")
            }
            await onRecord?()
            return try await upload(capture, encodings: provider.encodings ?? ["wav"], gzip: provider.gzip == true)
        }
        guard status?.available == true else { throw VoiceError(status?.reason ?? "Host microphone unavailable.") }
        guard mode == .dictate || status?.connections?.contains(connection) == true else {
            throw VoiceError("This pane runs on another host. Use Dictate to Pane.")
        }
        return try await stream(mode, capture: capture)
    }

    private func upload(_ capture: Capture, encodings: [String], gzip: Bool) async throws -> String {
        var audio = VoiceAudio()
        var pcm = Data()
        for try await samples in try await capture() {
            for frame in audio.push(samples) { pcm.append(frame) }
            guard pcm.count <= VoiceAudio.maxBytes else { throw VoiceError("The five-minute recording limit was reached.") }
        }
        try Task.checkCancellation()
        pcm.append(audio.flush())
        return try await uploadAudio(pcm: pcm, preferredEncodings: encodings, allowGzip: gzip)
    }

    @concurrent public func uploadAudio(pcm: Data, preferredEncodings: [String]? = nil, allowGzip: Bool? = nil) async throws -> String {
        struct Transcript: Decodable, Sendable { let text: String }
        try Task.checkCancellation()
        guard !pcm.isEmpty, pcm.count.isMultiple(of: 2), pcm.count <= VoiceAudio.maxBytes else {
            throw VoiceError("Record up to five minutes of audio.")
        }
        let encodings: [String]
        let useGzip: Bool
        if let preferredEncodings {
            encodings = preferredEncodings
            useGzip = allowGzip ?? false
        } else {
            let capabilities = await serverVoiceCapabilities()
            if capabilities?.available == false { throw VoiceError("Server transcription is unavailable.") }
            encodings = capabilities?.encodings ?? ["wav"]
            useGzip = allowGzip ?? (capabilities?.gzip == true)
        }
        try Task.checkCancellation()
        let trimmed = VoiceAudio.trimSilence(pcm: pcm)
        let compact = encodings.contains("adpcm")
        let encodedBody = compact ? try VoiceAudio.adpcm(trimmed) : try VoiceAudio.wav(trimmed)
        var post = try request("/api/voice/transcribe")
        post.httpMethod = "POST"
        if useGzip, let gzipped = BinaryTerminalCodec.gzipIfSmaller(encodedBody) {
            post.httpBody = gzipped
            post.setValue("gzip", forHTTPHeaderField: "Content-Encoding")
        } else {
            post.httpBody = encodedBody
        }
        post.setValue(compact ? "audio/x-thyra-adpcm" : "audio/wav", forHTTPHeaderField: "Content-Type")
        post.timeoutInterval = 90
        try Task.checkCancellation()
        let result: Transcript = try await response(post)
        return result.text
    }

    public func mode(agent: String?) async throws -> (mode: Mode, prepare: Bool) {
        // The existing app's warm path asks for a route before preparing a pane.
        Task { _ = await serverVoiceCapabilities() }
        let status = try await remoteStatus()
        return (try Self.route(status, connection: connection, agent: agent), status.prepare == true)
    }

    static func route(_ status: Status, connection: String, agent: String?) throws -> Mode {
        guard status.available else { throw VoiceError(status.reason ?? "Host microphone unavailable.") }
        var name = (agent ?? "").lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        if name.hasSuffix(".exe") { name.removeLast(4) }
        name = name.split { $0 == "_" || $0.isWhitespace }.joined(separator: "-")
        if status.connections?.contains(connection) == true && ["claude", "claude-code"].contains(name) {
            return .microphone
        }
        guard status.dictation == true else { throw VoiceError("Host dictation is unavailable for this pane.") }
        return .dictate
    }

    public func prepare(_ mode: Mode) async {
        guard let post = try? request("/api/remote-mic", dictate: mode == .dictate, prepare: true) else { return }
        trace("mic.prepare")
        if let (_, response) = try? await network.data(for: post),
           let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) {
            trace("mic.prepare.ack")
        } else { trace("mic.prepare.failed") }
    }

    public func pressVoiceKey() async throws {
        try await pressVoiceKey(enqueued: {})
    }

    public func pressVoiceKey(enqueued: @escaping @Sendable () -> Void) async throws {
        guard let (client, scope) = bridge else { throw ThyraClient.Failure.disconnected }
        try await client.voiceKey(terminal, in: scope, enqueued: enqueued)
    }

    /// The caller has checked status and warmed this pane. For dictation, signal
    /// stop separately so audio still reaches the source until the reply.
    public func stream(_ mode: Mode, stop: AsyncStream<Void>? = nil, capture: @escaping Capture) async throws -> String? {
        try await stream(mode, stop: stop, source: capture, drained: {})
    }

    /// A source can already be capturing before the channel grant. Drain its
    /// buffered PCM before releasing the voice key or requesting transcription.
    public func stream(_ mode: Mode, stop: AsyncStream<Void>? = nil,
                       source: @escaping @MainActor @Sendable () async throws -> Samples,
                       drained: @escaping @MainActor @Sendable () async throws -> Void) async throws -> String? {
        await onRecord?()
        trace("mic.open")
        let channel: MicChannel
        if multiplex, let (client, scope) = bridge {
            channel = try await client.micChannel(terminal, dictate: mode == .dictate, in: scope)
            trace("mic.grant.ack")
        } else {
            let socket = network.webSocketTask(with: try request("/ws/mic", dictate: mode == .dictate))
            channel = .standalone(socket)
        }
        defer { channel.close(); trace("mic.close") }
        try await channel.send(.start, Data())
        trace(multiplex ? "mic.channel.start" : "mic.socket.start")
        return try await withThrowingTaskGroup(of: String?.self) { group in
            defer { group.cancelAll() }
            group.addTask {
                try await Task.sleep(for: .seconds(mode == .dictate ? 45 : 8))
                throw VoiceError("The host microphone did not start in time.")
            }
            group.addTask {
                guard case .micReady = try await Self.receive(channel) else { throw VoiceError("Host microphone not ready.") }
                return nil
            }
            _ = try await group.next()
            group.cancelAll()
            trace("mic.ready")
            let samples = try await source()
            return try await pump(channel, mode: mode, stop: stop, samples: samples, drained: drained)
        }
    }

    private func pump(_ channel: MicChannel, mode: Mode, stop: AsyncStream<Void>?,
                      samples: Samples, drained: @escaping @MainActor @Sendable () async throws -> Void) async throws -> String? {
        try Task.checkCancellation()
        let tier = await bridge?.0.linkQuality().tier
        let frameBytes = VoiceAudio.frameBytes * ((tier == .degraded || tier == .poor) ? 4 : 1)
        return try await withThrowingTaskGroup(of: String?.self) { group in
            defer { group.cancelAll() }
            group.addTask {
                let message = try await Self.receive(channel)
                guard mode == .dictate, case .micTranscript(let transcript) = message else {
                    throw VoiceError("Unexpected host microphone response.")
                }
                return transcript.text
            }
            if mode == .dictate, let stop {
                group.addTask {
                    for await _ in stop { break }
                    return try await Self.requestTranscript(channel)
                }
            }
            group.addTask {
                var audio = VoiceAudio()
                var first = true
                var pacer = VoicePacer()
                var packet = Data(capacity: frameBytes)
                for try await block in samples {
                    for frame in audio.push(block) {
                        try Task.checkCancellation()
                        if let deadline = pacer.admit(at: .now) {
                            try await ContinuousClock().sleep(until: deadline)
                        }
                        packet.append(frame)
                        guard packet.count >= frameBytes else { continue }
                        try await channel.send(.audio, packet)
                        packet.removeAll(keepingCapacity: true)
                        if first { trace("mic.packet"); first = false }
                    }
                }
                try Task.checkCancellation()
                packet.append(audio.flush())
                if !packet.isEmpty {
                    try await channel.send(.audio, packet)
                    if first { trace("mic.packet") }
                }
                if let deadline = pacer.playedThrough { try await ContinuousClock().sleep(until: deadline) }
                try await drained()
                if mode == .microphone { return nil }
                return try await Self.requestTranscript(channel)
            }
            return try await group.next() ?? nil
        }
    }

    private static func requestTranscript(_ channel: MicChannel) async throws -> String? {
        try Task.checkCancellation()
        try await channel.send(.stop, Data())
        try await Task.sleep(for: .seconds(30))
        throw ThyraClient.Failure.timedOut
    }

    private static func receive(_ channel: MicChannel) async throws -> Message {
        var messages = channel.events.makeAsyncIterator()
        guard let text = try await messages.next() else { throw ThyraClient.Failure.disconnected }
        let message = try JSONDecoder().decode(Message.self, from: Data(text.utf8))
        if case .micError(let error) = message { throw VoiceError(error.message) }
        return message
    }
}
