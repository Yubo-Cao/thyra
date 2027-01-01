import CryptoKit
import Foundation
import LocalShell
import Observation
import SSHKit
import SessionKit
import SwiftUI
import TerminalKit
import ThyraKit

enum Panel: Identifiable, Equatable {
    case settings, picker, palette, inbox
    /// A message from an agent, by server and message id.
    case card(UUID, String)
    /// The same from a link, which does not say which server has it.
    case cardLink(String)
    case launch(LaunchKind?, WorkspaceDestination.ID?)
    case conversation(UUID, String)
    case inspector(InspectorRoute)
    case share(ShareInbox.Manifest)
    case server(ThyraServerProfile)
    case host(SSHHostProfile)
    case importHosts
    case ports(SSHHostProfile)
    var id: String {
        switch self {
        case .settings: "settings"
        case .inbox: "inbox"
        case .card(let server, let id): "card-\(server)-\(id)"
        case .cardLink(let id): "card-\(id)"
        case .launch: "launch"
        case .inspector: "inspector"
        case .share(let m): "share-\(m.id.uuidString)"
        case .conversation(let server, let pane): "conversation-\(server)-\(pane)"
        case .picker: "picker"
        case .palette: "palette"
        case .server(let s): "server-\(s.id)"
        case .host(let h): "host-\(h.id)"
        case .importHosts: "import"
        case .ports(let h): "ports-\(h.id)"
        }
    }
}

struct WindowArchive: Codable, Equatable {
    struct Entry: Codable, Equatable {
        var descriptor: SessionDescriptor
        var id: UUID
        var paneID: String?
    }
    var tabs: [Entry]
    var selected: UUID?
}

@MainActor @Observable
final class OpenTerminal: Identifiable {
    let id: UUID
    var lastSelected = ContinuousClock.now
    let session: WindowSession
    weak var owner: AppEnvironment?
    weak var stage: TabStage?
    var frameFollows: Bool?
    @ObservationIgnored var presentationTask: Task<Void, Never>?
    var paneID: String?
    var terminalID: String?
    var workspaceID: String?
    @ObservationIgnored var lastWorkspace: WorkspaceDestination?
    @ObservationIgnored var workspaceIndex = 0
    private(set) var gone = false
    private(set) var closure: ThyraSession.Closure?
    var title: String
    var status: String?
    var ended = false
    private(set) var controlsPane = false
    private(set) var remotePaneSize: TerminalSize?
    /// The grid this screen would size the pane to.
    var localPaneSize: TerminalSize? {
        didSet {
            guard let localPaneSize else { return }
            if restingGrid?.columns != localPaneSize.columns || localPaneSize.rows > restingGrid?.rows ?? 0 {
                restingGrid = localPaneSize
            }
        }
    }
    /// That grid with the keyboard down.
    @ObservationIgnored private var restingGrid: TerminalSize?
    /// Whether Fit to Screen would change the pane's grid.
    var fitChangesGrid: Bool {
        guard let remotePaneSize, let localPaneSize else { return true }
        return remotePaneSize.columns != localPaneSize.columns || remotePaneSize.rows != localPaneSize.rows
    }
    private var presenter: UUID?
    var presented: Bool { presenter != nil }
    @ObservationIgnored private var presentationRevision = 0
    let recorder: PaneRecorder
    let outbox: CommandOutbox
    private let settings: SettingsStore?
    var linkQuality: LinkQuality = .initial
    // Streaming output is not view state. Publish only the editor's placement.
    @ObservationIgnored var screenSummary: TerminalScreenSummary? {
        didSet {
            scanPrompt(leftAlternate: oldValue?.isAlternateBuffer == true && screenSummary?.isAlternateBuffer == false)
        }
    }
    var prompt = PromptScan()
    @ObservationIgnored var promptSettle: Task<Void, Never>?
    @ObservationIgnored var keyboardTransitionUntil: ContinuousClock.Instant?
    var draftSync: PromptDraftSync?
    private var localDraft: String?
    var composing = false {
        didSet { draftSync?.composing = composing }
    }
    var composerDraft: String {
        get { draftSync?.content.text ?? localDraft ?? "" }
        set {
            if let draftSync {
                draftSync.edit(.init(text: newValue, images: draftSync.content.images))
            } else {
                localDraft = newValue
            }
            if !thumbnails.isEmpty {
                let expanded = expandedDraft
                thumbnails.removeAll { !expanded.contains($0.path) }
            }
        }
    }
    var expandedDraft: String {
        draftSync?.content.expanded(quote: PaneImage.quote) ?? localDraft ?? ""
    }

    func bindDraft(_ tree: ThyraWorkspaceModel) {
        guard !gone, let paneID, tree.hasLiveSnapshot else { return }
        let next = tree.promptDraft(paneID: paneID)
        guard next !== draftSync else { return }
        if let draftSync {
            draftSync.flush()
            draftSelection = nil
            thumbnails = []
        }
        draftSync = next
        if composing { next?.composing = true }
        // An edit or send may have preceded the first live sidebar snapshot.
        if let next, let localDraft {
            next.edit(.init(text: localDraft))
            self.localDraft = nil
        }
    }
    var thumbnails: [PromptImage] = []
    @ObservationIgnored var draftSelection: NSRange?
    var composerOpen: Bool?
    var composerEditing = false
    var composerHasTools = false
    var requestComposerFocus = false
    var gridFocused = false
    /// Set when the user explicitly dismisses the keyboard (Hide Keyboard menu
    /// or accessory dismiss button) so automatic hardware-keyboard recovery
    /// never fights manual dismissal until an explicit focus or tab switch.
    var keyboardDismissed = false
    var dictatingToPane = false
    var voiceAgent: String? {
        didSet {
            if oldValue != voiceAgent {
                prompt.seen = false
                if voiceAgent == nil {
                    composerOpen = nil
                    if screenSummary?.promptBox == nil {
                        commitPrompt()
                    }
                }
            }
        }
    }
    var agent: String?
    @ObservationIgnored var binding: PaneBinding?
    private(set) var takingControl = false
    @ObservationIgnored private var focusRevision = 0
    @ObservationIgnored var controller: UIViewController?

