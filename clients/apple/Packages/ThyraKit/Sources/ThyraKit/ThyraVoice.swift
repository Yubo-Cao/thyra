import Foundation

struct VoiceError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

/// The mic has its own binary socket, separate from the terminal JSON-RPC stream.
/// Scope every request to the authenticated upgrade that displayed this pane.
public struct ThyraVoice: Sendable {
    public enum Mode: Sendable { case microphone, dictate }
    public typealias Samples = AsyncThrowingStream<[Float], any Error>
    public typealias Capture = @MainActor @Sendable () throws -> Samples

    let network: URLSession
    let upgrade: URLRequest
    let connection: String
    let terminal: String

    struct Status: Decodable {
        let available: Bool
        let connections: [String]?
        let dictation: Bool?
        let reason: String?
    }

    enum Message: Decodable, Equatable {
        case ready, transcript(String), failure(String)
        private enum Keys: CodingKey { case type, source, text, message }
        init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: Keys.self)
            switch try values.decode(String.self, forKey: .type) {
            case "ready":
                _ = try values.decode(String.self, forKey: .source)
                self = .ready
            case "transcript": self = .transcript(try values.decode(String.self, forKey: .text))
            case "error": self = .failure(try values.decode(String.self, forKey: .message))
            default: throw VoiceError("Unexpected host microphone response.")
            }
        }
    }

    func request(_ path: String, dictate: Bool = false) throws -> URLRequest {
        guard let url = upgrade.url, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else { throw ThyraClient.Failure.invalidOrigin }
        parts.path = path
        parts.query = nil
        if path == "/ws/mic" {
            var items = [URLQueryItem(name: "connection_id", value: connection),
                         URLQueryItem(name: "terminal_id", value: terminal)]
            if dictate { items.append(.init(name: "mode", value: "dictate")) }
            parts.queryItems = items
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        } else {
            parts.scheme = parts.scheme == "wss" ? "https" : "http"
        }
        guard let target = parts.url else { throw ThyraClient.Failure.invalidOrigin }
        var request = URLRequest(url: target, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        request.httpShouldHandleCookies = false
        for field in ["Origin", "Cookie"] {
            request.setValue(upgrade.value(forHTTPHeaderField: field), forHTTPHeaderField: field)
        }
        return request
    }

    private func response<T: Decodable>(_ request: URLRequest) async throws -> T {
        let (data, response) = try await network.data(for: request)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            throw VoiceError("The server could not handle this voice request.")
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    /// Finish the sample stream to stop normally. Cancelling the task discards the take.
    public func record(_ mode: Mode, capture: @escaping Capture) async throws -> String? {
        let status: Status? = try? await response(request("/api/remote-mic"))
        try Task.checkCancellation()
        if mode == .dictate, status?.available != true || status?.dictation != true {
            let provider: Status = try await response(request("/api/voice/status"))
            guard provider.available else { throw VoiceError("Server transcription is unavailable. Try keyboard dictation.") }
            return try await upload(capture)
        }
        guard status?.available == true else { throw VoiceError(status?.reason ?? "Host microphone unavailable.") }
        guard mode == .dictate || status?.connections?.contains(connection) == true else {
            throw VoiceError("This pane runs on another host. Use Dictate to Pane.")
        }
        return try await stream(mode, capture: capture)
    }

    private func upload(_ capture: Capture) async throws -> String {
        struct Transcript: Decodable { let text: String }
        var audio = VoiceAudio()
        var pcm = Data()
        for try await samples in try await capture() {
            for frame in audio.push(samples) { pcm.append(frame) }
            guard pcm.count <= VoiceAudio.maxBytes else { throw VoiceError("The five-minute recording limit was reached.") }
        }
        try Task.checkCancellation()
        pcm.append(audio.flush())
        var post = try request("/api/voice/transcribe")
        post.httpMethod = "POST"
        post.httpBody = try VoiceAudio.wav(pcm)
        post.setValue("audio/wav", forHTTPHeaderField: "Content-Type")
        post.timeoutInterval = 90
        let result: Transcript = try await response(post)
        return result.text
    }

    func stream(_ mode: Mode, capture: @escaping Capture) async throws -> String? {
        let socket = network.webSocketTask(with: try request("/ws/mic", dictate: mode == .dictate))
        socket.maximumMessageSize = 512 * 1024
        socket.resume()
        defer { socket.cancel(with: .normalClosure, reason: nil) }
        return try await withTaskCancellationHandler {
            try await withThrowingTaskGroup(of: String?.self) { group in
                defer {
                    group.cancelAll()
                    socket.cancel(with: .normalClosure, reason: nil)
                }
                let watchdog = Task {
                    try await Task.sleep(for: .seconds(40))
                    socket.cancel(with: .goingAway, reason: nil)
                }
                defer { watchdog.cancel() }
                guard try await Self.receive(socket) == .ready else { throw VoiceError("Host microphone not ready.") }
                watchdog.cancel()
                try Task.checkCancellation()
                let samples = try await capture()
                group.addTask {
                    let message = try await Self.receive(socket)
                    guard mode == .dictate, case .transcript(let text) = message else {
                        throw VoiceError("Unexpected host microphone response.")
                    }
                    return text
                }
                group.addTask {
                    var audio = VoiceAudio()
                    for try await block in samples {
                        for frame in audio.push(block) { try await socket.send(.data(frame)) }
                    }
                    try Task.checkCancellation()
                    let tail = audio.flush()
                    if !tail.isEmpty { try await socket.send(.data(tail)) }
                    if mode == .microphone {
                        // Let the host play its queued audio before removing the virtual device.
                        try await Task.sleep(for: .milliseconds(500))
                        return nil
                    }
                    try await socket.send(.string(#"{"type":"stop"}"#))
                    // PipeWire continues to receive paced silence while the host transcribes.
                    try await Task.sleep(for: .seconds(30))
                    throw ThyraClient.Failure.timedOut
                }
                return try await group.next() ?? nil
            }
        } onCancel: { socket.cancel(with: .goingAway, reason: nil) }
    }

    private static func receive(_ socket: URLSessionWebSocketTask) async throws -> Message {
        guard case .string(let text) = try await socket.receive() else { throw VoiceError("Invalid microphone reply.") }
        let message = try JSONDecoder().decode(Message.self, from: Data(text.utf8))
        if case .failure(let reason) = message { throw VoiceError(reason) }
        return message
    }
}
