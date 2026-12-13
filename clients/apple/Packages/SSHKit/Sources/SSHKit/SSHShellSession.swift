import Foundation
import NIOCore
@preconcurrency import NIOSSH
import SessionKit
import Synchronization

/// SessionKit gives each session one finite event stream. An explicit reconnect creates a fresh session.
public actor SSHShellSession: TerminalSession {
    public nonisolated let id = UUID()
    public nonisolated let descriptor: SessionDescriptor
    public nonisolated let events: AsyncStream<SessionEvent>
    private let sink: SessionOutput
    private let source: any SSHProfileSource
    private let keys: KeyStore
    public let tunnels: SSHTunnels
    private let knownHosts: KnownHosts
    private var started = false
    private var connection: SSHConnection?
    private var terminal: (any Channel)?
    private var connecting: Task<SSHConnection, Error>?
    private var latestSize = TerminalSize.default

    public init(
        descriptor: SessionDescriptor, source: any SSHProfileSource,
        keys: KeyStore = .shared, knownHosts: KnownHosts = .shared
    ) {
        self.descriptor = descriptor
        self.tunnels = SSHTunnels(source: source, keys: keys, knownHosts: knownHosts)
        self.source = source
        self.keys = keys
        self.knownHosts = knownHosts
        (events, sink) = SessionOutput.make()
    }

    public func start(size: TerminalSize) async throws {
        guard !started, !sink.finished else { throw SSHError.configuration("Session already started or closed") }
        started = true
        latestSize = size
        do {
            guard let profileID = descriptor.profileID else { throw SSHError.unknownProfile }
            sink.emit(.status("Connecting..."))
            let task = Task { [source, keys, knownHosts] in
                try await SSHConnection.connect(
                    profileID: profileID, source: source, keys: keys, knownHosts: knownHosts)
            }
            connecting = task
            defer { connecting = nil }
            let ssh = try await withTaskCancellationHandler {
                try await task.value
            } onCancel: {
                task.cancel()
            }
            guard !sink.finished else {
                await ssh.close()
                throw CancellationError()
            }
            connection = ssh
            var forwardingErrors: [String] = []
            for forward in ssh.profile.localForwards {
                do { _ = try await tunnels.listen(forward, over: ssh, ownsConnection: false) } catch {
                    forwardingErrors.append(
                        "Forward to \(forward.remoteHost):\(forward.remotePort) failed: \(error.localizedDescription)")
                }
            }
            let initialSize = latestSize
            sink.emit(.status(forwardingErrors.isEmpty ? nil : forwardingErrors.joined(separator: "\n")))
            let channel = try await ssh.commandChannel(
                command: descriptor.target ?? ssh.profile.startupCommand,
                size: initialSize, environment: ssh.profile.environment, sink: sink)
            terminal = channel
            channel.closeFuture.whenComplete { _ in Task { await ssh.close() } }
            if latestSize != initialSize { await resize(latestSize) }
        } catch {
            sink.finish(code: nil, reason: error.localizedDescription)
            await connection?.close()
            throw error
        }
    }

    public func reconnect(size: TerminalSize) async throws -> SSHShellSession {
        await close()
        let next = SSHShellSession(descriptor: descriptor, source: source, keys: keys, knownHosts: knownHosts)
        try await next.start(size: size)
        return next
    }

    public func send(_ data: Data) async {
        guard let terminal, !sink.finished, !data.isEmpty else { return }
        do {
            try await terminal.writeAndFlush(SSHChannelData(type: .channel, data: .byteBuffer(.init(bytes: data))))
        } catch {
            sink.finish(code: nil, reason: error.localizedDescription)
            await close()
        }
    }

    public func resize(_ size: TerminalSize) async {
        latestSize = size
        guard let terminal, !sink.finished else { return }
        let s = size.wireSize
        do {
            try await terminal.triggerUserOutboundEvent(
                SSHChannelRequestEvent.WindowChangeRequest(
                    terminalCharacterWidth: s.columns, terminalRowHeight: s.rows, terminalPixelWidth: s.pixelWidth,
                    terminalPixelHeight: s.pixelHeight))
        } catch {
            sink.finish(code: nil, reason: error.localizedDescription)
            await close()
        }
    }

    public func close() async {
        sink.finish(code: nil, reason: "Closed")
        connecting?.cancel()
        await connection?.close()
        terminal = nil
        connection = nil
    }
}

extension TerminalSize {
    var wireSize: TerminalSize {
        func cells(_ n: Int) -> Int { max(1, Int(UInt32(clamping: n))) }
        return .init(
            columns: cells(columns), rows: cells(rows), pixelWidth: Int(UInt32(clamping: pixelWidth)),
            pixelHeight: Int(UInt32(clamping: pixelHeight)))
    }
}

final class SessionOutput: Sendable {
    private let continuation: Mutex<AsyncStream<SessionEvent>.Continuation?>
    private init(_ continuation: AsyncStream<SessionEvent>.Continuation) { self.continuation = Mutex(continuation) }
    static func make() -> (AsyncStream<SessionEvent>, SessionOutput) {
        let (stream, continuation) = AsyncStream<SessionEvent>.makeStream()
        return (stream, SessionOutput(continuation))
    }
    var finished: Bool { continuation.withLock { $0 == nil } }
    func emit(_ event: SessionEvent) { continuation.withLock { _ = $0?.yield(event) } }
    func finish(code: Int32?, reason: String?) {
        continuation.withLock {
            $0?.yield(.exited(code: code, reason: reason))
            $0?.finish()
            $0 = nil
        }
    }
}