    init(_ backend: any TerminalSession, id: UUID = UUID(),
         settings: SettingsStore? = nil, recorder: PaneRecorder? = nil, restored: Bool = false, paneID: String? = nil,
         preloaded: WindowSession? = nil) {
        self.paneID = paneID
        terminalID = backend.descriptor.target
        self.settings = settings ?? recorder?.settings
        self.recorder = recorder ?? PaneRecorder(settings: settings)
        self.id = id
        let window = preloaded ?? WindowSession(backend, restored: restored, paneID: paneID)
        session = window
        outbox = CommandOutbox { entry in try await window.deliver(entry) }
        title = backend.descriptor.title
        // The local shell has no connection handshake or ready status event.
        status = backend.descriptor.kind == .local ? nil : "Connecting"
        if let pane = backend as? ThyraSession {
            binding = PaneBinding(session: session, onEvent: { [weak self] in self?.receive($0) },
                                  requestRepaint: { Task { await pane.requestRepaint() } })
            updateBandwidthMode()
            Task { [weak self] in
                await pane.setIdentityHandler { [weak self] id, terminal, workspace in
                    guard let self, !gone else { return }
                    let changed = self.paneID != id
                    self.paneID = id
                    terminalID = terminal
                    workspaceID = workspace
                    owner?.rememberWorkspace(self)
                    if changed { self.stage?.identityChanged() }
                }
                await pane.setClosureHandler { [weak self] in self?.closed($0) }
                await pane.setLinkQualityHandler { [weak self] quality in
                    guard let self else { return }
                    let recovered = !linkQuality.connected && quality.connected
                    linkQuality = quality
                    if recovered {
                        outbox.connectionRecovered()
                        self.recorder.connectionRecovered(tab: self)
                    }
                }
                await pane.setVoiceAgentHandler { [weak self] agent in self?.voiceAgent = agent }
                await pane.setFrameSizeHandler { [weak self] size in
                    self?.remotePaneSize = size
                    if let controller = self?.controller as? TerminalViewController, controller.session === self?.session {
                        controller.remotePaneSize = size
                    }
                }
                await pane.setControlHandler { [weak self] controls in
                    guard let self else { return }
                    controlsPane = controls && presenter != nil
                    self.stage?.ownershipChanged(self)
                }
            }
        }
    }

    // Keep the session subscription for the lifetime of this tab, including
    // after a split collapses. Split member loss routes through the stage first;
    // single-pane and last-member closures fall through to the tab dissolve.
    func closed(_ fate: ThyraSession.Closure) {
        guard !gone, closure == nil else { return }
        closure = fate
        switch fate {
        case .paneClosed(let pane, let workspace):
            if stage?.memberClosed(paneID: pane) == true { return }
            owner?.paneClosed(self, pane: pane, workspace: workspace ?? workspaceID, reason: "server")
        case .streamEnded:
            ended = true
            controlsPane = false
            status = "Disconnected"
        }
    }

    var canReconnect: Bool {
        guard !gone, case .streamEnded = closure else { return false }
        return true
    }

    func markGone() {
        draftSync?.flush()
        gone = true
        ended = true
        controlsPane = false
        status = "Pane closed"
    }

    var archiveDescriptor: SessionDescriptor {
        var descriptor = session.descriptor
        if let terminalID { descriptor.target = terminalID }
        return descriptor
    }

    func updateBandwidthMode() {
        guard let pane = session.backend as? ThyraSession else { return }
        let enabled = settings?.value.lowBandwidthMode ?? false
        Task { await pane.setLowBandwidthMode(enabled) }
    }

    var slowLink: Bool {
        linkQuality.tier == .degraded || linkQuality.tier == .poor || (linkQuality.rttMs ?? 0) >= 150
            || settings?.value.lowBandwidthMode == true
    }

    var composerMode: PromptComposerMode { settings?.value.promptComposer ?? .automatic }

    var composerTakesTyping: Bool { settings?.value.composerTakesTyping ?? true }

    func submitDraft() {
        let text = expandedDraft
        guard !ended, !composing, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        // Guard BOTH paste and single-line paths (Codex/Cursor route single-line
        // prompts through bracketed paste, so marker-only payloads must never pass).
        if ThyraSession.stripBracketedPasteMarkers(text).isEmpty { return }
        let hasNewlines = text.contains { $0.isNewline || $0 == "\u{2028}" || $0 == "\u{2029}" }
        if !hasNewlines && ThyraSession.sanitizedTypedText(text).isEmpty {
            return
        }
        Logger.log("composer.send", session: session.id)
        draftSelection = nil
        outbox.enqueue(text, kind: hasNewlines ? .paste : .textLine)
        composerDraft = ""
        draftSync?.flush()
    }

    // During a window transfer UIKit can dismantle the old host after
    // the new one has appeared. Only the current presenter can resign.
    func present(_ visible: Bool, from host: UUID) {
        guard !visible || !ended, (session.backend is ThyraSession || stage != nil), visible ? presenter != host : presenter == host else { return }
        presenter = visible ? host : nil
        applyPresentation()
    }

