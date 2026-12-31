import Foundation
import SessionKit
import Synchronization

struct VerifiedPaneSendInputResult: Decodable, Sendable {
    let type: String
    let ok: Bool?

    var isValid: Bool {
        type == "ok" && ok != false
    }
}

public actor ThyraSession: TerminalSession {
    public nonisolated let id = UUID()
    public nonisolated let descriptor: SessionDescriptor
    public nonisolated let events: AsyncStream<SessionEvent>
    public nonisolated let prefersSemanticKeys = true
    public nonisolated let keepsLocalHistory = true
    private nonisolated let liveScrollCacheKey: Mutex<String>

    /// Cache key scoped to server profile, runtime generation, terminal address,
    /// creation timestamp, and stream incarnation so replacement runtimes or
    /// recycled terminal IDs cleanly isolate scrollback transcripts.
    public nonisolated var scrollCacheKey: String {
        liveScrollCacheKey.withLock { $0 }
    }

    private var terminalCreatedMS: Int?
    private var streamIncarnation: UInt64 = 0

    private static func makeScrollCacheKey(
        profile: UUID?,
        context: ThyraConnection.Context?,
        terminal: String,
        createdMS: Int?,
        incarnation: UInt64
    ) -> String {
        let profilePart = profile?.uuidString ?? "local"
        let runtimePart: String
        if let context {
            let gen = context.generation.map(String.init) ?? context.epoch.uuidString
            runtimePart = "\(context.id)#\(gen)"
        } else {
            runtimePart = "pending"
        }
        let createdPart = createdMS.map(String.init) ?? "u"
        return "thyra:\(profilePart):\(runtimePart):\(terminal):\(createdPart):\(incarnation)"
    }

    private func refreshScrollCacheKey(bumpIncarnation: Bool = false) {
        if bumpIncarnation { streamIncarnation &+= 1 }
        let key = Self.makeScrollCacheKey(
            profile: descriptor.profileID,
            context: streamContext ?? context,
            terminal: terminal,
            createdMS: terminalCreatedMS,
            incarnation: streamIncarnation
        )
        liveScrollCacheKey.withLock { $0 = key }
    }

    /// Only a confirmed removal permits navigation. A stream ending leaves
    /// the pane's fate unknown. The associated reason is a diagnostic code.
    public enum Closure: Sendable, Equatable {
        case paneClosed(pane: String, workspace: String?)
        case streamEnded(String)
    }

    /// Nil during transport loss and join retries. Only a final remote
    /// classification is retained here.
    public private(set) var closure: Closure?
    /// True during transport loss or stream recovery. A parked session
    /// recovers on socket readiness without attaching a terminal.
    public private(set) var isReconnecting = false
    private var reconnectingHandler: (@MainActor @Sendable (Bool) -> Void)?
    private var closureHandler: (@MainActor @Sendable (Closure) -> Void)?
    private var identityHandler: (@MainActor @Sendable (String, String, String?) -> Void)?
    private var streamRetries: [ContinuousClock.Instant] = []
    private var retryReason: String?

    /// Delivers the current state immediately, then each transition.
    public func setReconnectingHandler(_ handler: (@MainActor @Sendable (Bool) -> Void)?) async {
        reconnectingHandler = handler
        await handler?(isReconnecting)
    }

    private func updateReconnecting(_ value: Bool) async {
        guard isReconnecting != value else { return }
        isReconnecting = value
        await reconnectingHandler?(value)
    }

    /// Late subscribers also receive the final classification. Local close
    /// does not produce a remote closure.
    public func setClosureHandler(_ handler: (@MainActor @Sendable (Closure) -> Void)?) async {
        closureHandler = handler
        if let closure { await handler?(closure) }
    }

    /// Reports stable pane ID, current terminal ID and workspace ID, in order.
    public func setIdentityHandler(_ handler: (@MainActor @Sendable (String, String, String?) -> Void)?) async {
        identityHandler = handler
        if let pane { await handler?(pane, terminal, workspace) }
    }

    private let output: AsyncStream<SessionEvent>.Continuation
    private let connection: ThyraConnection
    private let report: @Sendable (ThyraDiagnostic) -> Void
    private var listener: Task<Void, Never>?
    private var attaching: Task<Void, Never>?
    private var resync: Task<Void, Never>?
    private var context: ThyraConnection.Context?
    private var terminal: String
    private let initialPane = Mutex<String?>(nil)
    private var resolvedPane: String?
    private var pane: String? { resolvedPane ?? initialPane.withLock { $0 } }
    private var workspace: String?
    private var identityContext: ThyraConnection.Context?

    private func moveOrigin(in scope: ThyraConnection.Context) -> String? {
        guard let known = identityContext, known.id == scope.id,
              known == scope || (known.generation != nil && known.generation == scope.generation) else { return nil }
        return workspace
    }
    private var linkFrame: String?
    private var lowBandwidth = false
    private var streamContext: ThyraConnection.Context?
    private var awaitingRepaint = false
    private var qualityHandler: (@MainActor @Sendable (LinkQuality) -> Void)?
    public private(set) var voiceAgent: String?
    private var agentHandler: (@MainActor @Sendable (String?) -> Void)?

    public func setVoiceAgentHandler(_ handler: @escaping @MainActor @Sendable (String?) -> Void) async {
        agentHandler = handler
        await handler(voiceAgent)
    }

    private func updateAgent(_ name: String?) {
        guard name != voiceAgent else { return }
        voiceAgent = name
        Task { [agentHandler] in await agentHandler?(name) }
    }
    private var viewerTheme: ThyraRPC.HostTheme?

    public func setLinkQualityHandler(_ handler: (@MainActor @Sendable (LinkQuality) -> Void)?) {
        qualityHandler = handler
        if handler != nil {
            Task { [weak self] in
                guard let self else { return }
                let current = await self.currentLinkQuality()
                await self.reportQuality(current)
            }
        }
    }

    private func reportQuality(_ value: LinkQuality) async {
        // The outbox wakes on a connected transition. Don't retry into a
        // half-open session before terminal.attach has acknowledged the pane.
        if value.connected, started, !attached, presentation != .parked { return }
        await qualityHandler?(value)
    }

    public func currentLinkQuality() async -> LinkQuality {
        await connection.linkQuality(for: terminal)
    }

    public func setLowBandwidthMode(_ enabled: Bool) {
        guard lowBandwidth != enabled else { return }
        lowBandwidth = enabled
        if attached, let context {
            Task { [connection, terminal] in await connection.setLowBandwidth(enabled, terminal: terminal, in: context) }
        }
    }

    public func setViewerTheme(_ theme: ThyraRPC.HostTheme) async {
        viewerTheme = theme
        if let context, attached, presentation != .parked, !closed {
            await connection.reportTheme(theme, viewer: id, in: context)
        }
    }

    private var size = TerminalSize.default
    private var assembler = TerminalStream()
    private var started = false
    private var closed = false
    private var attached = false
    private var previouslyAttached = false
    private var retry = ThyraConnection.Retry()
    private var retryTask: Task<Void, Never>?
    // A speculative attach is a passive viewer until a mounted window opts in.
    private enum Presentation { case watching, active, parked }
    public enum DisplayMode: String, Codable, Sendable { case control, view }
    private var mode = DisplayMode.control
    private var controlsDisplay = false
    private var openedControl = false
    /// Set while a person is opening the pane: attaching then takes control.
    /// A later reconnect by itself only resumes it.
    var openingUntil: ContinuousClock.Instant?
    private static let openingGrace: Duration = .seconds(30)
    /// The first connection may take long; its attach still opens the pane.
    private static let openingLimit: Duration = .seconds(3600)
    private var opening: Bool { openingUntil.map { $0 > .now } ?? false }
    /// This session controlled the pane when its connection dropped.
    private var controlledBeforeLoss = false
    /// An explicit fit requested before the stream was attached.
    private var takeOnAttach = false
    private var controlHandler: (@MainActor @Sendable (Bool) -> Void)?
    private var presentation = Presentation.watching
    /// Last accepted wire grid. Adopt this request before activating a follower.
    public private(set) var frameSize: TerminalSize?
    private var scrollPosition: TerminalScrollPosition?
    private var frameSizeHandler: (@MainActor @Sendable (TerminalSize) -> Void)?
    private var following = true
    private var followHandler: (@MainActor @Sendable (Bool) -> Void)?
    private var peerDisplayHandler: (@MainActor @Sendable (Set<String>) -> Void)?
    private var pinnedHandler: (@MainActor @Sendable (Bool) -> Void)?

    init(descriptor: SessionDescriptor, connection: ThyraConnection,
         onDiagnostic: (@Sendable (UUID, ThyraDiagnostic) -> Void)? = nil) throws {
        report = { [id] event in onDiagnostic?(id, event) }
        guard let target = descriptor.target, !target.isEmpty else { throw ThyraClient.Failure.invalidTerminal }
        self.descriptor = descriptor
        terminal = target
        liveScrollCacheKey = Mutex(Self.makeScrollCacheKey(
            profile: descriptor.profileID,
            context: nil,
            terminal: target,
            createdMS: nil,
            incarnation: 0
        ))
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

    /// Warm only the transport. The first terminal request needs a mounted grid.
    public func prepareViewer() async { _ = try? await connection.connect() }

    public enum Role: Sendable { case lead, follower }
    public private(set) var role: Role = .lead
    private var surface: TerminalSize?
    private var stagePanes = Set<String>()

    /// Set before start, or change roles on an attached stage. Promotion is
    /// local only. Call focus() separately on an explicit activation.
    public func setRole(_ role: Role) async {
        guard !closed, self.role != role else { return }
        self.role = role
        if role == .follower {
            if let context { await connection.demote(viewer: id, terminal: terminal, in: context) }
            await updateControl(false)
        }
    }

    /// Whole-tab grid to send on the next controlling attach. Set nil when
    /// leaving the split stage. This never resizes an existing stream.
    public func setSurface(_ surface: TerminalSize?, members: Set<String> = []) {
        self.surface = surface?.clamped
        stagePanes = members
    }

    /// Update the next display request without sending a resize.
    public func adoptRequest(size: TerminalSize) { self.size = size.clamped }

    /// Throttle a live tile (typically 100 ms). Use zero for full rate.
    public func setMinimumFrameInterval(milliseconds: Int) async throws {
        guard let context, attached else { throw ThyraClient.Failure.disconnected }
        try await connection.setMinimumFrameInterval(milliseconds: milliseconds, terminal: terminal, in: context)
    }

    /// Record the first snapshot synchronously so presentation cannot race
    /// a task delivering it. Live resolutions and moves always take priority.
    public nonisolated func adoptPaneIdentity(_ id: String) {
        initialPane.withLock { if $0 == nil { $0 = id } }
    }

    public func preparePresentation(active: Bool, mode: DisplayMode, restored: Bool = false, paneID: String? = nil) {
        guard !started else { return }
        if let paneID { adoptPaneIdentity(paneID) }
        openedControl = restored
        self.mode = mode
        presentation = active ? .active : .parked
        openingUntil = active ? .now + Self.openingLimit : nil
    }

    public func start(size: TerminalSize) async throws {
        guard !started, !closed else { throw ThyraClient.Failure.alreadyAttached }
        started = true
        self.size = size.clamped
        report(.init("session.connecting", "start"))
        output.yield(.status("Connecting"))
        let updates = await connection.subscribe(id, frames: false, terminal: terminal, report: report)
        do {
            do {
                try await connection.connect()
            } catch {
                // The shared connection owns handshake backoff. Count its initial
                // offline event and three retries without starting another socket.
                await updateReconnecting(true)
                var failures = 0
                for await update in updates {
                    if case .ready = update { break }
                    if case .offline = update {
                        failures += 1
                        if failures == 4 { throw error }
                    }
                }
                try Task.checkCancellation()
            }
            let context = try await connection.context()
            guard !closed else { throw CancellationError() }
            let initial = await activate(context)
            listener = Task { [weak self] in
                for await update in updates {
                    guard let self else { return }
                    await self.receive(update)
                }
                if !Task.isCancelled {
                    // A finished subscription (unlike .offline) cannot recover.
                    await self?.finish(reason: ThyraClient.Failure.disconnected.localizedDescription,
                                       cause: "connection closed", classification: .streamEnded("connection_closed"))
                }
            }
            await initial.value
        } catch {
            await finish(reason: error.localizedDescription, cause: "startup", error: error, classification: .streamEnded("startup"))
            throw error
        }
    }

    private func activate(_ next: ThyraConnection.Context, resolve: Bool = true) async -> Task<Void, Never> {
        if next == context, let attaching { return attaching }
        if presentation == .parked {
            let runtimeChanged = (streamContext ?? context).map { $0.id != next.id || $0.generation != next.generation } ?? false
            context = next
            attaching = nil
            if runtimeChanged {
                assembler = TerminalStream()
                streamContext = nil
                terminalCreatedMS = nil
                output.yield(.reset)
            }
            refreshScrollCacheKey(bumpIncarnation: runtimeChanged)
            await updateReconnecting(false)
            return Task {}
        }
        context = next
        attached = false
        preloading = false
        preloadGeneration &+= 1
        linkFrame = nil
        let runtimeChanged = streamContext != nil && (streamContext?.id != next.id || streamContext?.generation != next.generation)
        if runtimeChanged {
            assembler = TerminalStream()
            terminalCreatedMS = nil
            output.yield(.reset)
        }
        streamContext = next
        refreshScrollCacheKey(bumpIncarnation: runtimeChanged)
        retryTask?.cancel()
        resync?.cancel()
        let task = Task {
            do {
                // pane_id and terminal_id can differ, and a replacement terminal keeps its pane.
                let requestedPane = pane
                var record = resolve ? (try? await connection.resolve(
                    terminal: terminal, pane: requestedPane, movedFrom: moveOrigin(in: next), in: next)) : nil
                // A snapshot can supply the missing ID while pane.list is in flight.
                if resolve, requestedPane == nil, let pane, record?.pane_id != pane {
                    record = try? await connection.resolve(terminal: terminal, pane: pane, in: next)
                }
                guard context == next, !closed, !Task.isCancelled else { return }
                if let record {
                    identityContext = next
                    resolvedPane = record.pane_id
                    let replaced = terminal != record.terminal_id
                        || (record.terminal_created_ms != nil && terminalCreatedMS != nil && record.terminal_created_ms != terminalCreatedMS)
                    if replaced {
                        assembler = TerminalStream()
                        output.yield(.reset)
                    }
                    terminal = record.terminal_id
                    if let created = record.terminal_created_ms { terminalCreatedMS = created }
                    refreshScrollCacheKey(bumpIncarnation: replaced)
                    await emit(record)
                } else if resolve, let pane {
                    // A saved terminal number may already belong to a different
                    // pane. Confirm identity before letting the outbox resume.
                    await confirmGone(in: next, hint: pane, streamEnded: true)
                    return
                }
                let caps = await connection.hello?.capabilities
                guard context == next, !closed, !Task.isCancelled else { return }
                if presentation == .parked {
                    attaching = nil
                    await updateReconnecting(false)
                    return
                }
                let controlling = role == .lead && presentation == .active && mode == .control
                // A person opening or returning to a pane controls it, unless
                // the bridge finds another client typing there now. A reconnect
                // joins: it resumes this device's own display claim and
                // otherwise follows the current grid until typing, pasting or
                // an explicit fit takes it (focusForTyping / focus(explicit:)).
                let intent: ThyraRPC.TerminalAttachParamsDisplay? = controlling ? (opening ? .take : .join) : nil
                let canResume = caps?.terminal_frame_resume == true || caps?.terminal_stream_delta_v2 == true
                assembler.continuous = caps?.terminal_stream_continuous == true
                assembler.restart(resuming: canResume)
                let requestedBandwidth = lowBandwidth
                _ = try await connection.attach(viewer: id, terminal: terminal, pane: pane, size: size,
                                                             context: next, display: intent, surface: controlling ? surface : nil,
                                                             resumeSeq: assembler.lastSeq,
                                                             lowBandwidth: requestedBandwidth, theme: viewerTheme)
                guard context == next, !closed, !Task.isCancelled else { return }
                if controlling {
                    openedControl = true
                    openingUntil = openingUntil.map { min($0, .now + Self.openingGrace) }
                }
                attached = true
                // Settings may have changed during an unusually long attach.
                // reportTheme deduplicates against the inline or legacy theme.
                if let viewerTheme { await connection.reportTheme(viewerTheme, viewer: id, in: next) }
                if requestedBandwidth != lowBandwidth {
                    Task { [connection, terminal, lowBandwidth] in
                        await connection.setLowBandwidth(lowBandwidth, terminal: terminal, in: next)
                    }
                }
                if awaitingRepaint {
                    awaitingRepaint = false
                    requestFullFrame(in: next)
                }
                report(.init("session.connected", previouslyAttached ? "reattached" : "attached"))
                previouslyAttached = true
                retryReason = nil
                retry = ThyraConnection.Retry()
                await updateReconnecting(false)
                guard context == next, !closed, !Task.isCancelled else { return }
                output.yield(.status(nil))
                if qualityHandler != nil { await reportQuality(currentLinkQuality()) }
                if presentation == .parked {
                    await park(in: next)
                } else if role == .follower {
                    await connection.demote(viewer: id, terminal: terminal, in: next)
                } else if presentation == .active && mode == .control {
                    await connection.present(viewer: id, terminal: terminal, pane: pane, size: size, take: false, in: next)
                    openedControl = true
                    if takeOnAttach {
                        takeOnAttach = false
                        await focus(explicit: true)
                    } else if controlledBeforeLoss, await connection.isVacant(terminal: terminal) {
                        // The bridge restarted and forgot who controlled it.
                        await focus()
                    }
                    controlledBeforeLoss = false
                } else if controlling && mode == .view {
                    await connection.releaseDisplay(viewer: id, terminal: terminal, in: next)
                }
            } catch {
                // A terminal_closed push can precede the failed attach reply.
                // Its handler (or the next socket's ready) owns recovery.
                let ended = await connection.streamEnded(terminal: terminal, in: next)
                guard !ended, !closed, context == next, !Task.isCancelled else { return }
                report(.init("session.status", "terminal.attach", error: error))
                await connection.detach(viewer: id, terminal: terminal, context: next)
                if !previouslyAttached {
                    await retryStream(reason: "startup", in: next, error: error)
                } else if let retryReason { await retryStream(reason: retryReason, in: next) }
                else { await scheduleRetry(in: next) }
            }
        }
        attaching = task
        return task
    }

    private func scheduleRetry(in failed: ThyraConnection.Context) async {
        guard context == failed, !closed else { return }
        retryTask?.cancel()
        // Stream-only retries stay silent until the rolling budget is spent.
        if retryReason == nil { output.yield(.status("Reconnecting")) }
        let delay = retry.next(initial: .milliseconds(250))
        report(.init("session.reconnecting", "retry attach", delay: delay))
        retryTask = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            await self?.retryAttach(in: failed)
        }
        await updateReconnecting(true)
    }

    private func retryAttach(in failed: ThyraConnection.Context) async {
        guard context == failed, !closed else { return }
        attaching = nil
        retryTask = nil
        _ = await activate(failed)
    }

    private func receive(_ update: ThyraConnection.Update) async {
        guard !closed else { return }
        switch update {
        case .quality(let value):
            await reportQuality(value)
        case .binary(let scope, let frame):
            guard scope == context, frame.terminalID == terminal, presentation != .parked || preloading else { return }
            let result = assembler.apply(frame)
            await render(result, width: frame.width, height: frame.height, link: frame.linkFrame,
                         follow: frame.follow, history: frame.history, in: scope)
        case .invalidFrame(let scope, let target):
            guard scope == context, target == terminal, presentation != .parked || preloading else { return }
            if assembler.loseBase() == .resync { requestFullFrame(in: scope) }
        case .display(let scope, let controls):
            if context == scope {
                await updateControl(controls)
            }
        case .offline(let status):
            attaching?.cancel()
            attaching = nil
            retryTask?.cancel()
            retryTask = nil
            retryReason = nil
            streamRetries.removeAll()
            context = nil
            attached = false
            preloading = false
            preloadGeneration &+= 1
            resync?.cancel()
            output.yield(.status(status))
            await updateReconnecting(true)
            if controlsDisplay { controlledBeforeLoss = true }
            await updateControl(false)
        case .ready(let context, _):
            _ = await activate(context)
        case .push(let push):
            if case .controlMessage(let message) = push, case .pauseConnectionControl(let pause) = message.control {
                report(.init("session.status", "pause_connection"))
                output.yield(.status(pause.reason ?? pause.type))
                return
            }
            guard let context, context.matches(push) else { return }
            switch push {
            case .frameMessage(let message) where message.terminal.terminal_id == terminal && (presentation != .parked || preloading):
                let frame = message.terminal
                let result = assembler.apply(frame)
                await render(result, width: frame.width, height: frame.height, link: frame.linkFrame,
                             follow: frame.follow == true, history: frame.history, in: context)
            case .closedMessage(let message) where message.terminal_closed.terminal_id == terminal:
                let end = message.terminal_closed
                if let replacement = end.replacement_terminal_id, replacement != terminal {
                    await follow(replacement, paneID: end.pane_id ?? pane, in: context)
                } else if end.reason == "terminal_gone" || end.reason == "terminal_replaced" {
                    await confirmGone(in: context, hint: end.pane_id, streamEnded: true)
                } else if retryTask == nil {
                    await retireStream(in: context)
                    await retryStream(reason: end.reason ?? "stream_closed", in: context)
                }
            case .herdrEventMsg(let event): await receive(event, in: context)
            default: break
            }
        }
    }

    private func requestFullFrame(in context: ThyraConnection.Context) {
        linkFrame = nil
        resync?.cancel()
        resync = retryFullFrame(connection, terminal: terminal, context: context)
    }

    private func render(_ update: TerminalStream.Update, width: Int, height: Int, link: String?, follow: Bool,
                        history: ThyraRPC.TerminalHistoryViewport?, in context: ThyraConnection.Context) async {
        switch update {
        case .output(let data, let reset, let seq):
            linkFrame = link
            let grid = TerminalSize(columns: width, rows: height)
            if grid != frameSize, width > 0, height > 0 {
                frameSize = grid
                await frameSizeHandler?(grid)
            }
            if follow != following {
                following = follow
                await followHandler?(follow)
            }
            resync?.cancel()
            resync = nil
            // No renderer shows a preload. The assembler keeps it for requestRepaint.
            if !preloading {
                if reset {
                    awaitingRepaint = false
                    output.yield(.reset)
                }
                if !data.isEmpty { output.yield(.output(data)) }
            }
            // Position-only changes belong after the bytes they describe.
            let position = history.flatMap { h -> TerminalScrollPosition? in
                guard h.rows == height, h.cols == width, h.rows > 0, h.total >= h.rows else { return nil }
                return .init(top: h.top, maximum: h.total - h.rows)
            }
            if position != scrollPosition {
                scrollPosition = position
                output.yield(.scrollPosition(position))
            }
            if let seq {
                try? await connection.acknowledge(.init(terminalID: terminal, sequence: seq), in: context)
            }
        case .resync: requestFullFrame(in: context)
        case .ignored: break
        }
    }

    private func retireStream(in scope: ThyraConnection.Context) async {
        attaching?.cancel()
        attaching = nil
        retryTask?.cancel()
        retryTask = nil
        resync?.cancel()
        attached = false
        preloading = false
        preloadGeneration &+= 1
        // A remote close retires the decoder dictionary as well as the
        // attachment. Never resume a replacement from that sequence.
        assembler = TerminalStream()
        refreshScrollCacheKey(bumpIncarnation: true)
        linkFrame = nil
        await updateControl(false)
        await connection.detach(viewer: id, terminal: terminal, context: scope)
    }

    private func retryStream(reason: String, in scope: ThyraConnection.Context, error: (any Error)? = nil) async {
        guard context == scope, !closed, (try? await connection.context()) == scope else { return }
        let now = ContinuousClock.now
        streamRetries.removeAll { $0.duration(to: now) >= .seconds(30) }
        guard streamRetries.count < 3 else {
            await finish(reason: error?.localizedDescription ?? reason,
                         cause: error == nil ? ThyraDiagnostic.exitReason(reason) : "startup",
                         error: error, classification: .streamEnded(reason))
            return
        }
        streamRetries.append(now)
        retryReason = reason
        await scheduleRetry(in: scope)
    }

    private func follow(_ replacement: String, paneID: String?, in scope: ThyraConnection.Context) async {
        await retireStream(in: scope)
        guard context == scope, !closed else { return }
        identityContext = scope
        terminal = replacement
        terminalCreatedMS = nil
        refreshScrollCacheKey(bumpIncarnation: true)
        output.yield(.reset)
        resolvedPane = paneID
        retryReason = nil
        await updateReconnecting(true)
        if let pane { await identityHandler?(pane, terminal, workspace) }
        guard context == scope, !closed else { return }
        _ = await activate(scope, resolve: false)
    }

    /// An event is a hint, including terminal_gone. Only a successful,
    /// post-hint list on the same socket and runtime can confirm absence.
    private func confirmGone(in scope: ThyraConnection.Context, hint: String?, streamEnded: Bool) async {
        let records: [ThyraRPC.Pane]
        do {
            records = try await connection.panes(in: scope, fresh: true)
        } catch {
            guard !closed, context == scope else { return }
            await retireStream(in: scope)
            retryReason = nil
            await scheduleRetry(in: scope)
            return
        }
        guard !closed, context == scope, (try? await connection.context()) == scope else { return }
        let live = ThyraConnection.match(records, terminal: terminal, pane: pane ?? hint,
                                         movedFrom: moveOrigin(in: scope))
        guard let live else {
            await finish(reason: "terminal_gone", cause: "terminal_gone",
                         classification: .paneClosed(pane: pane ?? hint ?? terminal, workspace: workspace))
            return
        }
        if live.terminal_id != terminal {
            workspace = live.workspace_id
            await follow(live.terminal_id, paneID: live.pane_id, in: scope)
        } else {
            identityContext = scope
            resolvedPane = live.pane_id
            await emit(live)
            if streamEnded {
                await retireStream(in: scope)
                await scheduleRetry(in: scope)
            }
        }
    }

    private func emit(_ record: ThyraRPC.Pane) async {
        workspace = record.workspace_id
        if let created = record.terminal_created_ms, terminalCreatedMS != created {
            let changed = terminalCreatedMS != nil
            terminalCreatedMS = created
            refreshScrollCacheKey(bumpIncarnation: changed)
        }
        await identityHandler?(record.pane_id, terminal, workspace)
        updateAgent(record.agent)
        output.yield(.title(record.label ?? record.terminal_title_stripped ?? record.title ?? descriptor.title))
        output.yield(.agentState(record.agent_status))
    }

    private func receive(_ event: ThyraRPC.HerdrEventMsg, in scope: ThyraConnection.Context) async {
        let target = pane ?? terminal
        switch event.name {
        case "terminal.input_echo":
            guard presentation != .parked, let echo = try? convert(event.data, to: ThyraRPC.TerminalInputEchoEvent.self),
                  echo.terminal_id == terminal, echo.seq > 0 else { return }
            output.yield(.inputEcho(echo.seq))
        case "collaboration.display":
            guard let owners = try? convert(event.data, to: ThyraRPC.CollaborationDisplayEvent.self),
                  let local = await connection.hello?.participant_id else { return }
            if role == .lead, let peerDisplayHandler {
                await peerDisplayHandler(Set(owners.display_owners.compactMap {
                    $0.participant_id == local ? nil : $0.pane_id
                }))
            }
            if let pinnedHandler {
                let watched = stagePanes.isEmpty ? (pane.map { Set([$0]) } ?? []) : stagePanes
                let pinned = owners.display_owners.contains {
                    $0.pinned && $0.participant_id != local && watched.contains($0.pane_id)
                }
                await pinnedHandler(pinned)
            }
        case "pane.exited", "pane.closed":
            guard event.data["pane_id"] == .string(target) else { return }
            await confirmGone(in: scope, hint: target, streamEnded: false)
        case "workspace.closed":
            guard let workspace, event.data["workspace_id"] == .string(workspace) else { return }
            await confirmGone(in: scope, hint: pane, streamEnded: false)
        case "pane.moved":
            guard let move = try? convert(event.data, to: ThyraRPC.PaneMovedEvent.self),
                  move.previous_pane_id == target || move.pane.terminal_id == terminal else { return }
            let record = move.pane
            if record.terminal_id != terminal || record.pane_id != pane {
                workspace = record.workspace_id
                await follow(record.terminal_id, paneID: record.pane_id, in: scope)
            } else {
                await emit(record)
            }
        case "pane.agent_status_changed":
            guard let status = try? convert(event.data, to: ThyraRPC.PaneAgentStatusChangedEvent.self),
                  status.pane_id == target else { return }
            if let name = status.agent { updateAgent(name) }
            output.yield(.agentState(status.agent_status))
            if let title = status.title { output.yield(.title(title)) }
        case "pane.agent_detected":
            guard let agent = try? convert(event.data, to: ThyraRPC.PaneAgentDetectedEvent.self),
                  agent.pane_id == target else { return }
            updateAgent(agent.released == true ? nil : agent.agent)
            if let status = agent.final_status { output.yield(.agentState(status)) }
        default:
            if let value = event.data["pane"], let record = try? convert(value, to: ThyraRPC.Pane.self),
               record.pane_id == target { await emit(record) }
            else if event.data["pane_id"] == .string(target) {
                if case .string(let title) = event.data["label"] ?? event.data["title"] { output.yield(.title(title)) }
            }
        }
    }

    static func pasteParams(_ text: String, pane: String) -> ThyraRPC.PaneSendInputParams {
        let normalized = text
            .replacingOccurrences(of: "\r\n", with: "\r")
            .replacingOccurrences(of: "\n", with: "\r")
            .replacingOccurrences(of: "\u{2028}", with: "\r")
            .replacingOccurrences(of: "\u{2029}", with: "\r")
        return .init(text: normalized, keys: [], pane_id: pane)
    }

    /// Linear-time stack-based stripping of nested bracketed-paste markers
    /// (`ESC[200~` and `ESC[201~`) matching the server sanitizer.
    public nonisolated static func stripBracketedPasteMarkers(_ text: String) -> String {
        let open: [UInt8] = [0x1b, 0x5b, 0x32, 0x30, 0x30, 0x7e]
        let close: [UInt8] = [0x1b, 0x5b, 0x32, 0x30, 0x31, 0x7e]
        var out: [UInt8] = []
        out.reserveCapacity(text.utf8.count)
        for byte in text.utf8 {
            out.append(byte)
            if byte == 0x7e, out.count >= 6 {
                let tail = out[(out.count - 6)...]
                if tail.elementsEqual(open) || tail.elementsEqual(close) {
                    out.removeLast(6)
                }
            }
        }
        return String(decoding: out, as: UTF8.self)
    }

    public nonisolated static func sanitizedTypedText(_ text: String) -> String {
        var out = String()
        out.reserveCapacity(text.count)
        for scalar in text.unicodeScalars {
            if scalar == "\t" {
                out.append(" ")
            } else if scalar.value < 0x20 || (scalar.value >= 0x7f && scalar.value <= 0x9f) {
                continue
            } else {
                out.unicodeScalars.append(scalar)
            }
        }
        return out
    }

    public func paste(_ text: String) async {
        guard !text.isEmpty else { return }
        await focus()
        await pastePreservingDisplay(text)
    }

    public func pastePreservingDisplay(_ text: String) async {
        do { try await insertTranscript(text) }
        catch { output.yield(.status(error.localizedDescription)) }
    }

    /// Shared validation and parameter construction for insert-only paste calls
    /// (`ThyraSession.insertTranscript` and `ThyraSessionProvider.sendInput`).
    public nonisolated static func validatedPasteInputParams(
        _ text: String,
        pane: String,
        supportsPasteControl: Bool
    ) throws -> ThyraRPC.PaneSendInputParams {
        let normalized = Self.pasteParams(text, pane: pane).text ?? ""
        guard !Self.stripBracketedPasteMarkers(normalized).isEmpty else {
            throw ThyraRPC.RpcError(
                code: "invalid_params",
                current_etag: nil,
                message: "Paste contained only bracketed-paste markers"
            )
        }
        let needsBracketedPaste = normalized.unicodeScalars.contains {
            $0.value < 0x20 || ($0.value >= 0x7f && $0.value <= 0x9f)
        }
        if needsBracketedPaste && !supportsPasteControl {
            throw ThyraRPC.RpcError(
                code: "unsupported",
                current_etag: nil,
                message: "Server does not support bracketed-paste safety enforcement"
            )
        }
        return ThyraRPC.PaneSendInputParams(
            text: normalized,
            keys: [],
            paste: true,
            require_bracketed_paste: needsBracketedPaste ? true : nil,
            pane_id: pane
        )
    }

    private nonisolated static func isUncertainSubmissionRpcError(_ rpc: ThyraRPC.RpcError) -> Bool {
        rpc.code == "connection_changed_during_request" || rpc.message.contains("[partial_submission]")
    }

    internal nonisolated static func awaitPaneSendInputReply(_ reply: ThyraConnection.Reply) async throws {
        do {
            let result = try await reply.value(VerifiedPaneSendInputResult.self)
            guard result.isValid else { throw PartialSubmission() }
        } catch let rpc as ThyraRPC.RpcError {
            if isUncertainSubmissionRpcError(rpc) { throw PartialSubmission() }
            throw rpc
        } catch {
            // Request was already written onto the transport; treat ambiguous
            // post-dispatch transport/cancellation failures as uncertain delivery.
            throw PartialSubmission()
        }
    }

    /// Leave Enter to the user. A failed fast upload must retain its take
    /// until the pane acknowledges the insertion. Multiline/control inserts
    /// require live bracketed paste mode so newlines never execute commands.
    public func insertTranscript(_ text: String, to expectedPane: String? = nil) async throws {
        guard !text.isEmpty else { return }
        guard attached, let context else { throw ThyraClient.Failure.disconnected }
        guard let pane else { throw ThyraClient.Failure.invalidTerminal }
        if let expectedPane, pane != expectedPane { throw ThyraClient.Failure.invalidTerminal }
        let caps = await connection.hello?.capabilities
        let params = try Self.validatedPasteInputParams(
            text,
            pane: pane,
            supportsPasteControl: caps?.pane_send_input_paste_control == true
        )
        try await connection.orderedInput(terminal, in: context) { client in
            let reply = try client.begin(.paneSendInput, params, in: context, timeout: client.inputTimeout)
            try await Self.awaitPaneSendInputReply(reply)
        }
    }

    /// Keep the entire submission on one ordered input lane and execute BOTH
    /// pasted and single-line typed submissions as a single atomic server-side
    /// `pane.send_input` transaction (holding the bridge's per-terminal lock
    /// across text write, quiet gap, mode recheck, and semantic Enter).
    /// Ambiguous failures after wire dispatch always become `PartialSubmission`
    /// so the outbox never automatically replays an already-executed command.
    public func submitPrompt(_ text: String, asPaste: Bool) async throws {
        guard !text.isEmpty else { return }
        guard let paneID = pane else { throw ThyraClient.Failure.invalidTerminal }
        let pasteAgent = ["codex", "cursor", "cursor-agent", "grok", "grok-build", "grok-agent"]
            .contains(voiceAgent?.lowercased() ?? "")
        let hasLineBreak = text.contains { $0.isNewline || $0 == "\u{2028}" || $0 == "\u{2029}" }
        let paste = pasteAgent || asPaste || hasLineBreak
        let body: String
        if paste {
            let normalized = Self.pasteParams(text, pane: paneID).text ?? ""
            guard !Self.stripBracketedPasteMarkers(normalized).isEmpty else {
                throw ThyraRPC.RpcError(
                    code: "invalid_params",
                    current_etag: nil,
                    message: "Prompt contained only bracketed-paste markers"
                )
            }
            body = normalized
        } else {
            let typed = Self.sanitizedTypedText(text)
            guard !typed.isEmpty else {
                throw ThyraRPC.RpcError(code: "invalid_params", current_etag: nil, message: "Prompt contained no printable characters")
            }
            body = typed
        }
        await focusForTyping()
        guard let context, attached, !closed else { throw ThyraClient.Failure.disconnected }
        let target = terminal
        let request = ThyraRPC.PaneSendInputParams(
            text: body,
            keys: ["Enter"],
            paste: paste,
            pane_id: paneID
        )
        try await connection.orderedInput(target, in: context) { client in
            let reply = try client.begin(.paneSendInput, request, in: context, timeout: client.inputTimeout)
            try await Self.awaitPaneSendInputReply(reply)
        }
    }

    private func focusForTyping() async {
        guard attached, presentation == .active, mode == .control else { return }
        // The display update stream can lag the connection's ownership state.
        if controlsDisplay, await connection.controlsGrid(id, terminal: terminal) { return }
        await focus()
    }

    public nonisolated func nextInputSequence() -> Int? { connection.nextInputSequence() }

    public func send(_ data: Data) async {
        await send(data, seq: nextInputSequence())
    }

    public func send(_ data: Data, seq: Int?) async {
        guard !data.isEmpty else { return }
        // SwiftTerm also sends focus reports, mouse motion and answers
        // to VT queries. Only actual text should qualify as typing.
        if data.first != 0x1b { await focusForTyping() }
        guard let context, attached else { return }
        await connection.input(.text(data), seq: seq,
                               terminal: terminal, viewer: id, context: context) { [output, report] error in
            report(.init("session.status", "terminal.input", error: error))
            output.yield(.status(error.localizedDescription))
        }
        // A click is input too. It goes out first: its cell belongs to the
        // grid on screen, before this device's size applies.
        if Self.isMousePress(data) { await focusForTyping() }
    }

    /// An SGR or X10 mouse press or wheel report, not a release or motion.
    static func isMousePress(_ data: Data) -> Bool {
        let bytes = [UInt8](data)
        guard bytes.count >= 6, bytes[0] == 0x1b, bytes[1] == 0x5b else { return false }
        if bytes[2] == 0x4d {
            let code = Int(bytes[3]) - 32
            return code >= 0 && code & 0x20 == 0 && code & 0xc3 != 3
        }
        guard bytes[2] == 0x3c, bytes.last == 0x4d,
              let code = Int(String(decoding: bytes[3...].prefix { $0 != 0x3b }, as: UTF8.self)) else { return false }
        return code & 0x20 == 0
    }

    public func send(key: SessionKit.TerminalKey) async {
        await send(key: key, seq: nextInputSequence())
    }

    public func send(key: SessionKit.TerminalKey, seq: Int?) async {
        guard let wireKey = ThyraRPC.TerminalKey(key) else {
            if key.key.count == 1, key.modifiers.subtracting(.shift).isEmpty {
                await send(Data(key.key.utf8), seq: seq)
            }
            return
        }
        await focusForTyping()
        guard let context, attached else { return }
        await connection.input(.key([wireKey]), seq: seq,
                               terminal: terminal, viewer: id, context: context) { [output, report] error in
            report(.init("session.status", "terminal.key", error: error))
            output.yield(.status(error.localizedDescription))
        }
    }

    public func resize(_ size: TerminalSize) async {
        guard role == .lead else { return }
        let grid = size.clamped
        guard grid != self.size else { return }
        self.size = grid
        guard let context, attached, presentation == .active, mode == .control else { return }
        await connection.resize(viewer: id, terminal: terminal, size: self.size, in: context)
    }

    /// Positive lines move into scrollback. Negative lines move toward the live prompt.
    public func scroll(lines: Int) async {
        await scroll(lines: lines, target: .history)
    }

    private var scrollReplies: [Task<Void, Error>] = []
    private var scrollFocusing = false

    public func scroll(lines: Int, target: TerminalScrollTarget) async {
        guard lines != 0, let context, attached, presentation != .parked else { return }
        let cell: (column: Int, row: Int)?
        switch target {
        case .history: cell = nil
        case .wheel(let column, let row): cell = (column, row)
        }

        // The session writer can enqueue the next key once all chunks are
        // on the socket writer. Only a full window waits for a reply.
        var batch: [Task<Void, Error>] = []
        var remaining = lines.magnitude
        while remaining > 0 {
            if scrollReplies.count >= 8 { _ = await scrollReplies.removeFirst().result }
            guard self.context == context, attached, presentation != .parked, !Task.isCancelled else { break }
            let count = min(remaining, 8)
            let params = ThyraRPC.TerminalScrollParams(direction: lines > 0 ? .up : .down,
                lines: Int(count), column: cell?.column, row: cell?.row,
                source: cell == nil ? .history : .wheel, terminal_id: terminal)
            do {
                let reply = try await connection.begin(.terminalScroll, params, in: context)
                let check = Task {
                    let result = try await reply.value(ThyraRPC.TerminalScrollResult.self)
                    guard result.ok else { throw ThyraClient.Failure.unexpectedResponse }
                }
                scrollReplies.append(check)
                batch.append(check)
                remaining -= count
            } catch {
                scrollFailed(error)
                return
            }
        }
        guard !batch.isEmpty else { return }
        Task {
            do {
                for check in batch { try await check.value }
                // Take the display after the program received the original cell.
                guard cell != nil, self.context == context, !scrollFocusing else { return }
                scrollFocusing = true
                defer { scrollFocusing = false }
                await focusForTyping()
            } catch {
                scrollFailed(error)
            }
        }
    }

    private func scrollFailed(_ error: any Error) {
        report(.init("session.status", "terminal.scroll", error: error))
        output.yield(.status(error.localizedDescription))
    }

    /// Resigning parks the stream without changing the display owner.
    public func setActive(_ active: Bool) async {
        await setActive(active, mode: mode)
    }

    /// Set visibility and preference together so an opening VIEW never takes
    /// the display, even when a speculative attach has already completed.
    public func setActive(_ active: Bool, mode: DisplayMode) async {
        guard !closed, (presentation == .active) != active || self.mode != mode else { return }
        let leavingControl = role == .lead && presentation == .active && self.mode == .control
        let explicit = presentation == .active && self.mode == .view && mode == .control
        self.mode = mode
        if presentation != .active || !active { openingUntil = active ? .now + Self.openingLimit : nil }
        presentation = active ? .active : .parked
        preloading = false
        preloadGeneration &+= 1
        if !active { controlledBeforeLoss = false }
        if !active || mode == .view { takeOnAttach = false }
        guard let context else { return }
        if attached && (!active || leavingControl) {
            if active && mode == .view {
                await connection.releaseDisplay(viewer: id, terminal: terminal, in: context)
            }
            await park(in: context)
            await updateControl(false)
        }
        guard !closed, presentation == .active, self.context == context else { return }
        if attached && self.mode == .control {
            // Showing a pane never resizes it. Only an explicit switch from
            // View to Control fits the grid to this screen.
            if explicit { await focus(explicit: true) } else { await join() }
        } else {
            if explicit { takeOnAttach = true }
            if attaching == nil { await activate(context).value }
        }
    }

    /// The app returned to the foreground with this pane on screen. Its socket
    /// can be long dead without knowing it, so the next attach opens the pane too.
    public func reopen() async {
        guard !closed, role == .lead, presentation == .active, mode == .control else { return }
        openingUntil = max(openingUntil ?? .now, .now + Self.openingGrace)
        if !attached, let attaching { await attaching.value }
        guard let context, attached, !controlsDisplay else { return }
        await park(in: context)
        guard !closed, presentation == .active, self.context == context else { return }
        await activate(context).value
    }

    /// Register this window as a passive controller candidate: resume this
    /// device's own display claim, or follow whoever sizes the grid.
    private func join() async {
        guard role == .lead, let context, attached, presentation == .active, mode == .control else { return }
        openedControl = true
        await connection.present(viewer: id, terminal: terminal, pane: pane, size: size, take: false,
                                 stagePanes: stagePanes, in: context)
        await pinnedHandler?(await connection.isPinnedElsewhere(terminal: terminal))
    }

    public func setControlHandler(_ handler: (@MainActor @Sendable (Bool) -> Void)?) async {
        controlHandler = handler
        await handler?(controlsDisplay)
    }

    private func updateControl(_ value: Bool) async {
        let controls = role == .lead && value && presentation == .active && mode == .control && attached
        if controls { await pinnedHandler?(false) }
        guard controls != controlsDisplay else { return }
        controlsDisplay = controls
        await controlHandler?(controls)
    }

    private var preloading = false
    private var preloadGeneration: UInt64 = 0

    /// Preload at least ~3x screen height of local scrollback (capped to stay
    /// safely within the renderer replay budget) so opening a preloaded pane
    /// supports immediate smooth scrolling without waiting for a round trip.
    static func preloadHistoryLines(rows: Int, lowBandwidth: Bool) -> Int {
        let safeRows = max(12, rows)
        return min(250, max(safeRows * 3, lowBandwidth ? 120 : 200))
    }

    /// Fetch the screen of a parked pane, so that opening it paints at once.
    /// A passive viewer for one complete initial paint: it never sizes, focuses
    /// or claims the pane, refuses to join an already-attached foreground
    /// viewer atomically, discards incomplete/timed-out replays, and lets
    /// foreground activation seamlessly take over if opened meanwhile.
    @discardableResult
    public func preload(historyLines: Int? = nil, timeout: Duration = .seconds(8)) async -> Bool {
        guard started, !closed, presentation == .parked, !attached, !preloading, attaching == nil,
              let scope = context else { return false }
        let target = terminal
        // Reserve preload ownership synchronously BEFORE the first suspension so
        // concurrent foreground activation invalidates this generation atomically.
        preloading = true
        preloadGeneration &+= 1
        let generation = preloadGeneration

        func stillValid() -> Bool {
            preloading && preloadGeneration == generation && !closed
                && presentation == .parked && !attached && context == scope && terminal == target
        }

        var didAttach = false
        let caps = await connection.hello?.capabilities
        guard stillValid() else {
            if preloadGeneration == generation { preloading = false }
            return false
        }
        assembler.continuous = caps?.terminal_stream_continuous == true
        assembler.restart()
        // Record the runtime generation that populated the preloaded base so a
        // parked disconnect -> reconnect to a new runtime discards stale replay.
        streamContext = scope
        let requestedHistory = min(250, max(36, historyLines ?? Self.preloadHistoryLines(rows: size.rows, lowBandwidth: lowBandwidth)))
        do {
            try await connection.attach(viewer: id, terminal: target, pane: pane, size: size, context: scope,
                                        lowBandwidth: lowBandwidth,
                                        historyLines: requestedHistory,
                                        passiveOnly: true)
            didAttach = true
            let deadline = ContinuousClock.now + timeout
            while stillValid(), .now < deadline {
                if assembler.initialPaintComplete { break }
                try await Task.sleep(for: .milliseconds(20))
            }
        } catch let failure as ThyraClient.Failure where failure == .alreadyAttached {
            // Another viewer is actively attached; never disrupt or detach it.
            if preloadGeneration == generation {
                preloading = false
            }
            return false
        } catch {
            report(.init("session.preload", "failed", error: error))
        }
        // setActive/retire/offline cleared the flag and bumped generation when
        // foreground activation adopted or invalidated this attachment.
        guard stillValid() else {
            if preloadGeneration == generation {
                preloading = false
            }
            return false
        }
        let complete = assembler.initialPaintComplete
        preloading = false
        resync?.cancel()
        if !complete {
            // Never retain or present a truncated initial paint on open.
            _ = assembler.loseBase()
        }
        if didAttach {
            await connection.detach(viewer: id, terminal: target, context: scope)
        }
        if complete {
            report(.init("session.preload", "ready", size: frameSize))
            output.yield(.status(nil))
        }
        return complete
    }

    // Park the subscription, not the renderer or its resumable sequence.
    private func park(in context: ThyraConnection.Context) async {
        attached = false
        attaching = nil
        retryTask?.cancel()
        resync?.cancel()
        await connection.detach(viewer: id, terminal: terminal, context: context)
    }

    /// The window reused its renderer for another pane. A delta against
    /// this session's old grid can no longer establish its screen.
    public func requestRepaint() {
        // PaneBinding can install the new renderer before setActive arrives.
        guard !closed else { return }
        if let data = assembler.rendererReplay {
            awaitingRepaint = false
            output.yield(.reset)
            output.yield(.output(data))
            output.yield(.scrollPosition(scrollPosition))
            return
        }
        if preloading {
            // Opening a pane mid-preload before its initial paint completed:
            // drop the partial base so setActive(true) requests a full frame.
            _ = assembler.loseBase()
            scrollPosition = nil
            return
        }
        guard previouslyAttached else { return }
        _ = assembler.loseBase()
        scrollPosition = nil
        guard attached, let context else {
            awaitingRepaint = attaching != nil && presentation == .active
            return
        }
        requestFullFrame(in: context)
    }

    /// Authoritative grid, including blank rows and columns omitted from ANSI.
    public func setFrameSizeHandler(_ handler: (@MainActor @Sendable (TerminalSize) -> Void)?) async {
        frameSizeHandler = handler
        if let frameSize { await handler?(frameSize) }
    }

    /// Reports the bridge's follow flag on accepted frames, including cursor-only deltas.
    public func setFollowHandler(_ handler: (@MainActor @Sendable (Bool) -> Void)?) async {
        followHandler = handler
        await handler?(following)
    }

    /// A final follow frame is also sent when a split disappears. The
    /// display snapshot disambiguates that frame from a real peer takeover.
    public func setPeerDisplayHandler(_ handler: (@MainActor @Sendable (Set<String>) -> Void)?) {
        peerDisplayHandler = handler
    }

    public func setPinnedHandler(_ handler: (@MainActor @Sendable (Bool) -> Void)?) async {
        pinnedHandler = handler
        await handler?(await connection.isPinnedElsewhere(terminal: terminal))
    }

    public func voice() async throws -> ThyraVoice {
        guard attached, let context else { throw ThyraClient.Failure.disconnected }
        var voice = try await connection.voice(for: terminal, in: context)
        voice.onRecord = { [weak self] in await self?.focus() }
        return voice
    }

    /// Explicit interaction only. Layout, recorder traffic and reconnect
    /// notifications must not be mistaken for keyboard focus.
    public func focus(explicit: Bool = false) async {
        guard role == .lead, presentation == .active, mode == .control else { return }
        if !attached, let attaching { await attaching.value }
        guard role == .lead, let context, attached, presentation == .active, mode == .control else { return }
        openedControl = true
        await connection.present(viewer: id, terminal: terminal, pane: pane, size: size, explicit: explicit,
                                 stagePanes: stagePanes, in: context)
        await pinnedHandler?(await connection.isPinnedElsewhere(terminal: terminal))
    }

    /// Snapshot successful display takes, focus acknowledgements and wire resizes for stage activation diagnostics.
    public func displayActivity() async -> (controls: Bool, takes: Int, focuses: Int, resizes: Int) {
        await connection.displayActivity(id, terminal: terminal)
    }

    public func resume() async { await connection.resume() }
    public func close() async { await finish(reason: nil, cause: "local close") }

    private func finish(reason: String?, cause: StaticString, error: (any Error)? = nil,
                        classification: Closure? = nil) async {
        guard !closed else { return }
        closed = true
        attached = false
        assembler = TerminalStream()
        refreshScrollCacheKey(bumpIncarnation: true)
        qualityHandler = nil
        closure = classification
        await updateReconnecting(false)
        if let classification { await closureHandler?(classification) }
        attaching?.cancel()
        retryTask?.cancel()
        resync?.cancel()
        if let context { await connection.detach(viewer: id, terminal: terminal, context: context) }
        listener?.cancel()
        await connection.unsubscribe(id)
        report(.init("session.exited", cause, error: error))
        output.yield(.exited(code: nil, reason: reason))
        output.finish()
    }
}

