import Citadel
import Foundation
import NIOCore
import NIOPosix
@preconcurrency import NIOSSH
import SessionKit
import Synchronization

/// The host-key dialog and credential dialog run in order during a handshake. A transport
/// close cancels the current dialog, including one waiting for a UI response.
final class LoginInteraction: Sendable {
    private struct State {
        var closed = false
        var task: Task<Void, Never>?
    }
    private let state = Mutex(State())

    func track(_ task: Task<Void, Never>) {
        let closed = state.withLock { state in
            if !state.closed { state.task = task }
            return state.closed
        }
        if closed { task.cancel() }
    }

    func close() {
        let task = state.withLock { state in
            state.closed = true
            defer { state.task = nil }
            return state.task
        }
        task?.cancel()
    }
}

private struct HostVerifier: NIOSSHClientServerAuthenticationDelegate {
    let profile: SSHHostProfile
    let hosts: KnownHosts
    let source: any SSHProfileSource
    let interaction: LoginInteraction

    func validateHostKey(hostKey: NIOSSHPublicKey, validationCompletePromise: EventLoopPromise<Void>) {
        let key = String(openSSHPublicKey: hostKey)
        interaction.track(
            validationCompletePromise.completeWithTask {
                try Task.checkCancellation()
                try await hosts.verify(
                    host: profile.host, port: profile.port, publicKey: key, confirm: source.confirmHostKey)
            })
    }
}

actor SSHCredentials: NIOSSHKeyboardInteractiveDelegate {
    let profile: SSHHostProfile
    let keys: KeyStore
    let source: any SSHProfileSource
    let interaction: LoginInteraction
    private var probed = false
    private var remaining: ArraySlice<String>?
    private var triedKeyboardInteractive = false
    private var triedStoredPassword = false
    private var prompted = false

    init(
        _ profile: SSHHostProfile, _ keys: KeyStore, _ source: any SSHProfileSource,
        interaction: LoginInteraction = .init()
    ) {
        self.profile = profile
        self.keys = keys
        self.source = source
        self.interaction = interaction
    }

    nonisolated func nextAuthenticationType(
        availableMethods: NIOSSHAvailableUserAuthenticationMethods, partialSuccess: Bool,
        nextChallengePromise: EventLoopPromise<NIOSSHUserAuthenticationOffer?>
    ) {
        interaction.track(
            nextChallengePromise.completeWithTaskSending {
                try Task.checkCancellation()
                let result = try await self.next(methods: availableMethods, partialSuccess: partialSuccess)
                try Task.checkCancellation()
                return result
            })
    }

    nonisolated func respond(
        to challenge: NIOSSHKeyboardInteractiveChallenge, responsePromise: EventLoopPromise<[String]>
    ) {
        interaction.track(
            responsePromise.completeWithTask {
                var answers: [String] = []
                for prompt in challenge.prompts {
                    try Task.checkCancellation()
                    let message = [challenge.name, challenge.instruction, prompt.text]
                        .filter { !$0.isEmpty }.joined(separator: "\n")
                    guard
                        let answer = await self.source.prompt(
                            .init(profileName: self.profile.name, message: message, isSecret: !prompt.echo))
                    else { throw CancellationError() }
                    answers.append(answer)
                }
                try Task.checkCancellation()
                return answers
            })
    }

    func next(methods: NIOSSHAvailableUserAuthenticationMethods, partialSuccess: Bool = false) async throws
        -> sending NIOSSHUserAuthenticationOffer?
    {
        func offer(_ value: NIOSSHUserAuthenticationOffer.Offer) -> NIOSSHUserAuthenticationOffer {
            .init(username: profile.user, serviceName: "ssh-connection", offer: value)
        }
        if !probed {
            probed = true
            return offer(.none)
        }
        if methods.contains(.publicKey) {
            if remaining == nil {
                switch profile.auth {
                case .key(let id): remaining = [id]
                case .automatic: remaining = try await keys.ids()[...]
                case .password: remaining = []
                }
            }
            if let id = remaining?.popFirst() {
                return try await offer(.privateKey(.init(privateKey: keys.identity(id: id).key())))
            }
        }
        // A selected credential can lead to a second factor only after the server accepts it.
        let allowInteractive: Bool
        switch profile.auth {
        case .automatic: allowInteractive = true
        case .key: allowInteractive = partialSuccess && remaining?.isEmpty == true
        case .password: allowInteractive = partialSuccess && triedStoredPassword
        }
        if allowInteractive, methods.contains(.keyboardInteractive), !triedKeyboardInteractive {
            triedKeyboardInteractive = true
            return offer(.keyboardInteractive)
        }
        if case .key = profile.auth {
            throw SSHError.authenticationFailed("SSH authentication with the selected key did not complete.")
        }
        if methods.contains(.password) {
            if !triedStoredPassword {
                triedStoredPassword = true
                if let password = try await keys.password(profileID: profile.id) {
                    return offer(.password(.init(password: password)))
                }
            }
            if !prompted {
                prompted = true
                guard
                    let password = await source.prompt(
                        .init(
                            profileName: profile.name, message: "Password for \(profile.user)@\(profile.host)",
                            isSecret: true))
                else {
                    throw CancellationError()
                }
                return offer(.password(.init(password: password)))
            }
        }
        if methods.isEmpty {
            throw SSHError.authenticationFailed(
                "The server did not offer a supported authentication method."
            )
        }
        throw SSHError.authenticationFailed("The server rejected the available SSH credentials.")
    }
}