    func focusPane(explicit: Bool = false) {
        let active = stage?.current ?? self
        guard !active.ended, active.presenter != nil,
              stage?.follows ?? !active.controlsPane, let pane = active.pane else { return }
        active.focusRevision += 1
        let revision = active.focusRevision
        if explicit { active.takingControl = true }
        Task { [weak active, weak stage] in
            defer {
                if active?.focusRevision == revision { active?.takingControl = false }
            }
            if let stage {
                await stage.takeControl(explicit: explicit)
            } else {
                await pane.focus(explicit: explicit)
            }
        }
    }

    /// Presenting a pane takes control unless another client is typing in it.
    private func applyPresentation() {
        let visible = presenter != nil
        // Leave the pane at full height, not at what the keyboard left of it.
        // Switching apps keeps the grid: the keyboard returns with this one.
        let resting = !visible && controlsPane && stage == nil && owner?.active == true ? restingGrid : nil
        if !visible {
            controlsPane = false
            takingControl = false
        }
        presentationRevision += 1
        let revision = presentationRevision
        presentationTask = Task { [session] in
            await session.present(visible, revision: revision, resting: resting)
        }
    }

    /// Fetch this pane's screen ahead of its opening.
    func preload(size: TerminalSize, historyLines: Int? = nil) async -> Bool {
        guard !ended, !presented else { return false }
        return await session.preload(size: size, historyLines: historyLines)
    }


    func receive(_ event: SessionEvent) {
        // Thyra reports at the source, before an Error becomes UI text and
        // even when a speculative viewer has no mounted event consumer.
        if !(session.backend is ThyraSession) || event == TerminalViewController.reconnectRequested {
            Logger.receive(event, session: session.id)
        }
        guard !gone else { return }
        if event == TerminalViewController.reconnectRequested {
            owner?.reopen(self)
            return
        }
        switch event {
        case .title(let text): if !text.isEmpty { title = text }
        case .status(let text):
            status = text?.hasPrefix("Reconnecting.") == true ? "Reconnecting" : text
            // A parked pane can reattach without a socket transition.
            if text == nil { outbox.connectionRecovered() }
        case .output: if status == "Connecting" { status = nil }
        case .agentState(let text): agent = text
        case .exited(let code, let reason):
            ended = true
            if session.descriptor.kind == .thyra {
                if reason == "terminal_gone" {
                    status = "Pane closed"
                } else {
                    // Also handle a startup error delivered directly by the renderer.
                    if closure == nil { closed(.streamEnded("connection_closed")) }
                    switch reason {
                    case nil, "", "stream_closed": status = "Disconnected"
                    case "terminal_configuration_changed": status = "Terminal configuration changed"
                    default: status = reason
                    }
                }
                return
            }
            status = reason ?? code.map { "Exited (\($0))" } ?? "Disconnected"
        default: break
        }
    }
}

