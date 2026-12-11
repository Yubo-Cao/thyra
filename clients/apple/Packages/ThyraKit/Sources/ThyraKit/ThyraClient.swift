import Foundation

/// A single read-only terminal viewer. Connect, attach once, then close the socket
/// to release the view. The client only issues discovery, attach, and frame acknowledgements.
public actor ThyraClient {
    public enum Failure: Error, Equatable, Sendable {
        case invalidOrigin, disconnected, alreadyConnected, invalidHello, timedOut
        case alreadyAttached, invalidTerminal, unknownConnection, unexpectedResponse
    }

    private struct Scope: Equatable, Sendable {
        let id: String
        let generation: Int?
    }

    // Thyra server/src/rpc/bridge-handlers.ts:118–135 and server/src/connections/types.ts:22–35.
    private struct Connections: Decodable {
        struct Entry: Decodable {
            let id: String
            let generation: Int
        }
        let connections: [Entry]
    }

    private struct Pending {
        let scope: Scope?
        let continuation: CheckedContinuation<ThyraProtocol.Value, any Error>
        let timeout: Task<Void, Never>
    }

    private final class Attachment {
        let terminalID: String
        let scope: Scope
        let continuation: AsyncThrowingStream<ThyraTerminal, any Error>.Continuation
        var screen = ThyraTerminal()

        init(terminalID: String, scope: Scope, continuation: AsyncThrowingStream<ThyraTerminal, any Error>.Continuation) {
            self.terminalID = terminalID
            self.scope = scope
            self.continuation = continuation
        }
    }

    private let request: URLRequest
    private let session: URLSession
    private let onEvent: (@Sendable (ThyraProtocol.Push) -> Void)?
    private var socket: URLSessionWebSocketTask?
    private var hello: ThyraProtocol.Hello?
    private var helloTimedOut = false
    private var receiver: Task<Void, Never>?
    private var resync: Task<Void, Never>?
    private var pending: [String: Pending] = [:]
    private var attachment: Attachment?
    private var startingAttachment = false

    /// Pass the HTTP(S) origin Thyra serves, with no path or credentials.
    public init(
        origin: URL, session: URLSession = .shared, onEvent: (@Sendable (ThyraProtocol.Push) -> Void)? = nil
    ) throws {
        guard var url = URLComponents(url: origin, resolvingAgainstBaseURL: false),
              let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = url.host, !host.isEmpty, url.path.isEmpty || url.path == "/",
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil else {
            throw Failure.invalidOrigin
        }
        url.scheme = scheme
        url.host = host.lowercased()
        if url.port == (scheme == "https" ? 443 : 80) { url.port = nil }
        url.path = ""
        guard let originHeader = url.string else { throw Failure.invalidOrigin }
        // Thyra web/src/api.ts:374–386. Keep the nonce stable for this viewer.
        url.scheme = scheme == "https" ? "wss" : "ws"
        url.path = "/ws"
        url.queryItems = [.init(name: "client_session", value: UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())]
        guard let websocketURL = url.url else { throw Failure.invalidOrigin }
        var request = URLRequest(url: websocketURL)
        request.setValue(originHeader, forHTTPHeaderField: "Origin")
        self.request = request
        self.session = session
        self.onEvent = onEvent
    }

    deinit {
        socket?.cancel(with: .goingAway, reason: nil)
    }

    public func connect() async throws -> ThyraProtocol.Hello {
        guard socket == nil else { throw Failure.alreadyConnected }
        let socket = session.webSocketTask(with: request)
        self.socket = socket
        helloTimedOut = false
        socket.resume()
        let deadline = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(10)) } catch { return }
            await self?.expireHello(on: socket)
        }
        defer { deadline.cancel() }
        do {
            let message = try await withTaskCancellationHandler {
                try await socket.receive()
            } onCancel: {
                socket.cancel(with: .goingAway, reason: nil)
            }
            try Task.checkCancellation()
            guard self.socket === socket else { throw Failure.disconnected }
            guard !helloTimedOut else { throw Failure.timedOut }
            let hello = try JSONDecoder().decode(ThyraProtocol.Hello.self, from: Self.data(message))
            guard hello.hello, hello.bridge_protocol_version == 2, !hello.default_connection_id.isEmpty else {
                throw Failure.invalidHello
            }
            self.hello = hello
            receiver = Task { [weak self] in
                do {
                    while !Task.isCancelled {
                        let message = try await socket.receive()
                        guard let self else { return }
                        try await self.receive(Self.data(message), from: socket)
                    }
                } catch {
                    await self?.finish(socket, error: error)
                }
            }
            return hello
        } catch {
            let failure = self.socket === socket && helloTimedOut ? Failure.timedOut : error
            finish(socket, error: failure)
            throw failure
        }
    }

    /// Checks the bridge connection without touching terminal state.
    public func ping() async throws {
        _ = try await call("bridge.ping", params: [String: String]())
    }

    /// The viewport is a fallback for opening a new shared stream. An existing
    /// stream keeps its geometry; this client sends no claim, focus, input or resize.
    public func attach(
        terminalID: String, connectionID: String? = nil, columns: Int, rows: Int
    ) async throws -> AsyncThrowingStream<ThyraTerminal, any Error> {
        guard let hello, let socket else { throw Failure.disconnected }
        guard !startingAttachment, attachment == nil else { throw Failure.alreadyAttached }
        guard !terminalID.isEmpty, (1...1000).contains(columns), (1...1000).contains(rows) else {
            throw Failure.invalidTerminal
        }
        startingAttachment = true
        let id = connectionID ?? hello.default_connection_id
        do {
            let generation: Int?
            if hello.supports("connection_runtime_generation") {
                let result = try await call("connections.list", params: [String: String]())
                let list = try JSONDecoder().decode(Connections.self, from: JSONEncoder().encode(result))
                guard let entry = list.connections.first(where: { $0.id == id }) else {
                    throw Failure.unknownConnection
                }
                generation = entry.generation
            } else {
                generation = nil
            }
            guard self.socket === socket else { throw Failure.disconnected }
            let scope = Scope(id: id, generation: generation)
            let (stream, continuation) = AsyncThrowingStream<ThyraTerminal, any Error>.makeStream(
                bufferingPolicy: .bufferingNewest(1)
            )
            continuation.onTermination = { [weak self] _ in
                Task { await self?.finish(socket, error: Failure.disconnected) }
            }
            // Replayed frames may arrive before the attach response.
            attachment = Attachment(terminalID: terminalID, scope: scope, continuation: continuation)
            let params = ThyraProtocol.Attach(terminal_id: terminalID, cols: columns, rows: rows)
            let result = try await call("terminal.attach", params: params, scope: scope)
            guard self.socket === socket else { throw Failure.disconnected }
            guard case .object(let reply) = result, reply["ok"] == .bool(true) else {
                throw Failure.unexpectedResponse
            }
            startingAttachment = false
            return stream
        } catch {
            // A cancelled or failed attach may already have allocated a viewer on the server.
            finish(socket, error: error)
            throw error
        }
    }

    public func close() {
        if let socket { finish(socket, error: nil) }
    }

    private func expireHello(on socket: URLSessionWebSocketTask) {
        guard self.socket === socket, hello == nil else { return }
        // Cancel the outstanding receive, letting connect handle the failure.
        helloTimedOut = true
        socket.cancel(with: .goingAway, reason: nil)
    }

    private func finish(_ socket: URLSessionWebSocketTask, error: (any Error)?) {
        guard self.socket === socket else { return }
        self.socket = nil
        hello = nil
        receiver?.cancel()
        receiver = nil
        resync?.cancel()
        resync = nil
        let continuation = attachment?.continuation
        attachment = nil
        startingAttachment = false
        continuation?.finish(throwing: error)
        socket.cancel(with: .goingAway, reason: nil)
        for id in Array(pending.keys) {
            complete(id, with: .failure(error ?? Failure.disconnected))
        }
    }

    private func call<Params: Codable & Sendable>(
        _ method: String, params: Params, scope: Scope? = nil, timeout: Duration = .seconds(10)
    ) async throws -> ThyraProtocol.Value {
        try Task.checkCancellation()
        guard let socket, hello != nil else { throw Failure.disconnected }
        let id = UUID().uuidString
        let request = ThyraProtocol.Request(
            id: id, method: method, params: params, connectionID: scope?.id, generation: scope?.generation
        )
        let message = try Self.message(request)
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                if Task.isCancelled {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                let deadline = Task { [weak self] in
                    do { try await Task.sleep(for: timeout) } catch { return }
                    await self?.complete(id, with: .failure(Failure.timedOut))
                }
                pending[id] = Pending(scope: scope, continuation: continuation, timeout: deadline)
                Task { [weak self] in
                    await self?.sendPending(id, message: message, on: socket)
                }
            }
        } onCancel: {
            Task { await self.complete(id, with: .failure(CancellationError())) }
        }
    }

    private func sendPending(_ id: String, message: URLSessionWebSocketTask.Message, on socket: URLSessionWebSocketTask) async {
        guard self.socket === socket, pending[id] != nil else { return }
        do { try await socket.send(message) }
        catch { finish(socket, error: error) }
    }

    private func complete(_ id: String, with result: Result<ThyraProtocol.Value, any Error>) {
        guard let entry = pending.removeValue(forKey: id) else { return }
        entry.timeout.cancel()
        entry.continuation.resume(with: result)
    }

    private func receive(_ data: Data, from socket: URLSessionWebSocketTask) async throws {
        guard self.socket === socket, let hello else { return }
        let decoder = JSONDecoder()
        if let response = try? decoder.decode(ThyraProtocol.Response.self, from: data),
           let entry = pending[response.id] {
            let scopeMatches = response.connection_id == entry.scope?.id &&
                (entry.scope?.generation == nil || response.connection_generation == entry.scope?.generation)
            if let error = response.error, scopeMatches {
                complete(response.id, with: .failure(error))
            } else if let result = response.result, scopeMatches {
                complete(response.id, with: .success(result))
            } else {
                complete(response.id, with: .failure(Failure.unexpectedResponse))
            }
            return
        }
        guard let push = try? decoder.decode(ThyraProtocol.Push.self, from: data) else { return }
        if push.event != nil { onEvent?(push) }
        guard let attachment, let frame = push.terminal,
              frame.terminal_id == attachment.terminalID, push.connection_id == attachment.scope.id,
              attachment.scope.generation == nil || push.connection_generation == attachment.scope.generation else { return }
        let scope = attachment.scope
        switch attachment.screen.apply(frame) {
        case .ignored:
            break
        case .requestFullFrame:
            // Thyra web/src/terminalFrameDecoder.ts:95–134: retry on a quiet pane too.
            resync = Task { [weak self] in
                while !Task.isCancelled {
                    let next = ContinuousClock.now + .seconds(2)
                    try? await self?.requestResync(terminalID: frame.terminal_id, scope: scope, on: socket)
                    do { try await ContinuousClock().sleep(until: next) } catch { return }
                }
            }
        case .applied(let sequence):
            resync?.cancel()
            resync = nil
            let ack = ThyraProtocol.FrameAck(terminalID: frame.terminal_id, sequence: sequence)
            if hello.supports("terminal_frame_ack_notify") {
                let request = ThyraProtocol.Request(
                    id: nil, method: "terminal.frame_ack", params: ack,
                    connectionID: scope.id, generation: scope.generation
                )
                try await socket.send(Self.message(request))
            } else {
                Task { [weak self] in
                    try? await self?.acknowledge(ack, scope: scope, on: socket)
                }
            }
            attachment.continuation.yield(attachment.screen)
        }
    }

    private func requestResync(terminalID: String, scope: Scope, on socket: URLSessionWebSocketTask) async throws {
        guard attachment?.screen.awaitingFullFrame == true else { return }
        try await acknowledge(.init(resyncTerminalID: terminalID), scope: scope, on: socket)
    }

    private func acknowledge(
        _ ack: ThyraProtocol.FrameAck, scope: Scope, on socket: URLSessionWebSocketTask
    ) async throws {
        guard self.socket === socket else { return }
        _ = try await call("terminal.frame_ack", params: ack, scope: scope, timeout: .seconds(2))
    }

    private static func message(_ request: some Encodable) throws -> URLSessionWebSocketTask.Message {
        .string(String(decoding: try JSONEncoder().encode(request), as: UTF8.self))
    }

    private static func data(_ message: URLSessionWebSocketTask.Message) throws -> Data {
        switch message {
        case .string(let text): Data(text.utf8)
        case .data(let data): data
        @unknown default: throw Failure.unexpectedResponse
        }
    }
}
