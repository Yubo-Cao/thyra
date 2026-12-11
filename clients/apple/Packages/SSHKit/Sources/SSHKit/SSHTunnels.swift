import Foundation
import NIOCore
import Network
import SessionKit
import Synchronization

public enum SSHPortDiscovery {
    /// Local addresses only. ss and netstat put the peer endpoint in the following column.
    public static func parse(_ output: String) -> [Int] {
        var ports = Set<Int>()
        for row in output.split(whereSeparator: \.isNewline) {
            let fields = row.split(whereSeparator: \.isWhitespace)
            guard fields.count >= 5,
                fields.first == "LISTEN" || (fields.first?.hasPrefix("tcp") == true && fields.contains("LISTEN"))
            else { continue }
            let endpoint = fields[3]
            guard let split = endpoint.lastIndex(where: { $0 == ":" || $0 == "." }),
                let port = UInt16(endpoint[endpoint.index(after: split)...]), port > 0
            else { continue }
            ports.insert(Int(port))
        }
        return ports.sorted()
    }
}

extension SSHConnection {
    public func listeningPorts() async throws -> [Int] {
        SSHPortDiscovery.parse(try await capture("ss -ltn 2>/dev/null || netstat -ltn"))
    }
}

public actor SSHTunnels {
    private let source: any SSHProfileSource
    private let keys: KeyStore
    private let knownHosts: KnownHosts
    private let queue = DispatchQueue(label: "org.thyra.ssh.forwards")
    private var listeners: [Int: ForwardListener] = [:]

    public init(source: any SSHProfileSource) { self.init(source: source, keys: .shared, knownHosts: .shared) }
    public init(source: any SSHProfileSource, keys: KeyStore, knownHosts: KnownHosts) {
        self.source = source
        self.keys = keys
        self.knownHosts = knownHosts
    }

    public func start(_ forward: PortForward, profileID: UUID) async throws -> Int {
        let ssh = try await SSHConnection.connect(
            profileID: profileID, source: source, keys: keys, knownHosts: knownHosts)
        do { return try await listen(forward, over: ssh, ownsConnection: true) } catch {
            await ssh.close()
            throw error
        }
    }

    func listen(_ forward: PortForward, over ssh: SSHConnection, ownsConnection: Bool) async throws -> Int {
        let entry = try ForwardListener(forward: forward, ssh: ssh, ownsConnection: ownsConnection)
        do {
            let port = try await entry.start(queue: queue)
            try Task.checkCancellation()
            guard ssh.isConnected, listeners[port] == nil else { throw SSHError.disconnected("Forward unavailable") }
            listeners[port] = entry
            entry.onClose { [weak self, weak entry] in
                Task { [weak self, weak entry] in
                    if let entry { await self?.remove(port, matching: entry) }
                }
            }
            return port
        } catch {
            entry.stop()
            throw error
        }
    }

    private func remove(_ port: Int, matching entry: ForwardListener) {
        if listeners[port] === entry { listeners.removeValue(forKey: port)?.stop() }
    }

    public func stop(localPort: Int) async { listeners.removeValue(forKey: localPort)?.stop() }

    public func activeForwards() async -> [(profileID: UUID, forward: PortForward)] {
        listeners.sorted(by: { $0.key < $1.key }).map { port, entry in
            var forward = entry.forward
            forward.localPort = port
            return (entry.ssh.profile.id, forward)
        }
    }

    public func openVSCode(profileID: UUID) async throws -> URL {
        try await openVSCode(profileID: profileID, remotePort: 8000)
    }

    public func openVSCode(profileID: UUID, remotePort: Int, timeout: Duration = .seconds(30)) async throws -> URL {
        try await openVSCode(
            profileID: profileID, remotePort: remotePort, timeout: timeout, logPath: "/tmp/thyra-vscode.log")
    }

    func openVSCode(profileID: UUID, remotePort: Int, timeout: Duration, logPath: String) async throws -> URL {
        let ssh = try await SSHConnection.connect(
            profileID: profileID, source: source, keys: keys, knownHosts: knownHosts)
        var bound: Int?
        do {
            let port = try await listen(.init(localPort: 0, remotePort: remotePort), over: ssh, ownsConnection: true)
            bound = port
            do {
                let probe = try await ssh.direct(host: "127.0.0.1", port: remotePort) {
                    $0.eventLoop.makeSucceededVoidFuture()
                }
                try? await probe.close()
            } catch {
                try Task.checkCancellation()
                let cmd = ssh.profile.vscodeCommand ?? VSCodeLaunch.defaultCommand(port: remotePort)
                _ = try await ssh.capture(Self.launchCommand(cmd, logPath: logPath))
            }
            let url = URL(httpLoopbackPort: port)
            let deadline = ContinuousClock.now + timeout
            let http = URLSession(configuration: .ephemeral, delegate: LocalHTTPProbe(), delegateQueue: nil)
            defer { http.invalidateAndCancel() }
            repeat {
                try Task.checkCancellation()
                var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 1)
                request.httpMethod = "HEAD"
                if let (_, response) = try? await http.data(for: request), response is HTTPURLResponse { return url }
                try await Task.sleep(for: .milliseconds(200))
            } while ContinuousClock.now < deadline
            let tail = try? await ssh.capture(
                "tail -c 4096 \(Self.quote(logPath)) 2>/dev/null", limit: 4096, timeout: .seconds(3))
            throw SSHError.timeout("VS Code HTTP on port \(remotePort). \(tail ?? "Remote log unavailable.")")
        } catch {
            if let bound { await stop(localPort: bound) }
            await ssh.close()
            throw error
        }
    }

    private static func quote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    static func launchCommand(_ command: String, logPath: String = "/tmp/thyra-vscode.log") -> String {
        "nohup sh -c \(quote(command)) </dev/null >\(quote(logPath)) 2>&1 &"
    }
}