/// Remembers the negotiated viewport across suspensions. TerminalSurface still owns start and rendering.
actor WindowSession: TerminalSession {
    nonisolated let backend: any TerminalSession
    nonisolated var id: UUID { backend.id }
    nonisolated var descriptor: SessionDescriptor { backend.descriptor }
    nonisolated var events: AsyncStream<SessionEvent> { backend.events }
    nonisolated var prefersSemanticKeys: Bool { backend.prefersSemanticKeys }
    nonisolated var keepsLocalHistory: Bool { backend.keepsLocalHistory }
    nonisolated var scrollCacheKey: String { backend.scrollCacheKey }
    nonisolated func nextInputSequence() -> Int? { backend.nextInputSequence() }
    private var size: TerminalSize?
    private var startup: Task<Void, any Error>?
    /// Single ordered queue serializing interactive keyboard, paste, and outbox
    /// body+Return delivery for non-Thyra sessions (SSH / LocalShell) so actor
    /// reentrancy during the 200 ms pause can never interleave typed keys.
    private var inputTail: Task<Void, Never>?
    private var closed = false
    private var ready = false
    private var preloaded = false
    private var presented = false
    private var presentationRevision = 0
    private let restored: Bool
    private let initialPaneID: String?
    private static let maxPasteBytes = 256 * 1024

    private func isClosed() -> Bool { closed }

    private func enqueueOrdered<T: Sendable>(
        _ operation: @escaping @Sendable () async throws -> T
    ) async throws -> T {
        let previous = inputTail
        let task = Task<T, any Error> {
            await previous?.value
            try Task.checkCancellation()
            return try await operation()
        }
        inputTail = Task { _ = await task.result }
        return try await withTaskCancellationHandler {
            try await task.value
        } onCancel: {
            task.cancel()
        }
    }
    init(_ backend: any TerminalSession, restored: Bool = false, paneID: String? = nil) {
        initialPaneID = paneID
        self.backend = backend
        self.restored = restored
    }
    func prepareViewer() async {
        guard startup == nil, !closed else { return }
        if let pane = backend as? ThyraSession { await pane.prepareViewer() }
        else { startup = Task { try await Logger.start(backend, size: .default) } }
    }

    /// Connect without a window and read the pane's screen once.
    func preload(size: TerminalSize, historyLines: Int? = nil) async -> Bool {
        guard !closed, !presented, let pane = backend as? ThyraSession else { return false }
        if startup == nil {
            preloaded = true
            startup = Task {
                await pane.preparePresentation(active: false, mode: .control, restored: restored, paneID: initialPaneID)
                try await Logger.start(backend, size: size)
            }
        }
        guard (try? await startup?.value) != nil, !closed, !presented else { return false }
        return await pane.preload(historyLines: historyLines)
    }

    func start(size: TerminalSize) async throws {
        guard !closed else { throw CancellationError() }
        if self.size == nil { self.size = size }
        let starting = startup ?? Task {
            if let pane = backend as? ThyraSession {
                ready = true
                await pane.preparePresentation(active: presented, mode: .control, restored: restored, paneID: initialPaneID)
            }
            try await Logger.start(backend, size: size)
        }
        startup = starting
        do {
            try await starting.value
            if closed { throw CancellationError() }
            ready = true
            if preloaded, let pane = backend as? ThyraSession {
                // Paint what the preload fetched, then open at this window's size.
                preloaded = false
                await pane.adoptRequest(size: self.size ?? size)
                await pane.requestRepaint()
                if presented { await pane.setActive(true) }
            }
        } catch {
            ready = false
            startup = nil
            self.size = nil
            throw error
        }
    }
    func send(_ data: Data) async {
        guard !closed else { return }
        if backend is ThyraSession {
            await backend.send(data)
            return
        }
        let backend = self.backend
        _ = try? await enqueueOrdered { [weak self] in
            guard let self, !(await self.isClosed()) else { return }
            await backend.send(data)
        }
    }
    func send(_ data: Data, seq: Int?) async {
        guard !closed else { return }
        if backend is ThyraSession {
            await backend.send(data, seq: seq)
            return
        }
        let backend = self.backend
        _ = try? await enqueueOrdered { [weak self] in
            guard let self, !(await self.isClosed()) else { return }
            await backend.send(data, seq: seq)
        }
    }
    func send(key: TerminalKey, seq: Int?) async {
        guard !closed else { return }
        if backend is ThyraSession {
            await backend.send(key: key, seq: seq)
            return
        }
        let backend = self.backend
        _ = try? await enqueueOrdered { [weak self] in
            guard let self, !(await self.isClosed()) else { return }
            await backend.send(key: key, seq: seq)
        }
    }
    func deliver(_ entry: OutboxEntry) async throws {
        guard !closed else { throw CancellationError() }
        if let pane = backend as? ThyraSession, entry.kind != .rawData {
            try await pane.submitPrompt(entry.text, asPaste: entry.kind == .paste)
            return
        }
        #if DEBUG
        if let fake = backend as? FakeSession { try await fake.checkSubmission() }
        #endif
        // SSH and LocalShell accept terminal bytes. Validate, strip markers in
        // linear time, sanitize typed control characters, and serialize body +
        // 200 ms quiet gap + Return inside the same ordered queue as keyboard
        // input so interactive typing can never interleave mid-submission.
        if let startup { try await startup.value }
        else if descriptor.kind == .ssh { throw ThyraClient.Failure.disconnected }
        try Task.checkCancellation()
        guard !closed else { throw CancellationError() }
        let backend = self.backend
        if entry.kind == .rawData {
            try await enqueueOrdered { [weak self] in
                guard let self, !(await self.isClosed()) else { throw CancellationError() }
                await backend.send(Data(entry.text.utf8))
            }
            return
        }
        let body: String
        if entry.kind == .paste {
            guard entry.text.utf8.count <= Self.maxPasteBytes else {
                throw ThyraRPC.RpcError(code: "invalid_params", current_etag: nil, message: "Paste exceeds maximum size")
            }
            let normalized = entry.text
                .replacingOccurrences(of: "\r\n", with: "\r")
                .replacingOccurrences(of: "\n", with: "\r")
                .replacingOccurrences(of: "\u{2028}", with: "\r")
                .replacingOccurrences(of: "\u{2029}", with: "\r")
            let sanitized = ThyraSession.stripBracketedPasteMarkers(normalized)
            guard !sanitized.isEmpty else {
                throw ThyraRPC.RpcError(code: "invalid_params", current_etag: nil, message: "Prompt contained no printable characters")
            }
            body = "\u{1b}[200~" + sanitized + "\u{1b}[201~"
        } else {
            let sanitized = ThyraSession.sanitizedTypedText(entry.text)
            guard !sanitized.isEmpty else {
                throw ThyraRPC.RpcError(code: "invalid_params", current_etag: nil, message: "Prompt contained no printable characters")
            }
            body = sanitized
        }
        let payload = Data(body.utf8)
        try await enqueueOrdered { [weak self] in
            guard let self, !(await self.isClosed()) else { throw CancellationError() }
            await backend.send(payload)
            do {
                try await Task.sleep(for: .milliseconds(200))
                guard !(await self.isClosed()) else { throw CancellationError() }
                await backend.send(Data("\r".utf8))
            } catch {
                throw PartialSubmission()
            }
        }
    }
    func send(key: TerminalKey) async {
        guard !closed else { return }
        if backend is ThyraSession {
            await backend.send(key: key)
            return
        }
        let backend = self.backend
        _ = try? await enqueueOrdered { [weak self] in
            guard let self, !(await self.isClosed()) else { return }
            await backend.send(key: key)
        }
    }
    func resize(_ size: TerminalSize) async {
        guard !closed else { return }
        self.size = size
        await backend.resize(size)
    }
    func present(_ visible: Bool, revision: Int, resting: TerminalSize? = nil) async {
        guard !closed, revision > presentationRevision else { return }
        presentationRevision = revision
        presented = visible
        if ready, !preloaded, let pane = backend as? ThyraSession {
            if let resting {
                size = resting
                await pane.resize(resting)
                // The pane can be back on screen by now.
                guard revision == presentationRevision else { return }
            }
            await pane.setActive(visible)
        }
    }
    func foreground() async {
        guard ready else { return }
        if let pane = backend as? ThyraSession {
            if presented { await pane.reopen() }
        } else if let size { await backend.resize(size) }
    }
    func scroll(lines: Int) async { await scroll(lines: lines, target: .history) }
    func scroll(lines: Int, target: TerminalScrollTarget) async {
        if !closed { await backend.scroll(lines: lines, target: target) }
    }
    func close() async {
        guard !closed else { return }
        closed = true
        startup?.cancel()
        size = nil
        await backend.close()
    }
}

