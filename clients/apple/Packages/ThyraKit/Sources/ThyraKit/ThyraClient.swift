import Foundation

/// Compatibility facade for the read-only, cell-based terminal viewer.
public actor ThyraClient {
    public enum Failure: LocalizedError, Equatable, Sendable {
        case invalidOrigin, disconnected, alreadyConnected, invalidHello, timedOut
        case alreadyAttached, invalidTerminal, unknownConnection, unexpectedResponse

        public var errorDescription: String? {
            switch self {
            case .invalidOrigin: "Invalid Thyra server origin or cookie header"
            case .disconnected: "The Thyra connection closed"
            case .alreadyConnected: "This viewer is already connected"
            case .invalidHello: "The server sent an unsupported Thyra handshake"
            case .timedOut: "The Thyra server did not reply in time"
            case .alreadyAttached: "This viewer already has a terminal"
            case .invalidTerminal: "Invalid terminal target or dimensions"
            case .unknownConnection: "The requested Thyra connection is unavailable"
            case .unexpectedResponse: "The Thyra reply did not match the request"
            }
        }
    }

    private let connection: ThyraConnection
    private let onEvent: (@Sendable (ThyraProtocol.Push) -> Void)?
    private var id = UUID()
    private var listener: Task<Void, Never>?
    private var resync: Task<Void, Never>?
    private var target: (String, ThyraConnection.Context)?
    private var screen = ThyraTerminal()
    private var output: AsyncThrowingStream<ThyraTerminal, any Error>.Continuation?

    public init(origin: URL, session: URLSession = .shared,
                onEvent: (@Sendable (ThyraProtocol.Push) -> Void)? = nil) throws {
        connection = try ThyraConnection(origin: origin, session: session)
        self.onEvent = onEvent
    }

    public func connect() async throws -> ThyraProtocol.Hello {
        guard listener == nil else { throw Failure.alreadyConnected }
        id = UUID()
        let updates = await connection.subscribe(id, frames: true)
        listener = Task { [weak self] in
            for await update in updates {
                guard let self else { return }
                await self.receive(update)
            }
        }
        do { return try await connection.connect() }
        catch { await close(); throw error }
    }

    public func ping() async throws {
        _ = try await connection.call(.bridgePing, ThyraRPC.BridgePingParams(), as: ThyraRPC.BridgePingResult.self)
    }

    public func attach(terminalID: String, connectionID: String? = nil, columns: Int, rows: Int) async throws
        -> AsyncThrowingStream<ThyraTerminal, any Error> {
        let context = try await connection.resolveContext(connectionID)
        guard target == nil else { throw Failure.alreadyAttached }
        guard !terminalID.isEmpty, (1...1000).contains(columns), (1...1000).contains(rows) else { throw Failure.invalidTerminal }
        let (stream, sink) = AsyncThrowingStream<ThyraTerminal, any Error>.makeStream(bufferingPolicy: .bufferingNewest(1))
        sink.onTermination = { [weak self] reason in
            if case .cancelled = reason { Task { await self?.close() } }
        }
        target = (terminalID, context)
        output = sink
        do {
            let params = ThyraRPC.TerminalAttachParams(terminal_id: terminalID, cols: columns, rows: rows,
                                                       preserve_size: true, frame_delta: true)
            guard try await connection.call(.terminalAttach, params, as: ThyraRPC.TerminalAttachResult.self, in: context).ok
            else { throw Failure.unexpectedResponse }
            return stream
        } catch { await close(); throw error }
    }

    private func receive(_ update: ThyraConnection.Update) async {
        switch update {
        case .offline:
            output?.finish(throwing: Failure.disconnected)
            await close()
        case .ready, .display, .quality, .binary, .invalidFrame: break
        case .push(let push):
            if push.event != nil { onEvent?(push) }
            guard let (terminal, context) = target, context.matches(push), let frame = push.terminal,
                  frame.terminal_id == terminal else { return }
            switch screen.apply(frame) {
            case .applied(let seq):
                resync?.cancel()
                resync = nil
                try? await connection.acknowledge(.init(terminalID: terminal, sequence: seq), in: context)
                output?.yield(screen)
            case .requestFullFrame:
                resync = retryFullFrame(connection, terminal: terminal, context: context)
            case .ignored: break
            }
        }
    }

    public func close() async {
        listener?.cancel()
        listener = nil
        resync?.cancel()
        resync = nil
        output?.finish()
        output = nil
        target = nil
        screen = ThyraTerminal()
        await connection.unsubscribe(id)
    }

    deinit { listener?.cancel(); resync?.cancel() }
}

func retryFullFrame(_ connection: ThyraConnection, terminal: String, context: ThyraConnection.Context) -> Task<Void, Never> {
    Task {
        var delay: Duration = .seconds(2)
        var previous: ContinuousClock.Instant?
        while !Task.isCancelled {
            let now = ContinuousClock.now
            let deadline = now + delay
            var active = false
            if let previous { active = await connection.receivingFrames(terminal, since: previous) }
            if !active, !Task.isCancelled {
                try? await connection.acknowledge(.init(resyncTerminalID: terminal), in: context)
                delay = min(.seconds(15), delay * 2)
            }
            previous = now
            do { try await ContinuousClock().sleep(until: deadline) } catch { return }
        }
    }
}