extension URL {
    fileprivate init(httpLoopbackPort port: Int) {
        var parts = URLComponents()
        parts.scheme = "http"
        parts.host = "127.0.0.1"
        parts.port = port
        parts.path = "/"
        self = parts.url!
    }
}

private final class LocalHTTPProbe: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

private final class ForwardListener: Sendable {
    let forward: PortForward
    let ssh: SSHConnection
    let ownsConnection: Bool
    let listener: NWListener
    private struct State {
        var closed = false
        var sockets: [UUID: NWConnection] = [:]
        var onClose: (@Sendable () -> Void)?
    }
    private let state = Mutex(State())

    init(forward: PortForward, ssh: SSHConnection, ownsConnection: Bool) throws {
        guard let port = UInt16(exactly: forward.localPort), (1...65535).contains(forward.remotePort),
            !forward.remoteHost.isEmpty
        else { throw SSHError.configuration("Invalid local forward") }
        self.forward = forward
        self.ssh = ssh
        self.ownsConnection = ownsConnection
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .init(rawValue: port)!)
        listener = try NWListener(using: params)
    }

    func onClose(_ callback: @escaping @Sendable () -> Void) {
        let closed = state.withLock { s in
            s.onClose = callback
            return s.closed
        }
        if closed { callback() }
    }

    func start(queue: DispatchQueue) async throws -> Int {
        let ready = ssh.channel.eventLoop.makePromise(of: Int.self)
        listener.stateUpdateHandler = { [weak self] status in
            switch status {
            case .ready:
                if let port = self?.listener.port {
                    ready.succeed(Int(port.rawValue))
                } else {
                    ready.fail(SSHError.disconnected("Listener has no port"))
                }
            case .failed(let error), .waiting(let error):
                ready.fail(error)
                self?.stop()
            case .cancelled:
                ready.fail(CancellationError())
                self?.stop()
            default: break
            }
        }
        listener.newConnectionHandler = { [weak self] socket in
            guard let self else {
                socket.cancel()
                return
            }
            let id = UUID()
            let accepted = state.withLock { s in
                guard !s.closed else { return false }
                s.sockets[id] = socket
                return true
            }
            guard accepted else {
                socket.cancel()
                return
            }
            Task {
                defer {
                    _ = self.state.withLock { $0.sockets.removeValue(forKey: id) }
                    socket.cancel()
                }
                let drained = self.ssh.channel.eventLoop.makePromise(of: Void.self)
                do {
                    let channel = try await self.ssh.direct(
                        host: self.forward.remoteHost, port: self.forward.remotePort
                    ) { channel in
                        channel.setOption(ChannelOptions.allowRemoteHalfClosure, value: true).flatMap {
                            channel.setOption(ChannelOptions.autoRead, value: false)
                        }.flatMapThrowing {
                            try channel.pipeline.syncOperations.addHandler(
                                ForwardStream(socket: socket, queue: queue, drained: drained))
                        }
                    }
                    _ = try? await channel.closeFuture.get()
                    // OpenSSH can close the SSH channel while Network.framework is still sending its final bytes.
                    try await drained.futureResult.get()
                } catch { drained.fail(error) }
            }
        }
        ssh.channel.closeFuture.whenComplete { [weak self] _ in self?.stop() }
        listener.start(queue: queue)
        return try await withTaskCancellationHandler {
            try await ready.futureResult.get()
        } onCancel: {
            self.stop()
        }
    }

    func stop() {
        let closed = state.withLock { s -> ([NWConnection], (@Sendable () -> Void)?)? in
            guard !s.closed else { return nil }
            s.closed = true
            let result = (Array(s.sockets.values), s.onClose)
            s.sockets.removeAll()
            s.onClose = nil
            return result
        }
        guard let (sockets, callback) = closed else { return }
        listener.cancel()
        for socket in sockets { socket.cancel() }
        if ownsConnection { ssh.channel.close(promise: nil) }
        callback?()
    }
    deinit { stop() }
}