private extension TerminalSize {
    var clamped: Self { Self(columns: min(1000, max(1, columns)), rows: min(1000, max(1, rows))) }
}

extension ThyraSession {
    public func resolveLink(row: Int, column: Int) async -> ThyraRPC.TerminalLinkResolveResult? {
        guard let context, attached, let initial = linkFrame, !initial.isEmpty else { return nil }
        let id = terminal
        var frame = initial
        for attempt in 0...1 {
            guard !Task.isCancelled, self.context == context, terminal == id, attached else { return nil }
            let params = ThyraRPC.TerminalLinkResolveParams(frame: frame, row: row, col: column, terminal_id: id)
            do {
                let result = try await connection.call(.terminalLinkResolve, params, as: ThyraRPC.TerminalLinkResolveResult.self, in: context)
                guard self.context == context, terminal == id, attached else { return nil }
                if self.linkFrame == frame { return result }
            } catch let error as ThyraRPC.RpcError where error.message.localizedCaseInsensitiveContains("frame changed")
                    || error.message.localizedCaseInsensitiveContains("stale frame") {
                // A quiet pane needs a fresh link token even if the ANSI bytes have not changed.
            } catch { return nil }
            guard attempt == 0, self.context == context, terminal == id, attached, !Task.isCancelled else { return nil }
            if linkFrame == frame {
                try? await connection.acknowledge(.init(resyncTerminalID: id), in: context)
                let deadline = ContinuousClock.now + .milliseconds(600)
                while linkFrame == frame && ContinuousClock.now < deadline && self.context == context && attached {
                    do { try await Task.sleep(for: .milliseconds(16)) } catch { return nil }
                }
            }
            guard let next = linkFrame, !next.isEmpty, next != frame else { return nil }
            frame = next
        }
        return nil
    }

