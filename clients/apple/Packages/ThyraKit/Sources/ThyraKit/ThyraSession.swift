import Foundation
import SessionKit

public actor ThyraSession: TerminalSession {
    public nonisolated let id = UUID()
    public nonisolated let descriptor: SessionDescriptor
    public nonisolated let events: AsyncStream<SessionEvent>
    public nonisolated let prefersSemanticKeys = true

    private let output: AsyncStream<SessionEvent>.Continuation
    private let connection: ThyraConnection
    private let report: @Sendable (ThyraDiagnostic) -> Void
    private var listener: Task<Void, Never>?
    private var attaching: Task<Void, any Error>?
    private var resync: Task<Void, Never>?
    private var context: ThyraConnection.Context?
    private var terminal: String
    private var pane: String?
    private var workspace: String?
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
    private var controlHandler: (@MainActor @Sendable (Bool) -> Void)?
    private var presentation = Presentation.watching
    private var frameSize: TerminalSize?
    private var scrollPosition: TerminalScrollPosition?
    private var frameSizeHandler: (@MainActor @Sendable (TerminalSize) -> Void)?
    private var following = true
    private var followHandler: (@MainActor @Sendable (Bool) -> Void)?

    init(descriptor: SessionDescriptor, connection: ThyraConnection,
         onDiagnostic: (@Sendable (UUID, ThyraDiagnostic) -> Void)? = nil) throws {
        report = { [id] event in onDiagnostic?(id, event) }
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

    /// Warm only the transport. The first terminal request needs a mounted grid.
    public func prepareViewer() async { _ = try? await connection.connect() }

    public func preparePresentation(active: Bool, mode: DisplayMode, restored: Bool = false) {
        guard !started else { return }
        openedControl = restored
        self.mode = mode
        presentation = active ? .active : .parked
    }

    public func start(size: TerminalSize) async throws {
        guard !started, !closed else { throw ThyraClient.Failure.alreadyAttached }
        started = true
        self.size = size.clamped
        report(.init("session.connecting", "start"))
        output.yield(.status("Connecting"))
        let updates = await connection.subscribe(id, frames: false, terminal: terminal, report: report)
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
                if !Task.isCancelled { await self?.finish(reason: ThyraClient.Failure.disconnected.localizedDescription, cause: "connection closed") }
            }
            try await initial.value
        } catch {
            await finish(reason: error.localizedDescription, cause: "startup", error: error)
            throw error
        }
    }

    private func activate(_ next: ThyraConnection.Context) -> Task<Void, any Error> {
        if next == context, let attaching { return attaching }
        if presentation == .parked {
            context = next
            attaching = nil
            return Task {}
        }
        context = next
        attached = false
        linkFrame = nil
        if streamContext?.id != next.id || streamContext?.generation != next.generation {
            assembler = TerminalStream()
        }
        streamContext = next
        retryTask?.cancel()
        resync?.cancel()
        let task = Task {
            do {
                // pane_id and terminal_id can differ, and a replacement terminal keeps its pane.
                let record = try? await connection.resolve(terminal: terminal, pane: pane, in: next)
                guard context == next, !closed else { throw CancellationError() }
                if let record {
                    pane = record.pane_id
                    if terminal != record.terminal_id { assembler = TerminalStream() }
                    terminal = record.terminal_id
                    emit(record)
                }
                let caps = await connection.hello?.capabilities
                guard context == next, !closed else { throw CancellationError() }
                if presentation == .parked {
                    attaching = nil
                    return
                }
                let controlling = presentation == .active && mode == .control
                let intent: ThyraRPC.TerminalAttachParamsDisplay? = controlling ? (openedControl ? .join : .take) : nil
                let canResume = caps?.terminal_frame_resume == true || caps?.terminal_stream_delta_v2 == true
                assembler.restart(resuming: canResume)
                let requestedBandwidth = lowBandwidth
                let negotiated = try await connection.attach(viewer: id, terminal: terminal, pane: pane, size: size,
                                                             context: next, display: intent, resumeSeq: assembler.lastSeq,
                                                             lowBandwidth: requestedBandwidth, theme: viewerTheme)
                guard context == next, !closed else { throw CancellationError() }
                if controlling { openedControl = true }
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
                retry = ThyraConnection.Retry()
                output.yield(.status(nil))
                if qualityHandler != nil { await reportQuality(currentLinkQuality()) }
                if presentation == .active && mode == .control {
                    await connection.present(viewer: id, terminal: terminal, pane: pane, size: size, take: !negotiated && intent != .join, in: next)
                    openedControl = true
                } else if presentation == .parked {
                    await park(in: next)
                } else if controlling && mode == .view {
                    await connection.releaseDisplay(viewer: id, terminal: terminal, in: next)
                }
            } catch {
                if !closed, context == next {
                    report(.init("session.status", "terminal.attach", error: error))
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
        report(.init("session.reconnecting", "retry attach", delay: delay))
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
        case .quality(let value):
            await reportQuality(value)
        case .binary(let scope, let frame):
            guard scope == context, frame.terminalID == terminal, presentation != .parked else { return }
            let result = assembler.apply(frame)
            await render(result, width: frame.width, height: frame.height, link: frame.linkFrame,
                         follow: frame.follow, history: nil, in: scope)
        case .invalidFrame(let scope, let target):
            guard scope == context, target == terminal, presentation != .parked else { return }
            if assembler.loseBase() == .resync { requestFullFrame(in: scope) }
        case .display(let scope, let controls):
            if context == scope {
                await updateControl(controls)
            }
        case .offline(let status):
            context = nil
            attached = false
            resync?.cancel()
            output.yield(.status(status))
            await updateControl(false)
        case .ready(let context, _):
            _ = activate(context)
        case .push(let push):
            if case .controlMessage(let message) = push, case .pauseConnectionControl(let pause) = message.control {
                report(.init("session.status", "pause_connection"))
                output.yield(.status(pause.reason ?? pause.type))
                return
            }
            guard let context, context.matches(push) else { return }
            switch push {
            case .frameMessage(let message) where message.terminal.terminal_id == terminal && presentation != .parked:
                let frame = message.terminal
                let result = assembler.apply(frame)
                await render(result, width: frame.width, height: frame.height, link: frame.linkFrame,
                             follow: frame.follow == true, history: frame.history, in: context)
            case .closedMessage(let message) where message.terminal_closed.terminal_id == terminal:
                if let replacement = message.terminal_closed.replacement_terminal_id, replacement != terminal {
                    await connection.detach(viewer: id, terminal: terminal, context: context)
                    guard !closed, self.context == context else { return }
                    assembler = TerminalStream()
                    terminal = replacement
                    pane = message.terminal_closed.pane_id ?? pane
                    self.context = nil
                    _ = activate(context)
                } else { await finish(reason: message.terminal_closed.reason, cause: ThyraDiagnostic.exitReason(message.terminal_closed.reason)) }
            case .herdrEventMsg(let event): receive(event)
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
            if reset {
                awaitingRepaint = false
                output.yield(.reset)
            }
            if !data.isEmpty { output.yield(.output(data)) }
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

    private func emit(_ record: ThyraRPC.Pane) {
        workspace = record.workspace_id
        updateAgent(record.agent)
        output.yield(.title(record.label ?? record.terminal_title_stripped ?? record.title ?? descriptor.title))
        output.yield(.agentState(record.agent_status))
    }

    private func receive(_ event: ThyraRPC.HerdrEventMsg) {
        let target = pane ?? terminal
        switch event.name {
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
               record.pane_id == target { emit(record) }
            else if event.data["pane_id"] == .string(target) {
                if case .string(let title) = event.data["label"] ?? event.data["title"] { output.yield(.title(title)) }
            }
        }
    }

    static func pasteParams(_ text: String, pane: String) -> ThyraRPC.PaneSendInputParams {
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\r").replacingOccurrences(of: "\n", with: "\r")
        return .init(text: normalized, keys: [], pane_id: pane)
    }

    public func paste(_ text: String) async {
        guard !text.isEmpty else { return }
        await focus()
        await pastePreservingDisplay(text)
    }

    public func pastePreservingDisplay(_ text: String) async {
        guard !text.isEmpty, attached, let context else { return }
        guard let pane else { output.yield(.status("No pane available for paste.")); return }
        let params = Self.pasteParams(text, pane: pane)
        do {
            try await connection.orderedInput(terminal, in: context) { client in
                let reply = try client.begin(.paneSendInput, params, in: context, timeout: client.inputTimeout)
                _ = try await reply.value(ThyraRPC.PaneSendInputResult.self)
            }
        } catch { output.yield(.status(error.localizedDescription)) }
    }

    /// Submit text and its Enter in one acknowledged operation. In paste mode
    /// Herdr applies the pane's bracketed-paste and keyboard modes atomically.
    public func submitPrompt(_ text: String, asPaste: Bool) async throws {
        guard !text.isEmpty else { return }
        await focusForTyping()
        guard let context, attached, !closed else { throw ThyraClient.Failure.disconnected }
        let target = terminal
        let paste = asPaste || text.contains(where: \.isNewline)
        let paneID = pane
        try await connection.orderedInput(target, in: context) { client in
            if paste {
                guard let paneID else { throw ThyraClient.Failure.invalidTerminal }
                let normalized = Self.pasteParams(text, pane: paneID)
                let params = ThyraRPC.PaneSendInputParams(text: normalized.text, keys: ["Enter"], pane_id: paneID)
                let reply = try client.begin(.paneSendInput, params, in: context, timeout: client.inputTimeout)
                _ = try await reply.value(ThyraRPC.PaneSendInputResult.self)
            } else {
                let input = ThyraConnection.Input.text(Data((text + "\r").utf8))
                let reply = try input.start(on: client, terminal: target, context: context)
                try await input.check(reply)
            }
        }
    }

    private func focusForTyping() async {
        guard attached, presentation == .active, mode == .control else { return }
        // The display update stream can lag the connection's ownership state.
        if controlsDisplay, await connection.controlsGrid(id, terminal: terminal) { return }
        await focus()
    }

    public func send(_ data: Data) async {
        guard !data.isEmpty else { return }
        // SwiftTerm also sends focus reports, mouse motion and answers
        // to VT queries. Only actual text should qualify as typing.
        if data.first != 0x1b { await focusForTyping() }
        guard let context, attached else { return }
        await connection.input(.text(data),
                               terminal: terminal, viewer: id, context: context) { [output, report] error in
            report(.init("session.status", "terminal.input", error: error))
            output.yield(.status(error.localizedDescription))
        }
    }

    public func send(key: SessionKit.TerminalKey) async {
        guard let wireKey = ThyraRPC.TerminalKey(key) else {
            if key.key.count == 1, key.modifiers.subtracting(.shift).isEmpty {
                await send(Data(key.key.utf8))
            }
            return
        }
        await focusForTyping()
        guard let context, attached else { return }
        await connection.input(.key([wireKey]),
                               terminal: terminal, viewer: id, context: context) { [output, report] error in
            report(.init("session.status", "terminal.key", error: error))
            output.yield(.status(error.localizedDescription))
        }
    }

    public func resize(_ size: TerminalSize) async {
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

    public func scroll(lines: Int, target: TerminalScrollTarget) async {
        guard lines != 0, let context, attached, presentation != .parked else { return }
        do {
            let cell: (column: Int, row: Int)?
            switch target {
            case .history: cell = nil
            case .wheel(let column, let row): cell = (column, row)
            }
            let params = ThyraRPC.TerminalScrollParams(direction: lines > 0 ? .up : .down,
                lines: Int(min(lines.magnitude, 1000)), column: cell?.column, row: cell?.row,
                source: cell == nil ? .history : .wheel, terminal_id: terminal)
            _ = try await connection.call(.terminalScroll, params, as: ThyraRPC.TerminalScrollResult.self, in: context)
        } catch {
            report(.init("session.status", "terminal.scroll", error: error))
            output.yield(.status(error.localizedDescription))
        }
    }

    /// Resigning parks the stream without changing the display owner.
    public func setActive(_ active: Bool) async {
        await setActive(active, mode: mode)
    }

    /// Set visibility and preference together so an opening VIEW never takes
    /// the display, even when a speculative attach has already completed.
    public func setActive(_ active: Bool, mode: DisplayMode) async {
        guard !closed, (presentation == .active) != active || self.mode != mode else { return }
        let leavingControl = presentation == .active && self.mode == .control
        let explicit = presentation == .active && self.mode == .view && mode == .control
        self.mode = mode
        presentation = active ? .active : .parked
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
            await focus(explicit: explicit)
        } else if attaching == nil {
            try? await activate(context).value
        }
    }

    public func setControlHandler(_ handler: (@MainActor @Sendable (Bool) -> Void)?) async {
        controlHandler = handler
        await handler?(controlsDisplay)
    }

    private func updateControl(_ value: Bool) async {
        let controls = value && presentation == .active && mode == .control && attached
        guard controls != controlsDisplay else { return }
        controlsDisplay = controls
        await controlHandler?(controls)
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
        guard !closed, presentation == .active || previouslyAttached else { return }
        if let data = assembler.rendererReplay {
            awaitingRepaint = false
            output.yield(.reset)
            output.yield(.output(data))
            output.yield(.scrollPosition(scrollPosition))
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

    public func voice() async throws -> ThyraVoice {
        guard attached, let context else { throw ThyraClient.Failure.disconnected }
        var voice = try await connection.voice(for: terminal, in: context)
        voice.onRecord = { [weak self] in await self?.focus() }
        return voice
    }

    /// Explicit interaction only. Layout, recorder traffic and reconnect
    /// notifications must not be mistaken for keyboard focus.
    public func focus(explicit: Bool = false) async {
        guard let context, attached, presentation == .active, mode == .control else { return }
        openedControl = true
        await connection.present(viewer: id, terminal: terminal, pane: pane, size: size, explicit: explicit, in: context)
    }

    public func resume() async { await connection.resume() }
    public func close() async { await finish(reason: nil, cause: "local close") }

    private func finish(reason: String?, cause: StaticString, error: (any Error)? = nil) async {
        guard !closed else { return }
        closed = true
        attached = false
        assembler = TerminalStream()
        qualityHandler = nil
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
        let admin = await connection.hello?.principal?.role == .admin
        let resolved = await Self.resolveFile(path, workspace: workspace, pane: pane, admin: admin) { [connection] params in
            try await connection.call(.fileResolve, params, as: ThyraRPC.FileResolveResult.self, in: context)
        }
        guard self.context == context, self.workspace == workspace, attached else { return nil }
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
        return try await WorkspaceFiles(connection: connection, scope: context, workspace: workspace, pane: pane).preview(path)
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