/// All counters and SSH reads are confined to the channel event loop. Each direction gets its own EOF.
private final class ForwardStream: ChannelInboundHandler {
    typealias InboundIn = ByteBuffer
    let socket: NWConnection
    let queue: DispatchQueue
    let drained: EventLoopPromise<Void>
    var removed = false
    var pendingSends = 0
    var remoteEOF = false
    var localEOF = false
    init(socket: NWConnection, queue: DispatchQueue, drained: EventLoopPromise<Void>) {
        self.socket = socket
        self.queue = queue
        self.drained = drained
    }

    func channelActive(context: ChannelHandlerContext) {
        let channel = context.channel
        let bound = NIOLoopBound(self, eventLoop: channel.eventLoop)
        socket.stateUpdateHandler = { status in
            switch status {
            case .ready: channel.eventLoop.execute { bound.value.receive(channel) }
            case .failed, .cancelled: channel.close(promise: nil)
            default: break
            }
        }
        socket.start(queue: queue)
        channel.read()
        context.fireChannelActive()
    }

    func receive(_ channel: any Channel) {
        let bound = NIOLoopBound(self, eventLoop: channel.eventLoop)
        socket.receive(minimumIncompleteLength: 1, maximumLength: 32768) { data, _, eof, error in
            channel.eventLoop.execute {
                guard error == nil, channel.isActive else {
                    channel.close(promise: nil)
                    return
                }
                let write =
                    data.map { channel.writeAndFlush(ByteBuffer(bytes: $0)) }
                    ?? channel.eventLoop.makeSucceededVoidFuture()
                write.whenComplete { result in
                    guard case .success = result else {
                        channel.close(promise: nil)
                        return
                    }
                    if eof {
                        bound.value.localEOF = true
                        channel.close(mode: .output).whenComplete { _ in bound.value.finishIfDrained(channel) }
                    } else {
                        bound.value.receive(channel)
                    }
                }
            }
        }
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        send(Data(unwrapInboundIn(data).readableBytesView), final: false, channel: context.channel)
    }

    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        if case .inputClosed = event as? ChannelEvent {
            remoteEOF = true
            send(nil, final: true, channel: context.channel)
        } else {
            context.fireUserInboundEventTriggered(event)
        }
    }

    private func send(_ data: Data?, final: Bool, channel: any Channel) {
        pendingSends += 1
        let bound = NIOLoopBound(self, eventLoop: channel.eventLoop)
        socket.send(
            content: data, contentContext: final ? .finalMessage : .defaultMessage, isComplete: true,
            completion: .contentProcessed { error in
                channel.eventLoop.execute {
                    let stream = bound.value
                    stream.pendingSends -= 1
                    if let error {
                        stream.drained.fail(error)
                        channel.close(promise: nil)
                    } else if stream.pendingSends == 0 {
                        if !stream.remoteEOF, !stream.removed { channel.read() }
                        stream.finishIfDrained(channel)
                    }
                }
            })
    }

    private func finishIfDrained(_ channel: any Channel) {
        guard pendingSends == 0 else { return }
        if removed { drained.succeed(()) } else if remoteEOF, localEOF { channel.close(promise: nil) }
    }

    func handlerRemoved(context: ChannelHandlerContext) {
        removed = true
        if !remoteEOF, pendingSends > 0 {
            remoteEOF = true
            send(nil, final: true, channel: context.channel)
        }
        finishIfDrained(context.channel)
    }

    func errorCaught(context: ChannelHandlerContext, error: Error) { context.close(promise: nil) }
}