@MainActor
final class WindowDirectory {
    static let shared = WindowDirectory()
    let windows = NSHashTable<AppEnvironment>.weakObjects()
    func refreshIdleTimer() {
        UIApplication.shared.isIdleTimerDisabled = windows.allObjects.contains { window in
            window.active && window.settings.value.keepAwake && window.tabs.contains { !$0.ended }
        }
    }
    func move(_ id: UUID, into destination: AppEnvironment) {
        guard let source = windows.allObjects.first(where: { $0.tabs.contains { $0.id == id } }),
            source !== destination, let tab = source.take(id)
        else { return }
        tab.owner = destination
        destination.tabs.append(tab)
        destination.select(tab.id)
    }
}

/// A provider can ask for credentials or open another session long after its tab has moved.
/// Resolve the owning scene at request time. The initial source also works during construction.
@MainActor
private final class SessionRoute: SSHProfileSource, ThyraServerSource {
    let initial: Credentials
    var backendID: UUID?
    private var window: AppEnvironment? {
        guard let backendID else { return nil }
        return WindowDirectory.shared.windows.allObjects.first { env in env.tabs.contains { $0.session.id == backendID }
        }
    }
    private var source: Credentials { window?.credentials ?? initial }
    init(_ initial: Credentials) { self.initial = initial }
    func profile(id: UUID) async -> SSHHostProfile? { await source.profile(id: id) }
    func server(id: UUID) async -> ThyraServerProfile? { await source.server(id: id) }
    func prompt(_ request: SSHPrompt) async -> String? { await source.prompt(request) }
    func confirmHostKey(_ request: HostKeyConfirmation) async -> Bool { await source.confirmHostKey(request) }
    func authCookie(serverID: UUID) async -> String? { await source.authCookie(serverID: serverID) }
    func tailnetSession(for server: ThyraServerProfile) async throws -> TailnetSignIn.Session? {
        try await source.tailnetSession(for: server)
    }
    func saveTailnetSession(_ session: TailnetSignIn.Session?, for server: ThyraServerProfile) async throws {
        try await source.saveTailnetSession(session, for: server)
    }
    func open(_ descriptor: SessionDescriptor) { window?.open(descriptor) }
}

private struct RoutedProvider: SessionProvider {
    let kind: SessionDescriptor.Kind
    let source: Credentials
    let factory: @MainActor @Sendable (SessionRoute) -> any SessionProvider

    @MainActor func makeSession(for descriptor: SessionDescriptor) throws -> any TerminalSession {
        let route = SessionRoute(source)
        let backend = try factory(route).makeSession(for: descriptor)
        route.backendID = backend.id
        return backend
    }
}

@MainActor @Observable
final class AppEnvironment {
    let settings: SettingsStore
    let registry = SessionRegistry()
    let credentials: Credentials
    let portPool: PortPool
    let fake: Bool
    @ObservationIgnored var paneController: TerminalViewController?
    @ObservationIgnored private var viewerTheme: ThyraRPC.HostTheme?

    func updateTheme(_ theme: TerminalTheme) {
        let report = theme.hostTheme
        viewerTheme = report
        for tab in tabs {
            if let pane = tab.session.backend as? ThyraSession {
                Task { await pane.setViewerTheme(report) }
            }
        }
    }

    let previews = PreviewCache()
    let preloader = ScreenPreloader()
    let drag = WorkspaceDrag()
    @ObservationIgnored lazy var navigation: NavigationDriver = {
        let driver = NavigationDriver()
        driver.model = self
        return driver
    }()
    #if DEBUG
    var usesStageFixture = false
    #endif
    var stages: [TabStage.Key: TabStage] = [:]
    var tabs: [OpenTerminal] = []
    var selected: UUID?
    var layout = WindowLayout() {
        didSet {
            if !layout.chromeExtras || (oldValue.canPinSidebar && !layout.canPinSidebar && sidebarPinned) {
                sidebarShown = false
            }
        }
    }
    var sidebarShown = false
    var sidebarPinned = false
    var docked: Bool { sidebarShown && sidebarPinned && layout.canPinSidebar }
    var sidebarOverlay: Bool { sidebarShown && !docked }
    var covered: Bool { overview || sidebarOverlay || closing || current?.gone == true }
    var inputSuspended: Bool { covered || switching }
    var closedPanes: Set<PaneKey> = []
    var departures: [PaneDeparture] = []
    @ObservationIgnored var closureTask: Task<Void, Never>?
    var closuresReady = false
    var closing = false
    var ghost: PaneDeparture?
    var unsent: [UnsentText] = []
    var homeSearchRequest = 0
    var sceneActive = false
    /// Agents' icons hold still in an inactive window and in Low-Bandwidth Mode.
    var agentsMove: Bool { sceneActive && !settings.value.lowBandwidthMode }
    var paneSize = CGSize.zero
    var previewCanvasSize: CGSize {
        let width = layout.width > 1 ? max(1, layout.width - (docked ? 320 : 0)) : 0
        let height = layout.height > 1 ? max(1, layout.height - PaneBar.height) : 0
        if paneSize.width > 1, paneSize.height > 1 {
            if showTerminal || width <= 1 || height <= 1 ||
                (paneSize.width > paneSize.height) == (width > height) {
                return paneSize
            }
            return CGSize(width: width, height: height)
        }
        if width > 1 {
            return CGSize(width: width, height: height > 1 ? height : max(1, width / CardMetrics.aspect(pane: .zero)))
        }
        return !layout.phone && layout.regular ? CGSize(width: 1024, height: 700) : CGSize(width: 390, height: 700)
    }
    var paneAspect: CGFloat { CardMetrics.aspect(pane: previewCanvasSize) }