private final class CommandHandler: ChannelInboundHandler {
    typealias InboundIn = SSHChannelData
    let sink: SessionOutput
    var pending: EventLoopPromise<Void>?
    var code: Int32?
    var reason: String?
    init(sink: SessionOutput) { self.sink = sink }
    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        if case .byteBuffer(let bytes) = unwrapInboundIn(data).data {
            sink.emit(.output(Data(bytes.readableBytesView)))
        }
    }
    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        switch event {
        case let status as SSHChannelRequestEvent.ExitStatus: code = Int32(bitPattern: UInt32(status.exitStatus))
        case let signal as SSHChannelRequestEvent.ExitSignal:
            reason = "Signal \(signal.signalName): \(signal.errorMessage)"
        case is ChannelSuccessEvent:
            pending?.succeed(())
            pending = nil
        case is ChannelFailureEvent:
            pending?.fail(SSHError.requestFailed("Server rejected SSH channel request"))
            pending = nil
        default: context.fireUserInboundEventTriggered(event)
        }
    }
    func errorCaught(context: ChannelHandlerContext, error: Error) {
        reason = error.localizedDescription
        pending?.fail(error)
        context.close(promise: nil)
    }
    func handlerRemoved(context: ChannelHandlerContext) {
        pending?.fail(ChannelError.eof)
        sink.finish(code: code, reason: reason ?? (code == nil ? "SSH channel closed" : nil))
    }
}

extension SSHConnection {
    func commandChannel(
        command: String?, size: TerminalSize?, environment: [String: String],
        sink: SessionOutput
    ) async throws -> any Channel {
        let channel = try await open { channel in
            channel.eventLoop.makeCompletedFuture {
                try channel.pipeline.syncOperations.addHandler(CommandHandler(sink: sink))
            }
        }
        func request(_ event: some Sendable) async throws {
            try await channel.eventLoop.flatSubmit { () -> EventLoopFuture<Void> in
                let handler: CommandHandler
                do { handler = try channel.pipeline.syncOperations.handler(type: CommandHandler.self) } catch {
                    return channel.eventLoop.makeFailedFuture(error)
                }
                let reply = channel.eventLoop.makePromise(of: Void.self)
                handler.pending = reply
                let deadline = channel.eventLoop.scheduleTask(in: .seconds(15)) {
                    reply.fail(SSHError.timeout("SSH channel request"))
                }
                reply.futureResult.whenComplete { _ in deadline.cancel() }
                channel.triggerUserOutboundEvent(event).cascadeFailure(to: reply)
                return reply.futureResult
            }.get()
        }
        do {
            var env = environment
            if let size {
                let s = size.wireSize
                try await request(
                    SSHChannelRequestEvent.PseudoTerminalRequest(
                        wantReply: true, term: "xterm-256color",
                        terminalCharacterWidth: s.columns, terminalRowHeight: s.rows, terminalPixelWidth: s.pixelWidth,
                        terminalPixelHeight: s.pixelHeight, terminalModes: .init([:])))
                env["COLORTERM"] = env["COLORTERM"] ?? "truecolor"
            }
            for (key, value) in env.sorted(by: { $0.key < $1.key }) {
                try await channel.triggerUserOutboundEvent(
                    SSHChannelRequestEvent.EnvironmentRequest(
                        wantReply: false,
                        name: key, value: value))
            }
            if let command {
                try await request(SSHChannelRequestEvent.ExecRequest(command: command, wantReply: true))
            } else {
                try await request(SSHChannelRequestEvent.ShellRequest(wantReply: true))
            }
            return channel
        } catch {
            channel.close(promise: nil)
            throw error
        }
    }

    /// Runs a noninteractive command and bounds the amount of output retained.
    func capture(_ command: String, limit: Int = 256 * 1024, timeout: TimeAmount = .seconds(15)) async throws -> String
    {
        let (events, sink) = SessionOutput.make()
        let child = try await commandChannel(command: command, size: nil, environment: [:], sink: sink)
        let deadline = child.eventLoop.scheduleTask(in: timeout) {
            sink.finish(code: nil, reason: "Remote command timed out")
            child.close(promise: nil)
        }
        defer {
            deadline.cancel()
            child.close(promise: nil)
        }
        return try await withTaskCancellationHandler {
            var output = Data()
            for await event in events {
                try Task.checkCancellation()
                switch event {
                case .output(let bytes):
                    guard bytes.count <= limit - output.count else {
                        throw SSHError.requestFailed("Remote output limit exceeded")
                    }
                    output.append(bytes)
                case .exited(let code, let reason):
                    guard code == 0 else {
                        throw SSHError.requestFailed(
                            reason ?? "Remote command exited \(code.map(String.init) ?? "without status")")
                    }
                    return String(decoding: output, as: UTF8.self)
                default: break
                }
            }
            throw SSHError.disconnected("SSH channel closed")
        } onCancel: {
            child.close(promise: nil)
        }
    }
}