private final class LoginHandler: ChannelInboundHandler {
    typealias InboundIn = Never
    let ready: EventLoopPromise<Void>
    init(_ ready: EventLoopPromise<Void>) { self.ready = ready }
    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        if event is UserAuthSuccessEvent { ready.succeed(()) } else { context.fireUserInboundEventTriggered(event) }
    }
    func errorCaught(context: ChannelHandlerContext, error: Error) {
        ready.fail(error)
        context.close(promise: nil)
    }
}

/// Adapts a direct-tcpip channel to an ordinary byte stream for the next SSH handshake.
final class DirectBytes: ChannelDuplexHandler {
    typealias InboundIn = SSHChannelData
    typealias InboundOut = ByteBuffer
    typealias OutboundIn = ByteBuffer
    typealias OutboundOut = SSHChannelData
    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let value = unwrapInboundIn(data)
        guard value.type == .channel, case .byteBuffer(let buffer) = value.data else {
            context.fireErrorCaught(SSHError.disconnected("Invalid direct-tcpip data"))
            return
        }
        context.fireChannelRead(wrapInboundOut(buffer))
    }
    func write(context: ChannelHandlerContext, data: NIOAny, promise: EventLoopPromise<Void>?) {
        context.write(
            wrapOutboundOut(.init(type: .channel, data: .byteBuffer(unwrapOutboundIn(data)))), promise: promise)
    }
}

/// One authenticated transport. Closing it also releases its privately owned jump connections.
public final class SSHConnection: Sendable {
    public let profile: SSHHostProfile
    let channel: any Channel
    private let jump: SSHConnection?

    private init(_ profile: SSHHostProfile, channel: any Channel, jump: SSHConnection?) {
        self.profile = profile
        self.channel = channel
        self.jump = jump
        if let jump { channel.closeFuture.whenComplete { _ in jump.channel.close(promise: nil) } }
    }

    public static func connect(
        profileID: UUID, source: any SSHProfileSource, keys: KeyStore = .shared,
        knownHosts: KnownHosts = .shared
    ) async throws -> SSHConnection {
        try await connect(profileID, source, keys, knownHosts, visited: [])
    }