    func dismissSidebarOverlay() {
        if sidebarOverlay { sidebarShown = false }
    }

    func cancelSuspension() {
        if closing { navigation.finishImmediately() }
        else if switching { navigation.reverse() }
        else if sidebarOverlay { sidebarShown = false }
        else if overview { navigation.dismissOverview() }
    }

    var disclosedSingles: Set<WorkspaceDestination.ID> = []
    var overviewLanding: WorkspaceDestination.ID?
    var overview = false {
        didSet { if !overview { overviewLanding = nil } }
    }
    var switching = false
    var showTerminal = false
    let imageInsertion = ImageInsertion()
    var homeVisible: Bool { !showTerminal && !overview }
    var panel: Panel?
    var pendingTermination: TerminationTarget?
    var error: String?
    var active = false
    private(set) var workspaces: [UUID: ThyraWorkspaceModel] = [:]
    private var connectedProfiles: [UUID: ThyraServerProfile] = [:]
    var current: OpenTerminal? { tabs.first { $0.id == selected } }
    var archive: WindowArchive {
        WindowArchive(tabs: tabs.filter { !$0.gone }.map {
            .init(descriptor: $0.archiveDescriptor, id: $0.id,
                  paneID: $0.paneID)
        }, selected: current?.gone == true ? nil : selected)
    }

    init(settings: SettingsStore, fake: Bool = false, portPool: PortPool = PortPool()) {
        self.settings = settings
        self.fake = fake
        credentials = Credentials(settings: settings)
        self.portPool = portPool
        registry.register(RoutedProvider(kind: .thyra, source: credentials) { source in
            var provider = ThyraSessionProvider(source: source)
            provider.onDiagnostic = Logger.bridge
            return provider
        })
        registry.register(RoutedProvider(kind: .ssh, source: credentials) { SSHSessionProvider(source: $0) })
        let home = settings.file.deletingLastPathComponent()
        registry.register(
            RoutedProvider(kind: .local, source: credentials) { route in
                LocalShellProvider(home: home) { descriptor in await route.open(descriptor) }
            })
        #if DEBUG
            if fake { for kind in SessionDescriptor.Kind.allCases { registry.register(FakeProvider(kind: kind)) } }
        #endif
        WindowDirectory.shared.windows.add(self)
        preloader.model = self
        // SwiftUI can construct transient windows. Start only for retained scenes.
        if !fake { Task { [weak self] in self?.reconcileServers() } }
    }

    func workspace(_ server: ThyraServerProfile) -> ThyraWorkspaceModel {
        if let model = workspaces[server.id], connectedProfiles[server.id] == server { return model }
        workspaces[server.id]?.invalidateConnection()
        TerminalScrollCache.purge(forPrefix: "thyra:\(server.id.uuidString):")
        let model = ThyraWorkspaceModel(serverID: server.id, source: credentials)
        workspaces[server.id] = model
        connectedProfiles[server.id] = server
        let cache = fake ? nil : WorkspaceCache(server: server)
        model.onSnapshot = { [weak self, weak model] tree in
            guard let self, let model, self.workspaces[server.id] === model else { return }
            self.identifyRestoredTabs(in: tree, server: server.id)
            self.reconcilePanes(model)
            self.reconcileStages(server: server)
            self.preloader.refresh()
            cache?.save(tree)
            self.syncShareBridge()
        }
        if let cache {
            Task { [weak self, weak model] in
                guard let saved = await cache.load(), let model, self?.workspaces[server.id] === model else { return }
                model.restoreSnapshot(saved)
                // A live tree may already have won the race with the cache.
                self?.identifyRestoredTabs(in: model.workspaces, server: server.id)
                self?.reconcileStages(server: server)
            }
            Task { [weak model] in await model?.connect() }
        }
        return model
    }

    // Older archives only carried the terminal number. Bind it once, before
    // a live handoff can reassign that number to another pane.
    private func identifyRestoredTabs(in tree: WorkspaceCache.Tree, server: UUID) {
        for tab in tabs where tab.paneID == nil {
            let descriptor = tab.session.descriptor
            guard descriptor.kind == .thyra, descriptor.profileID == server, let target = descriptor.target else { continue }
            guard let id = tree.lazy.flatMap(\.tabs).flatMap(\.panes).first(where: { $0.id == target })?.paneID else { continue }
            tab.paneID = id
            (tab.session.backend as? ThyraSession)?.adoptPaneIdentity(id)
        }
    }

