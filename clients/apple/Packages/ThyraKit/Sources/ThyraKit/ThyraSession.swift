import Foundation
import SessionKit

public actor ThyraSession: TerminalSession {
    public nonisolated let id = UUID()
    public nonisolated let descriptor: SessionDescriptor
    public nonisolated let events: AsyncStream<SessionEvent>
    public nonisolated let prefersSemanticKeys = true

    private let output: AsyncStream<SessionEvent>.Continuation
    private let connection: ThyraConnection
    private var listener: Task<Void, Never>?
    private var attaching: Task<Void, any Error>?
    private var resync: Task<Void, Never>?
    private var context: ThyraConnection.Context?
    private var terminal: String
    private var pane: String?
    private var size = TerminalSize.default
    private var assembler = TerminalStream()
    private var started = false
    private var closed = false
    private var attached = false
    private var previouslyAttached = false
    private var retry = ThyraConnection.Retry()
    private var retryTask: Task<Void, Never>?
    private var active = true

    init(descriptor: SessionDescriptor, connection: ThyraConnection) throws {
        guard let target = descriptor.target, !target.isEmpty else { throw ThyraClient.Failure.invalidTerminal }
        self.descriptor = descriptor
        terminal = target
        self.connection = connection
        (events, output) = AsyncStream.makeStream()
    }

    deinit {
        listener?.cancel()
        retryTask?.cancel()
        resync?.cancel()
        output.finish()
        let connection = connection, terminal = terminal, context = context, id = id
        Task {
            if let context { await connection.detach(viewer: id, terminal: terminal, context: context) }
            await connection.unsubscribe(id)
        }
    }

    public func start(size: TerminalSize) async throws {
        guard !started, !closed else { throw ThyraClient.Failure.alreadyAttached }
        started = true
        self.size = size.clamped
        output.yield(.status("Connecting"))
        let updates = await connection.subscribe(id, frames: true, terminal: terminal)
        do {
            try await connection.connect()
            let context = try await connection.context()
            guard !closed else { throw CancellationError() }
            let initial = activate(context)
            listener = Task { [weak self] in
                for await update in updates {
                    guard let self else { return }
                    await self.receive(update)
                }
                if !Task.isCancelled { await self?.finish(reason: ThyraClient.Failure.disconnected.localizedDescription) }
            }
            try await initial.value
        } catch {
            await finish(reason: error.localizedDescription)
            throw error
        }
    }

    private func activate(_ next: ThyraConnection.Context) -> Task<Void, any Error> {
        if next == context, let attaching { return attaching }
        context = next
        attached = false
        retryTask?.cancel()
        resync?.cancel()
        let task = Task {
            do {
                // pane_id and terminal_id can differ, and a replacement terminal keeps its pane.
                let record = try? await connection.resolve(terminal: terminal, pane: pane, in: next)
                guard context == next, !closed else { throw CancellationError() }
                if let record {
                    if terminal != record.terminal_id { assembler = TerminalStream() }
                    pane = record.pane_id
                    terminal = record.terminal_id
                    emit(record)
                }
                await connection.routeFrames(for: id, to: terminal)
                let requested = size
                let resume = assembler.reconnect()
                try await connection.attach(viewer: id, terminal: terminal, pane: pane, size: requested,
                                            context: next, resume: resume)
                guard context == next, !closed else { throw CancellationError() }
                attached = true
                previouslyAttached = true
                retry = ThyraConnection.Retry()
                output.yield(.status(nil))
                if size != requested { await resize(size) }
                if active { await focus() }
            } catch {
                if !closed, context == next {
                    output.yield(.status(error.localizedDescription))
                    if previouslyAttached {
                        await connection.detach(viewer: id, terminal: terminal, context: next)
                        scheduleRetry(in: next)
                    }
                }
                throw error
            }
        }
        attaching = task
        return task
    }

    private func scheduleRetry(in failed: ThyraConnection.Context) {
        guard context == failed, !closed else { return }
        let delay = retry.next(initial: .seconds(1))
        retryTask = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            await self?.retryAttach(in: failed)
        }
    }

    private func retryAttach(in failed: ThyraConnection.Context) {
        guard context == failed, !closed else { return }
        attaching = nil
        _ = activate(failed)
    }

    private func receive(_ update: ThyraConnection.Update) async {
        guard !closed else { return }
        switch update {
        case .offline(let status):
            context = nil
            attached = false
            resync?.cancel()
            output.yield(.status(status))
        case .ready(let context, _):
            _ = activate(context)
        case .push(let push):
            if case .controlMessage(let message) = push {
                output.yield(.status(message.control.reason ?? message.control.type))
                return
            }
            guard let context, context.matches(push) else { return }
            switch push {
            case .frameMessage(let message) where message.terminal.terminal_id == terminal:
                switch assembler.apply(message.terminal) {
                case .output(let data, let reset, let seq):
                    resync?.cancel()
                    resync = nil
                    if reset { output.yield(.reset) }
                    if !data.isEmpty { output.yield(.output(data)) }
                    if let seq {
                        try? await connection.acknowledge(.init(terminalID: terminal, sequence: seq), in: context)
                    }
                case .resync:
                    resync = retryFullFrame(connection, terminal: terminal, context: context)
                case .ignored: break
                }
            case .closedMessage(let message) where message.terminal_closed.terminal_id == terminal:
                if let replacement = message.terminal_closed.replacement_terminal_id, replacement != terminal {
                    await connection.detach(viewer: id, terminal: terminal, context: context)
                    guard !closed, self.context == context else { return }
                    assembler = TerminalStream()
                    terminal = replacement
                    pane = message.terminal_closed.pane_id ?? pane
                    self.context = nil
                    _ = activate(context)
                } else { await finish(reason: message.terminal_closed.reason) }
            case .herdrEventMsg(let event): receive(event)
            default: break
            }
        }
    }

    private func emit(_ record: ThyraRPC.Pane) {
        output.yield(.title(record.label ?? record.terminal_title_stripped ?? record.title ?? descriptor.title))
        output.yield(.agentState(record.agent_status))
    }

    private func receive(_ event: ThyraRPC.HerdrEventMsg) {
        let target = pane ?? terminal
        switch event.name {
        case "pane.agent_status_changed":
            guard let status = try? convert(event.data, to: ThyraRPC.PaneAgentStatusChangedEvent.self),
                  status.pane_id == target else { return }
            output.yield(.agentState(status.agent_status))
            if let title = status.title { output.yield(.title(title)) }
        case "pane.agent_detected":
            guard let agent = try? convert(event.data, to: ThyraRPC.PaneAgentDetectedEvent.self),
                  agent.pane_id == target else { return }
            if let status = agent.final_status { output.yield(.agentState(status)) }
        default:
            if let value = event.data["pane"], let record = try? convert(value, to: ThyraRPC.Pane.self),
               record.pane_id == target { emit(record) }
            else if event.data["pane_id"] == .string(target) {
                if case .string(let title) = event.data["label"] ?? event.data["title"] { output.yield(.title(title)) }
            }
        }
    }

    public func send(_ data: Data) async {
        guard !data.isEmpty, let context, attached else { return }
        await connection.input(.text(.init(data: data.base64EncodedString(), terminal_id: terminal)),
                               terminal: terminal, viewer: id, context: context) { [output] in output.yield(.status($0)) }
    }

    public func send(key: SessionKit.TerminalKey) async {
        guard let context, attached else { return }
        guard let wireKey = ThyraRPC.TerminalKey(key) else {
            if key.key.count == 1, key.modifiers.subtracting(.shift).isEmpty {
                await send(Data(key.key.utf8))
            }
            return
        }
        await connection.input(.key(.init(keys: [wireKey], terminal_id: terminal)),
                               terminal: terminal, viewer: id, context: context) { [output] in output.yield(.status($0)) }
    }

    public func resize(_ size: TerminalSize) async {
        self.size = size.clamped
        guard let context, attached else { return }
        do {
            _ = try await connection.call(.terminalResize,
                ThyraRPC.TerminalResizeParams(cols: self.size.columns, rows: self.size.rows, terminal_id: terminal),
                as: ThyraRPC.TerminalResizeResult.self, in: context)
        } catch { output.yield(.status(error.localizedDescription)) }
    }

    /// Positive lines move into scrollback. Negative lines move toward the live prompt.
    public func scroll(lines: Int) async {
        guard lines != 0, let context, attached else { return }
        do {
            let params = ThyraRPC.TerminalScrollParams(direction: lines > 0 ? .up : .down,
                lines: Int(min(lines.magnitude, 1000)), source: .history, terminal_id: terminal)
            _ = try await connection.call(.terminalScroll, params, as: ThyraRPC.TerminalScrollResult.self, in: context)
        } catch { output.yield(.status(error.localizedDescription)) }
    }

    public func setActive(_ active: Bool) async {
        self.active = active
        if active { await focus() }
    }

    public func focus() async {
        guard let context, attached else { return }
        do {
            _ = try await connection.call(.terminalFocus, ThyraRPC.TerminalFocusParams(terminal_id: terminal),
                                          as: ThyraRPC.TerminalFocusResult.self, in: context)
        } catch { output.yield(.status(error.localizedDescription)) }
    }

    public func resume() async { await connection.resume() }
    public func close() async { await finish(reason: nil) }

    private func finish(reason: String?) async {
        guard !closed else { return }
        closed = true
        attached = false
        attaching?.cancel()
        retryTask?.cancel()
        resync?.cancel()
        if let context { await connection.detach(viewer: id, terminal: terminal, context: context) }
        listener?.cancel()
        await connection.unsubscribe(id)
        output.yield(.exited(code: nil, reason: reason))
        output.finish()
    }
}

private extension TerminalSize {
    var clamped: Self { Self(columns: min(1000, max(1, columns)), rows: min(1000, max(1, rows))) }
}