    private static func connect(
        _ id: UUID, _ source: any SSHProfileSource, _ keys: KeyStore, _ hosts: KnownHosts,
        visited: Set<UUID>
    ) async throws -> SSHConnection {
        try Task.checkCancellation()
        guard !visited.contains(id), visited.count < 16 else {
            throw SSHError.configuration("ProxyJump cycle or excessive depth")
        }
        guard let profile = await source.profile(id: id) else { throw SSHError.unknownProfile }
        guard (1...65535).contains(profile.port), !profile.host.isEmpty else {
            throw SSHError.configuration("Invalid SSH endpoint")
        }
        let jump: SSHConnection?
        if let via = profile.jumpHostID {
            jump = try await connect(via, source, keys, hosts, visited: visited.union([id]))
        } else {
            jump = nil
        }

        let loop = jump?.channel.eventLoop ?? MultiThreadedEventLoopGroup.singleton.next()
        let initialize: @Sendable (any Channel) -> EventLoopFuture<Void> = { channel in
            // DNS may produce competing IPv4 and IPv6 sockets. Each candidate owns its handshake.
            let ready = channel.eventLoop.makePromise(of: Void.self)
            let interaction = LoginInteraction()
            let credentials = SSHCredentials(profile, keys, source, interaction: interaction)
            let verifier = HostVerifier(profile: profile, hosts: hosts, source: source, interaction: interaction)
            let config = SSHClientConfiguration(
                userAuthDelegate: credentials, serverAuthDelegate: SSHHostKeyValidator.custom(verifier))
            channel.closeFuture.whenComplete { _ in
                interaction.close()
                ready.fail(SSHError.disconnected("SSH transport closed"))
            }
            let ssh = NIOSSHHandler(role: .client(config), allocator: channel.allocator) { child, _ in
                child.eventLoop.makeFailedFuture(SSHError.unsupported("Server-initiated SSH channel"))
            }
            return channel.eventLoop.makeCompletedFuture {
                try channel.pipeline.syncOperations.addHandlers(ssh, LoginHandler(ready))
            }
        }
        do {
            let channel: any Channel
            if let jump {
                channel = try await jump.direct(host: profile.host, port: profile.port, initialize: initialize)
            } else {
                var host = profile.host
                if host.hasPrefix("["), host.hasSuffix("]") { host = String(host.dropFirst().dropLast()) }
                channel = try await ClientBootstrap(group: loop).connectTimeout(.seconds(15))
                    .channelOption(ChannelOptions.socketOption(.so_keepalive), value: 1)
                    .channelOption(ChannelOptions.socket(IPPROTO_TCP, TCP_KEEPALIVE), value: 30)
                    .channelOption(ChannelOptions.socket(IPPROTO_TCP, TCP_KEEPINTVL), value: 10)
                    .channelOption(ChannelOptions.socket(IPPROTO_TCP, TCP_KEEPCNT), value: 3)
                    .channelInitializer(initialize).connect(host: host, port: profile.port).get()
            }
            do {
                let ready = try await channel.eventLoop.submit {
                    try channel.pipeline.syncOperations.handler(type: LoginHandler.self).ready
                }.get()
                let timeout = loop.scheduleTask(in: .minutes(3)) { ready.fail(SSHError.timeout("SSH login")) }
                defer { timeout.cancel() }
                try await withTaskCancellationHandler {
                    try await ready.futureResult.get()
                    try Task.checkCancellation()
                } onCancel: {
                    channel.close(promise: nil)
                }
                return SSHConnection(profile, channel: channel, jump: jump)
            } catch {
                channel.close(promise: nil)
                throw error
            }
        } catch {
            await jump?.close()
            throw error
        }
    }

    public var isConnected: Bool { channel.isActive }
    public func waitForDisconnect() async { _ = try? await channel.closeFuture.get() }
    public func close() async {
        try? await channel.close()
        await jump?.close()
    }
    deinit { channel.close(promise: nil) }

    func open(
        _ type: SSHChannelType = .session,
        initialize: @escaping @Sendable (any Channel) -> EventLoopFuture<Void>
    ) async throws -> any Channel {
        let parent = channel
        return try await parent.eventLoop.flatSubmit {
            let created = parent.eventLoop.makePromise(of: (any Channel).self)
            do {
                let ssh = try parent.pipeline.syncOperations.handler(type: NIOSSHHandler.self)
                ssh.createChannel(created, channelType: type) { child, _ in initialize(child) }
            } catch { created.fail(error) }
            // The multiplexer owns 'created'. Close a late channel if the caller already timed out.
            let result = parent.eventLoop.makePromise(of: (any Channel).self)
            let expired = NIOLoopBoundBox(false, eventLoop: parent.eventLoop)
            let deadline = parent.eventLoop.scheduleTask(in: .seconds(15)) {
                expired.value = true
                result.fail(SSHError.timeout("SSH channel open"))
            }
            created.futureResult.whenComplete { value in
                deadline.cancel()
                if expired.value {
                    if case .success(let channel) = value { channel.close(promise: nil) }
                } else {
                    result.completeWith(value)
                }
            }
            return result.futureResult
        }.get()
    }

    func direct(
        host: String, port: Int,
        initialize: @escaping @Sendable (any Channel) -> EventLoopFuture<Void>
    ) async throws -> any Channel {
        guard (1...65535).contains(port), !host.isEmpty else {
            throw SSHError.configuration("Invalid forwarding endpoint")
        }
        let address = try SocketAddress(ipAddress: "127.0.0.1", port: 0)
        let target = host.hasPrefix("[") && host.hasSuffix("]") ? String(host.dropFirst().dropLast()) : host
        return try await open(.directTCPIP(.init(targetHost: target, targetPort: port, originatorAddress: address))) {
            child in
            do { try child.pipeline.syncOperations.addHandler(DirectBytes()) } catch {
                return child.eventLoop.makeFailedFuture(error)
            }
            return initialize(child)
        }
    }
}