    func reconcileServers() {
        for (id, old) in connectedProfiles where !settings.value.servers.contains(old) {
            workspaces.removeValue(forKey: id)?.invalidateConnection()
            connectedProfiles.removeValue(forKey: id)
            TerminalScrollCache.purge(forPrefix: "thyra:\(id.uuidString):")
            WorkspaceCache(server: old).remove()
            if !fake { ShareBridgeStore.shared.removeCredentials(for: old) }
        }
        for server in settings.value.servers { _ = workspace(server) }
        syncShareBridge()
    }
    func open(_ descriptor: SessionDescriptor, id: UUID = UUID(), prepare: Bool = true,
              paneID: String? = nil) {
        do {
            let identity = descriptor.kind == .thyra
                ? paneID ?? destinations.first { $0.contains(descriptor) }?.panes.first { $0.id == descriptor.target }?.paneID
                : nil
            if let identity, let server = descriptor.profileID,
               let stage = stages.values.first(where: { $0.key.server == server && $0.members[identity] != nil }) {
                if selected != stage.id || !showTerminal { select(stage.id) }
                stage.activate(identity)
                panel = nil
                return
            }
            let ready = preloader.take(identity, server: descriptor.profileID)
            let tab = OpenTerminal(try ready?.backend ?? registry.makeSession(for: descriptor), id: id,
                                   settings: settings, restored: !prepare, paneID: identity, preloaded: ready)
            tab.owner = self
            tabs.append(tab)
            rememberWorkspace(tab)
            #if DEBUG
            if fake { installExit(on: tab) }
            #endif
            select(tab.id, prepare: prepare)
            panel = nil
        } catch { self.error = error.localizedDescription }
    }
    func select(_ id: UUID, prepare: Bool = false) {
        guard let tab = tabs.first(where: { $0.id == id }), !tab.gone else { return }
        if let server = settings.value.servers.first(where: { $0.id == tab.session.descriptor.profileID }) {
            reconcileStages(server: server)
            guard tabs.contains(where: { $0 === tab }), !tab.gone else { return }
        }
        if let pane = tab.session.backend as? ThyraSession {
            Task { [viewerTheme] in
                if let viewerTheme { await pane.setViewerTheme(viewerTheme) }
                if prepare { await tab.session.prepareViewer() }
            }
        }
        dismissSidebarOverlay()
        if selected != id && !switching { previews.remember(current) }
        // Showing a pane only watches it; it takes the grid when the user types.
        if selected != id || !showTerminal { Logger.log("tab.select", session: tab.session.id) }
        overview = false
        tab.lastSelected = .now
        selected = id
        showTerminal = true
        preloader.wake()
        syncShareBridge()
    }
    func take(_ id: UUID, selectNext: Bool = true) -> OpenTerminal? {
        guard let i = tabs.firstIndex(where: { $0.id == id && !$0.gone }) else { return nil }
        let old = tabs.remove(at: i)
        old.draftSync?.flush()
        old.stage?.finish(with: old, controlled: false)
        previews.forget(id)
        let cacheKey = old.session.scrollCacheKey
        if !tabs.contains(where: { $0.session.scrollCacheKey == cacheKey }) {
            TerminalScrollCache.purge(forKey: cacheKey)
        }
        if selected == id {
            let next = selectNext && !tabs.isEmpty ? tabs[min(i, tabs.count - 1)] : nil
            if showTerminal { navigation.present(tab: next, replacing: old) }
            else { selected = next?.id }
            previews.forget(id)
        }
        if tabs.isEmpty { dismissSidebarOverlay(); showTerminal = false }
        return old
    }
    func close(_ id: UUID) {
        if navigation.enqueueIfMoving({ $0.close(id) }) { return }
        let keepStripFocus = layout.regular && settings.value.showSessionTabs
        if selected == id && showTerminal && !overview && !keepStripFocus {
            guard tabs.contains(where: { $0.id == id && !$0.gone }) else { return }
            navigation.dismiss(to: .home) { [weak self] in
                guard let self, let tab = self.take(id, selectNext: false) else { return }
                Task { await tab.session.close() }
            }
            return
        }
        guard let tab = take(id, selectNext: keepStripFocus) else { return }
        Task { await tab.session.close() }
    }
    func restore(_ archive: WindowArchive) {
        guard tabs.isEmpty else { return }
        for entry in archive.tabs where !tabs.contains(where: { $0.id == entry.id }) {
            var descriptor = entry.descriptor
            if descriptor.kind == .thyra, descriptor.profileID == AppSettings.formerDevID,
               !settings.value.servers.contains(where: { $0.id == AppSettings.formerDevID }),
               let primary = AppSettings.seededServers.first, settings.value.servers.contains(primary) {
                descriptor.profileID = primary.id
            }
            open(descriptor, id: entry.id, prepare: false, paneID: entry.paneID)
        }
        if let selected = archive.selected { select(selected) }
        else { selected = nil; showTerminal = false }
    }
    /// Manually focuses the active terminal grid so keys and shortcuts (Esc,
    /// Ctrl+C, arrows, etc.) can be sent even when no input box is present on
    /// screen (e.g. Claude Code `/status` or modal screens). Never writes
    /// `composerOpen = false` so temporary keyboard handoff does not
    /// permanently suppress the automatic composer after resigning.
    func focusTerminalKeyboard(showAccessory: Bool = false) {
        guard showTerminal, !overview, !inputSuspended, let tab = current else { return }
        let target = tab.voiceTarget
        guard !target.ended else { return }
        target.keyboardDismissed = false
        target.requestComposerFocus = false
        target.composerEditing = false
        let controller = (target.controller as? TerminalViewController)
            ?? (tab.controller as? TerminalViewController)
            ?? paneController
        _ = controller?.focusKeyboard(showAccessory: showAccessory)
    }

