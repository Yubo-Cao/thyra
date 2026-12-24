import os
import Foundation
import Network
import Synchronization
import SessionKit

/// One ordered WebSocket transport. A Context binds calls to both a socket and a Herdr runtime.
public actor ThyraConnection {
    var conversations: [UUID: String] = [:]
    typealias Failure = ThyraClient.Failure
    struct Context: Equatable, Sendable {
        let epoch: UUID
        let id: String
        let generation: Int?

        func matches(_ push: ThyraRPC.ServerPush) -> Bool {
            push.connection_id == id && (generation == nil || generation == push.connection_generation)
        }
    }

    enum Update: Sendable {
        case ready(Context, ThyraRPC.BridgeHello)
        case offline(String)
        case display(Context, controls: Bool)
        case push(ThyraRPC.ServerPush)
        case binary(Context, DecodedBinaryFrame)
        case invalidFrame(Context, String)
        case quality(LinkQuality)
    }

    struct Options: Sendable {
        var handshakeTimeout: Duration = .seconds(15)
        var timeout: Duration = .seconds(10)
        var heartbeat: Duration = .seconds(20)
        var initialRetry: Duration = .milliseconds(500)
        var monitorPath = true
    }

    struct Retry {
        private var attempts = 0
        private var readySince: ContinuousClock.Instant?

        mutating func connected(at now: ContinuousClock.Instant = .now) {
            readySince = now
        }

        mutating func next(initial: Duration, at now: ContinuousClock.Instant = .now) -> Duration {
            // A successful handshake alone doesn't mean the connection has recovered.
            if let readySince, readySince.duration(to: now) >= .seconds(30) { attempts = 0 }
            readySince = nil
            let delay = min(.seconds(30), initial * (1 << min(attempts, 10)))
            attempts = min(attempts + 1, 10)
            return delay
        }
    }

    private struct Subscriber {
        var frames: Bool
        let report: @Sendable (ThyraDiagnostic) -> Void
        var terminal: String?
        let continuation: AsyncStream<Update>.Continuation
    }
    // Decode the envelope and hot frame variants in one JSON pass. Trial
    // decoding a reply, event, byte frame and row frame for each delta scans
    // large repaints twice and constructs several missing-key errors.
    enum Incoming: Decodable {
        case reply(Header)
        case push(ThyraRPC.ServerPush)

        private enum Key: CodingKey { case id, terminal, connection_id, connection_generation, rows, changed }

        init(from decoder: Decoder) throws {
            let keys = try decoder.container(keyedBy: Key.self)
            if keys.contains(.id) {
                self = .reply(try Header(from: decoder))
            } else if keys.contains(.terminal) {
                let body = try keys.superDecoder(forKey: .terminal)
                let fields = try body.container(keyedBy: Key.self)
                let frame: ThyraRPC.WireFrame
                if fields.contains(.changed) { frame = .deltaFrame(try .init(from: body)) }
                else if fields.contains(.rows) { frame = .rowFrame(try .init(from: body)) }
                else { frame = .byteFrame(try .init(from: body)) }
                self = .push(.frameMessage(.init(connection_id: try keys.decode(String.self, forKey: .connection_id),
                    connection_generation: try keys.decodeIfPresent(Int.self, forKey: .connection_generation), terminal: frame)))
            } else {
                self = .push(try ThyraRPC.ServerPush(from: decoder))
            }
        }
    }

    struct Header: Decodable {
        let id: String
        let connection_id: String?
        let connection_generation: Int?
        let error: ThyraRPC.RpcError?
    }
    private struct Payload<T: Decodable>: Decodable {
        let result: T
    }
    struct Reply: Sendable {
        let stream: AsyncThrowingStream<Data, any Error>
        func value<T: Decodable & Sendable>(_ type: T.Type) async throws -> T {
            var iterator = stream.makeAsyncIterator()
            guard let value = try await iterator.next() else { throw Failure.disconnected }
            do { return try JSONDecoder().decode(Payload<T>.self, from: value).result }
            catch let error as DecodingError {
                guard T.self == ThyraRPC.WorkspaceListResult.self || T.self == ThyraRPC.TabListResult.self ||
                      T.self == ThyraRPC.PaneListResult.self || T.self == ThyraRPC.AgentListResult.self
                else { throw error }
                let payload = try JSONDecoder().decode(Payload<ThyraProtocol.Value>.self, from: value)
                return try ListCompatibility.decode(type, from: payload.result)
            }
        }
    }
    private struct Pending {
        let context: Context?
        let started: ContinuousClock.Instant
        let deadline: Task<Void, Never>
        let continuation: AsyncThrowingStream<Data, any Error>.Continuation
    }
    private struct Outgoing: Sendable {
        let id: String?
        let message: URLSessionWebSocketTask.Message
        var sent: CheckedContinuation<Void, any Error>?
    }

    private let endpoint: @Sendable (_ refresh: Bool) async throws -> (origin: URL, cookie: String?, renewable: Bool)
    private let session: URLSession
    private let options: Options
    private let nonce = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    var micTake: MicTake?
    private var epoch = UUID()
    private var connecting: Task<ThyraRPC.BridgeHello, any Error>?
    private var socket: URLSessionWebSocketTask?
    private var writer: AsyncStream<Outgoing>.Continuation?
    private var receiver: Task<Void, Never>?
    private var pulse: Task<Void, Never>?
    private var retryTask: Task<Void, Never>?
    private var retry = Retry()
    private var probing: UUID?
    private var tracker = LinkQualityTracker()
    private var receivedAfterHello = false
    private var lastQuality: LinkQuality?
    private var lastFrame: [String: ContinuousClock.Instant] = [:]
    private var dictionaries: [String: ThyraDictLZ] = [:]
    private var previousRuntime: (id: String, generation: Int?)?
    private var voiceCache = VoiceStatusCache()
    private var monitor: NWPathMonitor?
    private var reachable: Bool?
    private var wanted = false
    private var subscribers: [UUID: Subscriber] = [:]
    private var pending: [String: Pending] = [:]
    // Shared by all windows and input lanes, including across reconnects. The
    // grid reserves the number synchronously before the writer crosses actors.
    private let inputNumbers = Mutex((enabled: false, last: 0))
    nonisolated func nextInputSequence() -> Int? {
        inputNumbers.withLock { numbers in
            guard numbers.enabled else { return nil }
            numbers.last += 1
            return numbers.last
        }
    }

    private(set) var hello: ThyraRPC.BridgeHello? {
        didSet {
            let enabled = hello?.capabilities.terminal_input_echo == true
            inputNumbers.withLock { $0.enabled = enabled }
        }
    }
    private var paneRead: (id: UUID, task: Task<[ThyraRPC.Pane], any Error>)?
    private var paneIndex: [String: ThyraRPC.Pane] = [:]
    private var generations: [String: Int] = [:]
    private var reportedTheme: (scope: Context, theme: ThyraRPC.HostTheme)?
    var attachments: [String: SharedAttachment] = [:]
    var inputs: [String: InputLane] = [:]

    public init(serverID: UUID, source: any ThyraServerSource) {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.urlCredentialStorage = nil
        let network = URLSession(configuration: config, delegate: BridgeNetworkDelegate(), delegateQueue: nil)
        session = network
        endpoint = { refresh in
            guard let profile = await source.server(id: serverID) else { throw Failure.unknownConnection }
            if !profile.usesAuthCookie, TailnetSignIn.supports(profile.origin) {
                let result = try await TailnetSignIn.credentials(for: profile, source: source, refresh: refresh) {
                    try await TailnetSignIn.signIn { try await network.data(for: $0) }
                }
                return (profile.origin, result.session.cookie, result.cached)
            }
            let cookie = await source.authCookie(serverID: serverID)
            guard await source.server(id: serverID) == profile else { throw Failure.unknownConnection }
            return (profile.origin, cookie, false)
        }
        options = Options()
    }

    init(origin: URL, cookie: String? = nil, session: URLSession = .shared, options: Options = Options()) throws {
        _ = try Self.upgrade(origin: origin, cookie: cookie, nonce: "")
        endpoint = { _ in (origin, cookie, false) }
        self.session = session
        self.options = options
    }

    deinit {
        if session.delegate is BridgeNetworkDelegate { session.invalidateAndCancel() }
        monitor?.cancel()
        socket?.cancel(with: .goingAway, reason: nil)
        writer?.finish()
        pulse?.cancel()
        retryTask?.cancel()
    }

    static func deviceCookie(origin: URL, cookie: String?, defaults: UserDefaults = .standard) -> String {
        if let cookie, cookie.split(separator: ";").contains(where: {
            $0.trimmingCharacters(in: .whitespaces).hasPrefix("thyra_device=")
        }) { return cookie }
        let key = "thyra.device." + origin.absoluteString
        let device = defaults.string(forKey: key).flatMap(UUID.init(uuidString:)) ?? UUID()
        defaults.set(device.uuidString, forKey: key)
        return [cookie, "thyra_device=" + device.uuidString].compactMap { $0 }.joined(separator: "; ")
    }

    static func upgrade(origin: URL, cookie: String?, nonce: String) throws -> URLRequest {
        guard var url = URLComponents(url: origin, resolvingAgainstBaseURL: false),
              let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = url.host, !host.isEmpty, url.path.isEmpty || url.path == "/",
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              cookie?.contains(where: { $0.isNewline }) != true else { throw Failure.invalidOrigin }
        url.scheme = scheme
        url.host = host.lowercased()
        if url.port == (scheme == "https" ? 443 : 80) { url.port = nil }
        url.path = ""
        let originHeader = url.string
        url.scheme = scheme == "https" ? "wss" : "ws"
        url.path = "/ws"
        url.queryItems = [
            .init(name: "client_session", value: nonce),
            .init(name: "events", value: "compact"),
            .init(name: "enc", value: "br,deflate"),
        ]
        guard let address = url.url else { throw Failure.invalidOrigin }
        // Go straight to the WebSocket upgrade. No HTTP discovery, DNS
        // preflight or speculative QUIC connection on the tailnet path.
        var request = URLRequest(url: address)
        request.assumesHTTP3Capable = false
        request.httpShouldHandleCookies = false
        request.setValue(originHeader, forHTTPHeaderField: "Origin")
        request.setValue(cookie, forHTTPHeaderField: "Cookie")
        return request
    }

    func subscribe(_ id: UUID, frames: Bool, terminal: String? = nil,
                   report: @escaping @Sendable (ThyraDiagnostic) -> Void = { _ in }) -> AsyncStream<Update> {
        let (events, continuation) = AsyncStream<Update>.makeStream()
        subscribers[id] = Subscriber(frames: frames, report: report, terminal: terminal, continuation: continuation)
        continuation.onTermination = { [weak self] reason in
            if case .cancelled = reason { Task { await self?.unsubscribe(id) } }
        }
        if let hello, let context = try? context() {
            continuation.yield(.ready(context, hello))
            if let terminal { continuation.yield(.quality(tracker.snapshot(terminal: terminal))) }
        }
        return events
    }

    func displayChanged(_ viewer: UUID, controls: Bool, in scope: Context) {
        subscribers[viewer]?.continuation.yield(.display(scope, controls: controls))
    }

    func report(_ diagnostic: ThyraDiagnostic, to viewer: UUID) {
        subscribers[viewer]?.report(diagnostic)
    }

    func routeFrames(for id: UUID, to terminal: String?) {
        subscribers[id]?.frames = terminal != nil
        // Parked sessions still own their resume dictionary.
        if let terminal {
            let old = subscribers[id]?.terminal
            subscribers[id]?.terminal = terminal
            if let old, old != terminal, !subscribers.values.contains(where: { $0.terminal == old }) { forgetTerminal(old) }
        } else if let previous = subscribers[id]?.terminal,
                !subscribers.values.contains(where: { $0.frames && $0.terminal == previous }) {
            tracker.chunks[previous] = nil
            notifyQuality(progressChanged: previous)
        }
    }

    func unsubscribe(_ id: UUID) {
        guard let subscriber = subscribers.removeValue(forKey: id) else { return }
        subscriber.continuation.finish()
        if let terminal = subscriber.terminal, !subscribers.values.contains(where: { $0.terminal == terminal }) {
            forgetTerminal(terminal)
        }
        if subscribers.isEmpty { close() }
    }

    private func forgetTerminal(_ terminal: String) {
        dictionaries[terminal] = nil
        lastFrame[terminal] = nil
        tracker.chunks[terminal] = nil
    }

    private func publish(_ update: Update) {
        let target: String?
        switch update {
        case .push(.frameMessage(let message)): target = message.terminal.terminal_id
        case .push(.herdrEventMsg(let event)) where event.name == "terminal.input_echo":
            guard hello?.capabilities.terminal_input_echo == true,
                  case .string(let terminal) = event.data["terminal_id"] else { return }
            target = terminal
        case .binary(_, let frame): target = frame.terminalID
        case .invalidFrame(_, let terminal): target = terminal
        default: target = nil
        }
        for subscriber in subscribers.values {
            if let target {
                guard subscriber.frames, subscriber.terminal == nil || subscriber.terminal == target else { continue }
            }
            subscriber.continuation.yield(update)
        }
    }

    public func linkQuality() -> LinkQuality { tracker.snapshot() }
    func linkQuality(for terminal: String) -> LinkQuality { tracker.snapshot(terminal: terminal) }

    private func notifyQuality(progressChanged: String? = nil) {
        let value = tracker.snapshot()
        // Age is evaluated on demand; don't wake the UI for every VT packet.
        let changed = lastQuality?.tier != value.tier || lastQuality?.rttMs != value.rttMs ||
                      lastQuality?.connected != value.connected || lastQuality?.reconnecting != value.reconnecting
        guard changed || progressChanged != nil else { return }
        lastQuality = value
        for subscriber in subscribers.values {
            guard let terminal = subscriber.terminal, changed || terminal == progressChanged else { continue }
            subscriber.continuation.yield(.quality(tracker.snapshot(terminal: terminal)))
        }
    }

    private func noteFrame(_ terminal: String, index: Int?, total: Int?) {
        lastFrame[terminal] = .now
        var progress: LinkQuality.ChunkProgress?
        if let index, let total, index >= 0, index < total, total <= 65_535, index + 1 < total {
            progress = .init(received: index + 1, total: total)
        }
        guard tracker.chunks[terminal] != progress else { return }
        tracker.chunks[terminal] = progress
        notifyQuality(progressChanged: terminal)
    }

    func receivingFrames(_ terminal: String, since: ContinuousClock.Instant) -> Bool {
        guard let time = lastFrame[terminal] else { return false }
        return time > since && time.duration(to: .now) < .seconds(2)
    }

    @discardableResult
    public func connect() async throws -> ThyraRPC.BridgeHello {
        if let connecting { return try await connecting.value }
        if let hello { return hello }
        wanted = true
        monitorNetwork()
        retryTask?.cancel()
        retryTask = nil
        let token = epoch
        let task = Task { try await establish(token) }
        connecting = task
        return try await task.value
    }

    private func open(_ token: UUID, refresh: Bool = false) async throws -> (URLSessionWebSocketTask, ThyraRPC.BridgeHello) {
        let (origin, cookie, renewable) = try await endpoint(refresh)
        guard token == epoch else { throw Failure.disconnected }
        // The ephemeral WebSocket transport has no cookie jar. Persist only
        // the non-authentication device identifier, separately for each origin.
        let device = Self.deviceCookie(origin: origin, cookie: cookie)
        let request = try Self.upgrade(origin: origin, cookie: device, nonce: nonce)
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = 32 * 1024 * 1024
        self.socket = socket
        socket.resume()
        do {
            let bytes = try await Self.handshake(socket, timeout: options.handshakeTimeout)
            guard epoch == token else { throw Failure.disconnected }
            return (socket, try Self.decodeHello(bytes))
        } catch {
            guard token == epoch else { throw Failure.disconnected }
            let status = (socket.response as? HTTPURLResponse)?.statusCode
            // URLSession can report a rejected upgrade as badServerResponse
            // without exposing the HTTP status. Only retry a cached credential once.
            let code = (error as? URLError)?.code
            if status == 401 || (status == nil && (code == .badServerResponse || code == .userAuthenticationRequired)) {
                if renewable && !refresh { return try await open(token, refresh: true) }
                if status == 401 { throw TailnetSignIn.Failure.signInRequired }
            }
            throw error
        }
    }

    private func establish(_ token: UUID) async throws -> ThyraRPC.BridgeHello {
        do {
            let (socket, hello) = try await open(token)
            guard hello.hello, hello.bridge_protocol_version == 2, !hello.default_connection_id.isEmpty else {
                throw Failure.invalidHello
            }
            guard epoch == token else { throw Failure.disconnected }
            tracker.received()
            receivedAfterHello = false
            startIO(socket, token: token)
            if let generation = hello.default_connection_generation {
                generations[hello.default_connection_id] = generation
            } else if hello.capabilities.connection_runtime_generation == true {
                let list = try await call(.connectionsList, ThyraRPC.ConnectionsListParams(), as: ThyraRPC.ConnectionsListResult.self)
                guard epoch == token else { throw Failure.disconnected }
                generations = Dictionary(list.connections.map { ($0.id, $0.generation) }, uniquingKeysWith: { _, new in new })
            }
            self.hello = hello
            let current = try context()
            if previousRuntime?.id != current.id || previousRuntime?.generation != current.generation {
                dictionaries.removeAll()
            }
            previousRuntime = (current.id, current.generation)
            connecting = nil
            retry.connected()
            tracker.connected = true
            tracker.reconnecting = false
            publish(.ready(current, hello))
            notifyQuality()
            pulse = Task { [weak self, interval = options.heartbeat] in
                do {
                    while !Task.isCancelled {
                        try await Task.sleep(for: interval)
                        try await self?.heartbeat(token)
                    }
                } catch { await self?.lost(token, error, operation: "heartbeat") }
            }
            return hello
        } catch {
            lost(token, error, operation: "handshake")
            throw error
        }
    }

    private static func handshake(_ socket: URLSessionWebSocketTask, timeout: Duration) async throws -> Data {
        try await withThrowingTaskGroup(of: Data.self) { group in
            group.addTask { try data(await socket.receive()) }
            group.addTask {
                try await Task.sleep(for: timeout)
                throw Failure.timedOut
            }
            defer { group.cancelAll() }
            do {
                guard let hello = try await group.next() else { throw Failure.invalidHello }
                return hello
            } catch {
                // Cancelling a Swift task alone need not unblock a WebSocket receive.
                socket.cancel(with: .goingAway, reason: nil)
                throw error
            }
        }
    }

    static func decodeHello(_ raw: Data) throws -> ThyraRPC.BridgeHello {
        let data = raw.first == 3 ? try BinaryTerminalCodec.decodeEnvelope(raw) : raw
        do { return try JSONDecoder().decode(ThyraRPC.BridgeHello.self, from: data) }
        catch DecodingError.typeMismatch(_, let problem) where problem.codingPath.map(\.stringValue) == ["principal", "capabilities"] {
            // Older bridges used a dictionary for these informational principal flags.
            // The bridge authorizes each RPC. Only consume the current typed flags when present.
            var hello = try JSONDecoder().decode([String: ThyraProtocol.Value].self, from: data)
            guard case .object(var principal) = hello["principal"], case .object = principal["capabilities"] else {
                throw Failure.invalidHello
            }
            principal.removeValue(forKey: "capabilities")
            hello["principal"] = .object(principal)
            return try convert(hello)
        }
    }

    private func startIO(_ socket: URLSessionWebSocketTask, token: UUID) {
        let (outbox, continuation) = AsyncStream<Outgoing>.makeStream()
        writer = continuation
        Task { [weak self] in
            for await item in outbox {
                guard let self, await self.canWrite(item.id, token) else {
                    item.sent?.resume(throwing: Failure.disconnected)
                    continue
                }
                do {
                    try await socket.send(item.message)
                    item.sent?.resume()
                } catch {
                    item.sent?.resume(throwing: error)
                    await self.lost(token, error, operation: "send")
                }
            }
        }
        receiver = Task { [weak self] in
            do {
                while !Task.isCancelled {
                    let message = try await socket.receive()
                    guard let self else { return }
                    try await self.receive(Self.data(message), token: token)
                }
            } catch { await self?.lost(token, error, operation: "receive") }
        }
    }

    private func canWrite(_ id: String?, _ token: UUID) -> Bool {
        epoch == token && (id.map { pending[$0] != nil } ?? true)
    }

    func editorRequest(in scope: Context) throws -> URLRequest {
        guard try context(scope.id) == scope, let upgrade = socket?.originalRequest,
              let origin = upgrade.value(forHTTPHeaderField: "Origin"),
              let url = URL(string: origin + "/api/vscode") else { throw Failure.disconnected }
        var request = URLRequest(url: url)
        request.httpShouldHandleCookies = false
        request.setValue(upgrade.value(forHTTPHeaderField: "Cookie"), forHTTPHeaderField: "Cookie")
        return request
    }

    // A profile can be edited in place to point at a different bridge.
    func draftOwner(in scope: Context) -> String? {
        guard (try? context()) == scope, let owner = PromptDraftSync.owner(hello),
              let origin = socket?.originalRequest?.value(forHTTPHeaderField: "Origin") else { return nil }
        return origin + "|" + owner
    }

    func draftImageRequest(path: String? = nil, workspace: String? = nil, pane: String? = nil,
                           in scope: Context) throws -> URLRequest {
        guard try context(scope.id) == scope, let upgrade = socket?.originalRequest,
              hello?.capabilities.prompt_drafts == true else { throw Failure.disconnected }
        var query: [URLQueryItem] = []
        if let generation = scope.generation { query.append(.init(name: "connection_generation", value: String(generation))) }
        if let path {
            query += [.init(name: "workspace_id", value: workspace), .init(name: "pane_id", value: pane),
                      .init(name: "path", value: path), .init(name: "scope", value: "prompt-image"),
                      .init(name: "inline", value: "1")]
        }
        return try WorkspaceFiles.scopedRequest(path == nil ? "upload-image" : "file/download",
                                                query: query, upgrade: upgrade, scope: scope)
    }

    func downloadRequest(_ file: ThyraRPC.FilePreview, pane: String?, in scope: Context) throws -> URLRequest {
        guard try context(scope.id) == scope, let upgrade = socket?.originalRequest else { throw Failure.disconnected }
        return try WorkspaceFiles.request(file, pane: pane, upgrade: upgrade, scope: scope)
    }

    func pageRequest(_ file: ThyraRPC.FilePreview, in scope: Context) throws -> URLRequest {
        guard try context(scope.id) == scope, let upgrade = socket?.originalRequest else { throw Failure.disconnected }
        return try WorkspaceFiles.pageRequest(file, upgrade: upgrade, scope: scope)
    }

    func uploadRequest(workspace: String, directory: String, filename: String, filesystem: Bool,
                       in scope: Context) throws -> URLRequest {
        guard try context(scope.id) == scope, let upgrade = socket?.originalRequest else { throw Failure.disconnected }
        return try WorkspaceFiles.uploadRequest(workspace: workspace, directory: directory, filename: filename,
                                                filesystem: filesystem, upgrade: upgrade, scope: scope)
    }

    func voice(for terminal: String, in scope: Context) throws -> ThyraVoice {
        guard try context(scope.id) == scope, let upgrade = socket?.originalRequest else { throw Failure.disconnected }
        var voice = ThyraVoice(network: session, upgrade: upgrade, connection: scope.id,
                               terminal: terminal, cache: voiceCache)
        voice.bridge = (self, scope)
        voice.multiplex = hello?.capabilities.remote_mic_channel == true && hello?.rtc != true && hello?.direct_origin == nil
        return voice
    }

    func writeMic(_ packet: Data) async throws {
        guard let writer else { throw Failure.disconnected }
        try await withCheckedThrowingContinuation { sent in
            writer.yield(Outgoing(id: nil, message: .data(packet), sent: sent))
        }
    }

    func matchesEpoch(_ scope: Context) -> Bool {
        epoch == scope.epoch
    }

    func context(_ id: String? = nil) throws -> Context {
        guard let hello else { throw Failure.disconnected }
        let id = id ?? hello.default_connection_id
        if hello.capabilities.connection_runtime_generation == true && generations[id] == nil {
            throw Failure.unknownConnection
        }
        return Context(epoch: epoch, id: id, generation: generations[id])
    }

    /// A hello only seeds its default runtime. Discover secondary connections lazily.
    func resolveContext(_ id: String?) async throws -> Context {
        if let id, let hello, id != hello.default_connection_id,
           hello.capabilities.connection_runtime_generation == true, generations[id] == nil {
            let token = epoch
            let list = try await call(.connectionsList, ThyraRPC.ConnectionsListParams(), as: ThyraRPC.ConnectionsListResult.self)
            guard epoch == token else { throw Failure.disconnected }
            for item in list.connections where item.id != hello.default_connection_id {
                generations[item.id] = item.generation
            }
        }
        return try context(id)
    }

    func rememberTheme(_ theme: ThyraRPC.HostTheme, in scope: Context) {
        reportedTheme = (scope, theme)
    }

    // The bridge keys viewer colors by socket. Enqueue before attach so the
    // first OSC query sees the right defaults. Never block a pane on support
    // for this optional method (older bridges and restricted grants).
    func reportTheme(_ theme: ThyraRPC.HostTheme, viewer: UUID, in scope: Context) {
        guard (try? context()) == scope else { return }
        if let previous = reportedTheme, previous.scope == scope,
           previous.theme.appearance == theme.appearance, previous.theme.foreground == theme.foreground,
           previous.theme.background == theme.background, previous.theme.cursor == theme.cursor,
           previous.theme.palette == theme.palette { return }
        do {
            let reply = try begin(.terminalHostTheme, theme, in: scope)
            reportedTheme = (scope, theme)
            Task {
                do {
                    let result = try await reply.value(ThyraRPC.TerminalHostThemeResult.self)
                    report(.init("session.theme", result.ok ? "applied" : "skipped"), to: viewer)
                } catch { report(.init("session.theme", "unavailable", error: error), to: viewer) }
            }
        } catch { report(.init("session.theme", "failed", error: error), to: viewer) }
    }

    /// The workspace model and sessions share the same default runtime.
    /// Never carry routing information across a socket generation.
    /// A closure check must start after the hint. Older replies may still
    /// satisfy their callers, but may neither refill the index nor clear a newer read.
    func panes(in scope: Context, fresh: Bool = false) async throws -> [ThyraRPC.Pane] {
        guard try context() == scope else { throw Failure.disconnected }
        if !fresh, let paneRead { return try await paneRead.task.value }
        let id = UUID()
        let task = Task {
            defer { if paneRead?.id == id { paneRead = nil } }
            let result = try await call(.paneList, ThyraRPC.PaneListParams(), as: ThyraRPC.PaneListResult.self, in: scope)
            guard try context() == scope else { throw Failure.disconnected }
            guard paneRead?.id == id else { return result.panes }
            paneIndex = Dictionary(result.panes.map { ($0.terminal_id, $0) }, uniquingKeysWith: { _, last in last })
            return result.panes
        }
        paneRead = (id, task)
        return try await task.value
    }

    func resolve(terminal: String, pane: String?, movedFrom: String? = nil, in scope: Context) async throws -> ThyraRPC.Pane? {
        guard try context() == scope else { throw Failure.disconnected }
        if let cached = paneIndex[terminal], pane == nil || cached.pane_id == pane { return cached }
        // Restored windows, pane aliases, and runtime replacements need a fresh lookup.
        let records = try await panes(in: scope)
        return Self.match(records, terminal: terminal, pane: pane, movedFrom: movedFrom)
    }

    static func match(_ records: [ThyraRPC.Pane], terminal: String, pane: String?, movedFrom: String?) -> ThyraRPC.Pane? {
        if let pane {
            if let exact = records.first(where: { $0.pane_id == pane }) { return exact }
            // Moving between workspaces changes the public pane ID. Only
            // trust a terminal learned in this runtime, and only for a move.
            guard let movedFrom else { return nil }
            return records.first { $0.terminal_id == terminal && $0.workspace_id != movedFrom }
        }
        return records.first { $0.terminal_id == terminal } ?? records.first { $0.pane_id == terminal }
    }

    func call<P: Encodable & Sendable, R: Decodable & Sendable>(
        _ method: ThyraRPC.Method, _ params: P, as: R.Type, in context: Context? = nil
    ) async throws -> R {
        try await begin(method, params, in: context).value(R.self)
    }

    func begin(_ method: ThyraRPC.Method, _ params: some Encodable, in context: Context?,
               timeout: Duration? = nil) throws -> Reply {
        try Task.checkCancellation()
        guard let writer, context == nil || context?.epoch == epoch else { throw Failure.disconnected }
        let id = UUID().uuidString
        let request = try ThyraRPC.RpcRequest(id: id, method: method.rawValue, params: convert(params),
                                              connection_id: context?.id, connection_generation: context?.generation)
        let message = try Self.message(request, compress: hello?.capabilities.compressed_envelope == true)
        let (stream, result) = AsyncThrowingStream<Data, any Error>.makeStream()
        let interval = timeout ?? tracker.adaptiveRpcTimeout(options.timeout)
        let deadline = Task { [weak self] in
            do { try await Task.sleep(for: interval) } catch { return }
            await self?.complete(id, .failure(Failure.timedOut))
        }
        result.onTermination = { [weak self] reason in
            if case .cancelled = reason { Task { await self?.complete(id, .failure(CancellationError())) } }
        }
        pending[id] = Pending(context: context, started: .now, deadline: deadline, continuation: result)
        writer.yield(Outgoing(id: id, message: message))
        return Reply(stream: stream)
    }

    func acknowledge(_ ack: ThyraRPC.FrameAck, in context: Context) async throws {
        guard context.epoch == epoch, let writer else { throw Failure.disconnected }
        if hello?.capabilities.terminal_binary_frames == true, let terminal = ack.terminal_id,
           let packet = try? BinaryTerminalCodec.encodeAck(connectionID: context.id, terminalID: terminal,
                                                          seq: ack.seq, generation: context.generation,
                                                          resync: ack.resync == true) {
            // The single ordered writer owns transport failures. A notification
            // must not block the next priority band on URLSession send completion.
            writer.yield(Outgoing(id: nil, message: .data(packet)))
        } else if ack.resync != true && hello?.capabilities.terminal_frame_ack_notify == true {
            let note = ThyraRPC.FrameAckNotification(connection_id: context.id, connection_generation: context.generation,
                                                      method: ThyraRPC.Method.terminalFrameAck.rawValue, params: ack)
            let message = try Self.message(note)
            try await withCheckedThrowingContinuation { sent in
                writer.yield(Outgoing(id: nil, message: message, sent: sent))
            }
        } else {
            let reply = try begin(.terminalFrameAck, ack, in: context, timeout: .seconds(2))
            _ = try await reply.value(ThyraRPC.TerminalFrameAckResult.self)
        }
    }

    private func receiveBinary(_ data: Data) {
        do {
            let packet = try BinaryTerminalCodec.Packet(data)
            guard let scope = try? context(), scope.id == packet.connectionID,
                  subscribers.values.contains(where: { $0.frames && ($0.terminal == nil || $0.terminal == packet.terminalID) })
            else { return }
            do {
                let frame = try packet.decode(using: &dictionaries[packet.terminalID, default: ThyraDictLZ()])
                observeGrid(terminal: frame.terminalID, width: frame.width, height: frame.height,
                            following: frame.follow, in: scope)
                noteFrame(frame.terminalID, index: frame.chunkIndex, total: frame.chunkTotal)
                publish(.binary(scope, frame))
            } catch {
                publish(.invalidFrame(scope, packet.terminalID))
                _ = BridgeDiagnostics.report(error, operation: "binary terminal payload")
            }
        } catch { _ = BridgeDiagnostics.report(error, operation: "binary terminal header") }
    }

    private func receive(_ data: Data, token: UUID) throws {
        guard epoch == token else { return }
        let now = ContinuousClock.now
        let stalled = tracker.missedPings > 0
        tracker.received(at: now)
        receivedAfterHello = true
        if stalled { notifyQuality() }
        let interval = performance.beginInterval("Decode message", id: performance.makeSignpostID())
        defer { performance.endInterval("Decode message", interval) }
        if data.first == 0 {
            // Remote-mic channel packets are never terminal frames. Existing
            // bridges send control replies as JSON and only accept PCM upstream.
            micTake?.receivePacket(data)
            return
        }
        if data.first == 1 {
            receiveBinary(data)
            return
        }
        let jsonData: Data
        if data.first == 3 {
            do { jsonData = try BinaryTerminalCodec.decodeEnvelope(data) }
            catch {
                _ = BridgeDiagnostics.report(error, operation: "compressed envelope")
                return
            }
        } else {
            jsonData = data
        }
        let decoder = JSONDecoder()
        let incoming: Incoming
        do { incoming = try decoder.decode(Incoming.self, from: jsonData) }
        catch {
            _ = BridgeDiagnostics.report(error, operation: "server message")
            return
        }
        switch incoming {
        case .reply(let reply):
            guard let entry = pending[reply.id] else { return }
            let scope = entry.context
            if reply.connection_id != scope?.id || (scope?.generation != nil && reply.connection_generation != scope?.generation) {
                complete(reply.id, .failure(Failure.unexpectedResponse))
            } else {
                tracker.sample(entry.started.duration(to: now))
                notifyQuality()
                if let error = reply.error { complete(reply.id, .failure(error)) }
                else { complete(reply.id, .success(jsonData)) }
            }
        case .push(let push):
            if case .controlMessage(let msg) = push, case .remoteMicControl(let control) = msg.control {
                micTake?.receive(control)
                return
            }
            if let scope = try? context(), scope.matches(push) {
                if case .frameMessage(let message) = push {
                    if case .byteFrame(let frame) = message.terminal {
                        noteFrame(frame.terminal_id, index: frame.chunk_index, total: frame.chunk_total)
                    } else {
                        noteFrame(message.terminal.terminal_id, index: nil, total: nil)
                    }
                } else {
                    invalidatePanes(for: push)
                }
            }
            observeDisplay(push)
            publish(.push(push))
            // session.resync_required invalidates the sidebar snapshot. Only a
            // newer runtime for our own connection invalidates the attachment.
            if let scope = try? context(), push.connection_id == scope.id,
               let generation = scope.generation, let next = push.connection_generation, next > generation {
                lost(token, Failure.disconnected, operation: "runtime changed")
            }
        }
    }

    private func invalidatePanes(for push: ThyraRPC.ServerPush) {
        switch push {
        case .closedMessage(let message):
            let terminal = message.terminal_closed.terminal_id
            attachments[terminal]?.ended = true
            paneIndex[terminal] = nil
            forgetTerminal(terminal)
        case .herdrEventMsg(let event):
            switch event.name {
            case "pane.exited", "pane.closed":
                guard case .string(let pane) = event.data["pane_id"] else { return }
                paneIndex = paneIndex.filter { $0.value.pane_id != pane }
            case "workspace.closed":
                guard case .string(let workspace) = event.data["workspace_id"] else { return }
                paneIndex = paneIndex.filter { $0.value.workspace_id != workspace }
            case "tab.closed":
                guard case .string(let tab) = event.data["tab_id"] else { return }
                paneIndex = paneIndex.filter { $0.value.tab_id != tab }
            case "pane.moved":
                guard let move = try? convert(event.data, to: ThyraRPC.PaneMovedEvent.self) else { return }
                paneIndex = paneIndex.filter { $0.value.pane_id != move.previous_pane_id }
                paneIndex[move.pane.terminal_id] = move.pane
            default: return
            }
        default: return
        }
        paneRead = nil
    }

    private func complete(_ id: String, _ result: Result<Data, any Error>) {
        guard let entry = pending.removeValue(forKey: id) else { return }
        entry.deadline.cancel()
        switch result {
        case .success(let value):
            entry.continuation.yield(value)
            entry.continuation.finish()
        case .failure(let error): entry.continuation.finish(throwing: error)
        }
    }

    var inputTimeout: Duration {
        options.timeout < .seconds(10) ? options.timeout : max(.seconds(45), tracker.adaptiveRpcTimeout(options.timeout))
    }

    private func probe(_ token: UUID, foreground: Bool) async throws {
        let started = ContinuousClock.now
        let adaptive = foreground ? tracker.adaptiveForegroundTimeout : tracker.adaptivePingTimeout
        let timeout = options.timeout < .seconds(10) ? min(adaptive, options.timeout) : adaptive
        do {
            let reply = try begin(.bridgePing, ThyraRPC.BridgePingParams(), in: nil, timeout: timeout)
            guard try await reply.value(ThyraRPC.BridgePingResult.self).ok else { throw Failure.unexpectedResponse }
        } catch Failure.timedOut {
            guard token == epoch else { throw Failure.disconnected }
            if let last = tracker.lastReceivedAt, last >= started { return }
            tracker.missedPing()
            notifyQuality()
            if foreground || tracker.missedPings >= 2 { throw Failure.timedOut }
        }
    }

    private func heartbeat(_ token: UUID) async throws {
        guard token == epoch else { throw Failure.disconnected }
        if probing == nil, let last = tracker.lastReceivedAt, last.duration(to: .now) >= options.heartbeat {
            try await probe(token, foreground: false)
        }
        guard token == epoch else { throw Failure.disconnected }
        // Demoted tiles keep their sticky registration but no longer
        // represent this socket's focus.
        if let pane = attachments.values.first(where: {
            !$0.ended && !$0.viewers.isEmpty && $0.display.registered && !$0.display.windows.isEmpty
        })?.display.pane, let scope = try? context() {
            Task { _ = try? await updatePresence(pane, in: scope) }
        }
    }

    /// A live socket can serve several windows. Only replace it if suspension
    /// broke it, and wake a pending retry without waiting for its backoff.
    func foreground() async {
        guard wanted, connecting == nil, probing == nil else { return }
        guard hello != nil else {
            _ = try? await connect()
            return
        }
        if receivedAfterHello, let last = tracker.lastReceivedAt, last.duration(to: .now) < .seconds(3) { return }
        let token = epoch
        probing = token
        defer { if probing == token { probing = nil } }
        do {
            try await probe(token, foreground: true)
        } catch {
            if !Task.isCancelled { lost(token, error, operation: "foreground", immediate: true) }
        }
    }

    /// Discards the suspended socket and establishes a fresh generation for every live viewer.
    public func resume() {
        guard wanted else { return }
        lost(epoch, Failure.disconnected, operation: "resume", immediate: true)
    }

    public func close() {
        wanted = false
        monitor?.cancel()
        monitor = nil
        reachable = nil
        retry = Retry()
        dictionaries.removeAll()
        previousRuntime = nil
        lost(epoch, Failure.disconnected, operation: "close")
        for subscriber in subscribers.values { subscriber.continuation.finish() }
        subscribers.removeAll()
    }

    private func lost(_ token: UUID, _ error: any Error, operation: StaticString, immediate: Bool = false) {
        guard epoch == token else { return }
        let closeCode = socket?.closeCode.rawValue
        let aborted = (error as NSError).domain == NSPOSIXErrorDomain && (error as NSError).code == ECONNABORTED
        let wake = immediate || probing == token || (aborted && hello != nil)
        probing = nil
        epoch = UUID()
        voiceCache = VoiceStatusCache()
        tracker.connected = false
        tracker.reconnecting = wanted
        tracker.chunks.removeAll()
        lastFrame.removeAll()
        notifyQuality()
        micTake?.sink.finish(throwing: Failure.disconnected)
        micTake = nil
        hello = nil
        connecting?.cancel()
        connecting = nil
        writer?.finish()
        writer = nil
        receiver?.cancel()
        receiver = nil
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        pulse?.cancel()
        pulse = nil
        retryTask?.cancel()
        retryTask = nil
        for id in Array(pending.keys) { complete(id, .failure(error)) }
        attachments.removeAll()
        inputs.removeAll()
        generations.removeAll()
        paneIndex.removeAll()
        paneRead?.task.cancel()
        paneRead = nil
        guard wanted else { return }
        let delay: Duration = wake ? .zero : retry.next(initial: options.initialRetry)
        let reason = BridgeDiagnostics.report(error, operation: String(describing: operation))
        let loss = ThyraDiagnostic("session.reconnecting", operation, error: error, delay: delay,
                                   closeCode: closeCode == 0 ? nil : closeCode)
        for subscriber in subscribers.values { subscriber.report(loss) }
        publish(.offline("Reconnecting. " + reason))
        retryTask = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            _ = try? await self?.retryIfNeeded()
        }
    }

    private func retryIfNeeded() async throws {
        guard wanted, !Task.isCancelled else { return }
        _ = try await connect()
    }

    private func monitorNetwork() {
        guard options.monitorPath, monitor == nil else { return }
        let monitor = NWPathMonitor()
        self.monitor = monitor
        monitor.pathUpdateHandler = { [weak self, weak monitor] path in
            Task { await self?.pathChanged(path, monitor: monitor) }
        }
        monitor.start(queue: DispatchQueue(label: "ThyraKit.network-path"))
    }

    private func pathChanged(_ path: NWPath, monitor: NWPathMonitor?) {
        guard let monitor, self.monitor === monitor else { return }
        networkChanged(reachable: path.status == .satisfied)
    }

    // NWPath describes available routes, not the health of this WebSocket.
    // A VPN can publish many different satisfied paths while TCP remains viable.
    func networkChanged(reachable now: Bool) {
        defer { reachable = now }
        guard reachable == false, now, wanted, retryTask != nil, socket == nil, connecting == nil else { return }
        retryTask?.cancel()
        retryTask = Task { [weak self] in _ = try? await self?.retryIfNeeded() }
    }

    private static func message(_ value: some Encodable, compress: Bool = false) throws -> URLSessionWebSocketTask.Message {
        let json = try JSONEncoder().encode(value)
        if compress, let envelope = BinaryTerminalCodec.encodeEnvelope(json) {
            return .data(envelope)
        }
        return .string(String(decoding: json, as: UTF8.self))
    }

    private static func data(_ message: URLSessionWebSocketTask.Message) throws -> Data {
        switch message {
        case .string(let string): Data(string.utf8)
        case .data(let data): data
        @unknown default: throw Failure.unexpectedResponse
        }
    }
}

private let performance = OSSignposter(subsystem: "fun.yubo.thyra", category: .pointsOfInterest)