    public func resolveFile(_ path: String) async -> String? {
        guard let context, attached, let workspace, !path.isEmpty else { return nil }
        let requestedPane = pane
        let admin = await connection.hello?.principal?.role == .admin
        let resolved = await Self.resolveFile(path, workspace: workspace, pane: requestedPane, admin: admin) { [connection] params in
            try await connection.call(.fileResolve, params, as: ThyraRPC.FileResolveResult.self, in: context)
        }
        guard self.context == context, self.workspace == workspace, pane == requestedPane, attached else { return nil }
        return resolved
    }

    public static func resolveFile(_ path: String, workspace: String, pane: String?, admin: Bool,
        call: @Sendable (ThyraRPC.FileResolveParams) async throws -> ThyraRPC.FileResolveResult
    ) async -> String? {
        let params = ThyraRPC.FileResolveParams(workspace_id: workspace, paths: [path], pane_id: pane,
            scope: admin && WorkspaceFiles.absolute(path) ? .filesystem : nil)
        guard let result = try? await call(params), result.workspace_id == workspace else { return nil }
        return result.files.first(where: { $0.candidate == path })?.absolute_path
    }

    public func previewFile(_ path: String) async throws -> ThyraRPC.FilePreview {
        guard let context, attached, let workspace else { throw ThyraClient.Failure.disconnected }
        return try await WorkspaceFiles(connection: connection, scope: context, workspace: workspace, currentPane: { [pane] in pane }).preview(path)
    }

    public func uploadImage(_ data: Data, to paneID: String) async throws -> String {
        guard attached, let context, pane == paneID else { throw ThyraClient.Failure.disconnected }
        let params = ThyraRPC.PaneAttachImageParams(image_base64: data.base64EncodedString(), pane_id: paneID)
        let image = try await connection.call(.paneAttachImage, params, as: ThyraRPC.PaneAttachImageResult.self, in: context)
        guard self.context == context, attached, pane == paneID, image.path.hasPrefix("/"),
              image.path.rangeOfCharacter(from: .controlCharacters) == nil else { throw ThyraClient.Failure.unexpectedResponse }
        return image.path
    }

    public func history() async throws -> ThyraRPC.TerminalHistoryData {
        guard let context, attached, let pane else { throw ThyraClient.Failure.disconnected }
        return try await connection.call(.terminalHistory, ThyraRPC.TerminalHistoryParams(lines: 1000, pane_id: pane),
                                         as: ThyraRPC.TerminalHistoryData.self, in: context)
    }
}

public struct PartialSubmission: LocalizedError {
    public init() {}
    public var errorDescription: String? { "Text inserted. Check the terminal before submitting again." }
}