    func perform(_ command: String) {
        if closing { navigation.finishImmediately() }
        if command == "overview" { navigation.toggleOverview(); return }
        if command == "home" { navigation.showHome(); return }
        if navigation.enqueueIfMoving({ $0.perform(command) }) { return }
        if command == "sidebar" {
            guard showTerminal else { return }
            overview = false
            if layout.chromeExtras { sidebarShown.toggle() }
            else { navigation.showHome() }
            return
        }
        overview = false
        switch command {
        case "paneLeft", "paneRight", "paneUp", "paneDown":
            current?.stage?.move(command)
        case "workspacePrevious", "workspaceNext":
            if let next = WorkspaceDestination.neighbor(in: destinations, of: current.map(routingDescriptor),
                                                        forward: command == "workspaceNext") {
                enter(next)
            }
        case "inspector": inspect()
        case "new": panel = .picker
        case "search": panel = .palette
        case "clear": (current?.controller as? TerminalViewController)?.clearTerminal()
        case "find":
            if !showTerminal { homeSearchRequest += 1; return }
            guard let tab = current, let controller = tab.controller as? TerminalViewController else { return }
            if let pane = tab.session.backend as? ThyraSession {
                Task {
                    do {
                        let history = try await pane.history()
                        guard current === tab, controller.viewIfLoaded?.window != nil else { return }
                        showText(history.text, title: history.truncated ? "Last 1,000 Lines" : "Scrollback", from: controller, find: true)
                    } catch { self.error = error.localizedDescription }
                }
            } else { controller.showFind() }
        case "settings": panel = .settings
        case "close": if let selected { close(selected) }
        case "terminate": if let current { requestTerminate(current) }
        case "local": open(.localShell)
        case "keyboard": focusTerminalKeyboard(showAccessory: true)
        case "larger", "smaller", "reset":
            settings.edit { s in
                s.appearance.fontSize =
                    command == "reset" ? 14 : min(48, max(8, s.appearance.fontSize + (command == "larger" ? 1 : -1)))
            }
        case "previous", "next":
            let tabs = tabs.filter { !$0.ended }
            if let i = tabs.firstIndex(where: { $0.id == selected }) {
                select(tabs[(i + (command == "next" ? 1 : -1) + tabs.count) % tabs.count].id)
            }
        default:
            if command.hasPrefix("tab"), let n = Int(command.dropFirst(3)), tabs.indices.contains(n - 1) {
                select(tabs[n - 1].id)
            }
        }
    }
    func isShortcut(_ key: TerminalKey) -> Bool {
        AppCommand.all.contains { command in
            if command.id.hasPrefix("pane"), current?.stage == nil { return false }
            return Chord(settings.value.keybindings[command.id] ?? command.chord, prefix: settings.value.prefix)?.matches(key)
                == true
        }
    }
    private func flushDrafts() {
        for tab in tabs { tab.draftSync?.flush() }
        for stage in stages.values {
            for member in stage.members.values where member !== stage.current { member.draftSync?.flush() }
        }
    }
    func foreground(_ active: Bool) {
        if !active { flushDrafts() }
        let returning = !self.active && active
        self.active = active
        WindowDirectory.shared.refreshIdleTimer()
        guard returning else { return }
        settings.reload()
        reconcileServers()
        preloader.wake()
        for tree in workspaces.values { Task { await tree.foreground() } }
        for tab in tabs where !tab.ended { Task { await tab.session.foreground() } }
    }
    isolated deinit {
        flushDrafts()
        WindowDirectory.shared.windows.remove(self)
        WindowDirectory.shared.refreshIdleTimer()
        credentials.cancelAll()
        for model in workspaces.values { model.disconnect() }
        for stage in stages.values {
            for member in stage.members.values where member !== stage.current { Task { await member.session.close() } }
        }
        for tab in tabs { Task { await tab.session.close() } }
        preloader.close()
    }
}

extension SessionDescriptor {
    static let localShell = Self(kind: .local, title: "Local Shell")
    static func ssh(_ host: SSHHostProfile) -> Self {
        .init(kind: .ssh, profileID: host.id, target: host.startupCommand, title: host.name)
    }
    static func pane(_ pane: ThyraWorkspaceModel.Pane, server: ThyraServerProfile) -> Self {
        .init(kind: .thyra, profileID: server.id, target: pane.id, title: pane.sessionName)
    }
}

extension SecretStore {
    static func tailnet(_ server: ThyraServerProfile) -> String { "tailnet/" + cookie(server) }
}

extension Credentials {
    func tailnetSession(for server: ThyraServerProfile) async throws -> TailnetSignIn.Session? {
        guard let data = try secrets.data(SecretStore.tailnet(server)) else { return nil }
        return try? JSONDecoder().decode(TailnetSignIn.Session.self, from: data)
    }

    func saveTailnetSession(_ session: TailnetSignIn.Session?, for server: ThyraServerProfile) async throws {
        guard settings.value.servers.contains(server) else { throw ThyraClient.Failure.unknownConnection }
        try secrets.set(try session.map { try JSONEncoder().encode($0) }, for: SecretStore.tailnet(server))
        if secrets.service == "fun.yubo.thyra.credentials" {
            try? ShareBridgeStore.shared.saveTailnetSession(session, for: server)
        }
    }
}

/// Only the sidebar projection is cached. Keep it out of Documents, backups,
/// and other profiles, and serialize disk access away from the main actor.
struct WorkspaceCache: Sendable {
    typealias Tree = [ThyraWorkspaceModel.Workspace]
    private static let queue = DispatchQueue(label: "fun.yubo.thyra.workspace-cache", qos: .utility)
    private let file: URL

    init(server: ThyraServerProfile, directory: URL = .cachesDirectory) {
        let identity = "\(server.id)|\(server.origin.absoluteString)|\(server.usesAuthCookie)"
        let key = SHA256.hash(data: Data(identity.utf8)).map { String(format: "%02x", $0) }.joined()
        file = directory.appending(path: "workspace-\(key).json")
    }

    func load() async -> Tree? {
        await withCheckedContinuation { continuation in
            Self.queue.async {
                let tree = try? JSONDecoder().decode(Tree.self, from: Data(contentsOf: file))
                continuation.resume(returning: tree)
            }
        }
    }

    func save(_ tree: Tree) {
        Self.queue.async {
            try? JSONEncoder().encode(tree).write(to: file, options: [.atomic, .completeFileProtection])
        }
    }

    func remove() {
        Self.queue.async { try? FileManager.default.removeItem(at: file) }
    }
}
