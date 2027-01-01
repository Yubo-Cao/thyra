import Foundation
import Observation
import SessionKit

/// Where Thyra providers look up servers and the optional auth cookie (Keychain in the app).
public protocol ThyraServerSource: Sendable {
    func server(id: UUID) async -> ThyraServerProfile?
    func authCookie(serverID: UUID) async -> String?
    func tailnetSession(for server: ThyraServerProfile) async throws -> TailnetSignIn.Session?
    func saveTailnetSession(_ session: TailnetSignIn.Session?, for server: ThyraServerProfile) async throws
}

public extension ThyraServerSource {
    func tailnetSession(for server: ThyraServerProfile) async throws -> TailnetSignIn.Session? { nil }
    func saveTailnetSession(_ session: TailnetSignIn.Session?, for server: ThyraServerProfile) async throws {}
}

/// Server profile IDs are stable across windows and their independently constructed sidebar models.
@MainActor private enum Connections {
    final class Entry {
        weak var connection: ThyraConnection?
        init(_ connection: ThyraConnection) { self.connection = connection }
    }
    static var entries: [UUID: Entry] = [:]

    static func get(_ id: UUID, source: any ThyraServerSource) -> ThyraConnection {
        if let existing = entries[id]?.connection { return existing }
        entries = entries.filter { $0.value.connection != nil }
        let connection = ThyraConnection(serverID: id, source: source)
        entries[id] = Entry(connection)
        return connection
    }
}

/// Builds native sessions for a terminal or pane in a server profile.
public struct ThyraSessionProvider: SessionProvider {
    public let kind = SessionDescriptor.Kind.thyra
    public let source: any ThyraServerSource
    public var onDiagnostic: (@Sendable (UUID, ThyraDiagnostic) -> Void)?
    public init(source: any ThyraServerSource) { self.source = source }

    @MainActor public func makeSession(for descriptor: SessionDescriptor) throws -> any TerminalSession {
        guard descriptor.kind == .thyra, let id = descriptor.profileID else { throw ThyraClient.Failure.unknownConnection }
        return try ThyraSession(descriptor: descriptor, connection: connection(for: id), onDiagnostic: onDiagnostic)
    }

    @MainActor public func connection(for serverID: UUID) -> ThyraConnection {
        Connections.get(serverID, source: source)
    }
}

/// Live herdr state for one server, for the sidebar.
@MainActor @Observable
public final class ThyraWorkspaceModel {
    public struct Pane: Identifiable, Equatable, Sendable, Codable {
        public var id: String           // terminal id used as SessionDescriptor.target
        public var title: String
        public var terminalCreatedMS: Int?
        public var paneID: String       // stable Herdr pane used for mutations
        public var agent: String?       // agent name when herdr knows it ("claude", "codex"...)
        /// The stable agent identity can differ from the customized display name.
        public var agentID: String?
        public var cwd: String?
        public var label: String?
        public var state: String?       // idle / working / blocked / done ...
        /// With state "background": jobs whose end prompts the agent again, as
        /// "slurm:<host>/<ids>".
        public var waitsFor: [String]?
        public var lastActivity: Date?
        public var focused: Bool
        public init(id: String, title: String, agent: String? = nil, state: String? = nil, focused: Bool = false) {
            self.paneID = id
            self.id = id; self.title = title; self.agent = agent; self.state = state; self.focused = focused
        }
    }
    public struct Tab: Identifiable, Equatable, Sendable, Codable {
        public var id: String
        public var title: String
        public var panes: [Pane]
        /// Per-tab focus, even when another tab has global focus. An unseen
        /// inactive split needs a read-only fetchLayout(_:) to learn its focus.
        public var focusedPaneID: String?
        /// Unknown until a layout is observed for this tab.
        public var zoomed: Bool?
        public init(id: String, title: String, panes: [Pane], focusedPaneID: String? = nil, zoomed: Bool? = nil) {
            self.id = id; self.title = title; self.panes = panes
            self.focusedPaneID = focusedPaneID ?? panes.first(where: \.focused)?.paneID
                ?? (panes.count == 1 ? panes.first?.paneID : nil)
            self.zoomed = zoomed
        }
    }
    public struct Workspace: Identifiable, Equatable, Sendable, Codable {
        public var id: String
        public var title: String
        public var tabs: [Tab]
        /// Fallback for a workspace whose panes don't yet report agent states.
        public var state: String?
        public var activeTabID: String?
        /// Older bridges and saved snapshots may omit workspace permissions.
        public var canEdit: Bool?
        /// The folder it is filed in (see `WorkspaceFolder`).
        public var group: String?
        /// The workspace it is nested in.
        public var parent: String?
        public init(id: String, title: String, tabs: [Tab], activeTabID: String? = nil) {
            self.id = id; self.title = title; self.tabs = tabs; self.activeTabID = activeTabID
        }
    }
    public enum ConnectionState: Equatable, Sendable { case idle, connecting, connected, failed(String) }

    public let serverID: UUID
    /// A status event invalidates its workspace summary and panes, not the
    /// enclosing SwiftUI list. Keep the value snapshot API for search and cache.
    @MainActor @Observable public final class WorkspaceRow: Identifiable {
        public nonisolated let id: String
        public fileprivate(set) var value: Workspace {
            didSet {
                if group != value.group ?? "" { group = value.group ?? "" }
                if parent != value.parent { parent = value.parent }
            }
        }
        /// Observed on their own: the list's outline does not depend on statuses.
        public private(set) var group: String
        public private(set) var parent: String?

        fileprivate init(_ value: Workspace) {
            id = value.id
            group = value.group ?? ""
            parent = value.parent
            self.value = value
        }
    }

    public private(set) var workspaceRows: [WorkspaceRow] = []
    public private(set) var workspaces: [Workspace] {
        get { workspaceRows.map(\.value) }
        set {
            if workspaceRows.map(\.id) == newValue.map(\.id) {
                for (row, value) in zip(workspaceRows, newValue) where row.value != value { row.value = value }
            } else {
                workspaceRows = newValue.map(WorkspaceRow.init)
            }
        }
    }
    public private(set) var state: ConnectionState = .idle
    /// Folders and order are shared: only instance admins change them.
    public private(set) var canArrange = false
    /// Newer servers move a pane into another workspace.
    public private(set) var canMovePanes = false
    /// Newer servers put a workspace inside another one.
    private var canNest = false
    public var nests: Bool {
        #if DEBUG
        if subscription == nil { return true }
        #endif
        return canNest
    }
    /// Panes on their way to another workspace.
    public private(set) var moving: Set<String> = []
    @ObservationIgnored private var arranging: [(id: UUID, request: ThyraRPC.WorkspaceArrangeParams)] = []
    public private(set) var lastError: String?
    /// Cards from agents that this account has not opened.
    public private(set) var unreadMessages = 0
    /// Changes whenever the inbox does.
    public private(set) var messagesRevision = 0
    @ObservationIgnored public var onSnapshot: (([Workspace]) -> Void)?
    @ObservationIgnored private var enrichment: Task<Void, Never>?
    @ObservationIgnored private var agents: [ThyraRPC.AgentInfo] = []

    @ObservationIgnored public var onNotification: ((ThyraRPC.NotificationPush) -> Void)?
    @ObservationIgnored let connection: ThyraConnection
    @ObservationIgnored private var subscription: UUID?
    @ObservationIgnored private var listener: Task<Void, Never>?
    @ObservationIgnored private var reconciliation: Task<Void, Never>?
    /// Only live pushes supply evidence. A hint still requires confirmation
    /// before closing a session. Cached trees never contribute identities.
    public private(set) var removalEvidence: Set<String> = []
    public private(set) var layouts: [String: PaneLayoutHistory] = [:]
    public private(set) var refreshRevision = 0
    @ObservationIgnored private var liveTree = false
    @ObservationIgnored private var draftOwner: String?
    @ObservationIgnored private let drafts = NSMapTable<NSString, PromptDraftSync>.strongToWeakObjects()
    @ObservationIgnored var draftDirectory = URL.applicationSupportDirectory.appending(component: "PromptDrafts")

    public var hasLiveSnapshot: Bool { liveTree }

    /// Never derive a write address from the sidebar's disk cache.
    public func promptDraft(paneID: String) -> PromptDraftSync? {
        guard liveTree, let context, let draftOwner else { return nil }
        for workspace in workspaces where workspace.canEdit != false {
            guard let pane = workspace.tabs.lazy.flatMap(\.panes).first(where: { $0.paneID == paneID }),
                  !pane.id.isEmpty, let created = pane.terminalCreatedMS else { continue }
            let target = ThyraRPC.DraftTarget(pane_id: paneID, terminal_id: pane.id,
                                              terminal_created_ms: created, kind: .terminal)
            let draft = PromptDraftSync.open(.init(connection: connection, scope: context, profile: serverID,
                owner: draftOwner, workspace: workspace.id, target: target, directory: draftDirectory))
            drafts.setObject(draft, forKey: paneID as NSString)
            return draft
        }
        return nil
    }
    @ObservationIgnored private var layoutVersion = 0
    @ObservationIgnored private var layoutVersions: [String: Int] = [:]
    @ObservationIgnored private var waiters: [UUID: AsyncStream<Void>.Continuation] = [:]
    @ObservationIgnored private var context: ThyraConnection.Context? {
        didSet {
            guard context != oldValue else { return }
            layouts = [:]
            layoutVersions = [:]
            liveTree = false
            draftOwner = nil
            drafts.removeAllObjects()
            removalEvidence = []
            finishWaiters()
        }
    }
    @ObservationIgnored private var refresh: Task<Void, any Error>?
    @ObservationIgnored private var scheduled: Task<Void, Never>?

    public init(serverID: UUID, source: any ThyraServerSource) {
        self.serverID = serverID
        self.connection = Connections.get(serverID, source: source)
    }

    #if DEBUG
    public func replaceSnapshotForTesting(_ tree: [Workspace]) {
        guard state == .idle else { return }
        workspaces = tree
        refreshRevision += 1
        onSnapshot?(tree)
    }
    #endif

    public func restoreSnapshot(_ tree: [Workspace]) {
        guard state != .connected, workspaces.isEmpty else { return }
        workspaces = tree
    }

    deinit { enrichment?.cancel(); listener?.cancel(); reconciliation?.cancel(); scheduled?.cancel(); refresh?.cancel() }

    public func connect() async {
        if let subscription {
            guard case .failed = state else { return }
            await load(subscription)
            return
        }
        let id = UUID()
        subscription = id
        state = .connecting
        let updates = await connection.subscribe(id, frames: false)
        guard subscription == id else { await connection.unsubscribe(id); return }
        // The bridge forwards a subset of Herdr events. In particular a pane label can
        // change without a push. Defer background reads on congested links.
        reconciliation = Task { [weak self, connection] in
            while !Task.isCancelled {
                let tier = await connection.linkQuality().tier
                let delay: Duration = tier == .degraded || tier == .poor ? .seconds(45) : .seconds(15)
                do { try await Task.sleep(for: delay) } catch { return }
                self?.scheduleRefresh(immediate: true)
            }
        }
        listener = Task { [weak self] in
            for await update in updates {
                guard let self, subscription == id else { return }
                switch update {
                case .display, .quality, .binary, .invalidFrame: break
                case .ready(let scope, _):
                    if context != scope {
                        context = scope
                        if state != .connecting { scheduleRefresh(immediate: true) }
                    }
                case .offline(let reason):
                    context = nil
                    cancelRefresh()
                    agents = []
                    lastError = reason
                    state = .failed(reason)
                case .push(let push):
                    if case .notificationPush(let notice) = push { onNotification?(notice); continue }
                    if case .messageBoardPush = push { await refreshMessages(); continue }
                    guard let context, context.matches(push), case .herdrEventMsg(let event) = push else { continue }
                    if event.name == "draft.changed" {
                        if let change = try? convert(event.data, to: ThyraRPC.DraftChangedEvent.self) {
                            drafts.object(forKey: change.pane_id as NSString)?.receive(change, in: context)
                        }
                        continue
                    }
                    applyTopologyEvent(event)
                    let name = event.name
                    if applyAgentEvent(event), refresh == nil { continue }
                    if name == "session.resync_required" || ["pane.", "workspace.", "tab.", "agent.", "worktree.", "layout."].contains(where: name.hasPrefix) {
                        scheduleRefresh(immediate: false)
                    }
                }
            }
        }
        await load(id)
    }

    private func load(_ id: UUID) async {
        state = .connecting
        do {
            try await connection.connect()
            let scope = try await connection.context()
            guard subscription == id else { return }
            context = scope
            try await reload(in: scope)
        } catch {
            if subscription == id { failed(error) }
        }
    }

    private func failed(_ error: any Error) {
        let reason = BridgeDiagnostics.report(error, operation: "workspace refresh")
        lastError = reason
        state = .failed(reason)
    }

    /// Drop only this generation. Another scene may already have replaced it.
    public func invalidateConnection() {
        disconnect()
        guard Connections.entries[serverID]?.connection === connection else { return }
        Connections.entries.removeValue(forKey: serverID)
        Task { [connection] in await connection.close() }
    }

    public func disconnect() {
        let id = subscription
        subscription = nil
        listener?.cancel()
        listener = nil
        reconciliation?.cancel()
        reconciliation = nil
        cancelRefresh()
        context = nil
        workspaces = []
        lastError = nil
        agents = []
        state = .idle
        if let id { Task { await connection.unsubscribe(id) } }
    }

    /// Read the inbox count. Guests have no inbox: they keep a count of zero.
    public func refreshMessages() async {
        if let page = try? await messages(limit: 1) { unreadMessages = page.unread_count }
        messagesRevision += 1
    }

    public func foreground() async { await connection.foreground() }

    public func refreshWorkspaces() async {
        guard state == .connected, let context else { await connect(); return }
        do { try await reload(in: context) }
        catch { if self.context == context { failed(error) } }
    }

    public func resume() async { await connection.resume() }

    private func cancelRefresh() {
        enrichment?.cancel()
        enrichment = nil
        scheduled?.cancel()
        scheduled = nil
        refresh?.cancel()
        refresh = nil
    }

    /// Coalesce event bursts, including mutations arriving during an in-flight topology read.
    private func scheduleRefresh(immediate: Bool) {
        guard scheduled == nil, let scope = context else { return }
        scheduled = Task { [weak self] in
            if !immediate { try? await Task.sleep(for: .milliseconds(75)) }
            guard !Task.isCancelled, let self else { return }
            if let refresh {
                _ = try? await refresh.value
                if immediate && !Task.isCancelled { scheduled = nil; return }
            }
            guard !Task.isCancelled, context == scope else { return }
            scheduled = nil
            do { try await reload(in: scope) }
            catch {
                guard context == scope else { return }
                if state == .connected, !workspaceRows.isEmpty,
                   (error as? ThyraClient.Failure) == .timedOut || (error as? URLError)?.code == .timedOut {
                    lastError = BridgeDiagnostics.report(error, operation: "workspace reconciliation")
                    return
                }
                failed(error)
            }
        }
    }

    /// Wait for a live topology read newer than the caller's revision. A
    /// timeout, cancellation or connection change leaves the caller to replan.
    @discardableResult
    public func awaitRefresh(after revision: Int, timeout: Duration = .seconds(1)) async -> Bool {
        guard let context else { return false }
        if liveTree, refreshRevision > revision { return true }
        let id = UUID()
        let (events, continuation) = AsyncStream<Void>.makeStream()
        waiters[id] = continuation
        let deadline = Task {
            try? await Task.sleep(for: timeout)
            continuation.finish()
        }
        defer { deadline.cancel(); waiters[id] = nil }
        scheduleRefresh(immediate: false)
        for await _ in events {}
        return !Task.isCancelled && self.context == context && liveTree && refreshRevision > revision
    }

    private func finishWaiters() {
        for waiter in waiters.values { waiter.finish() }
        waiters.removeAll()
    }

    public func layout(forTab tabID: String) -> ThyraRPC.PaneLayout? { layouts[tabID]?.current }

    /// Read-only, including during previews. Prefer a push that overtook the RPC.
    @discardableResult
    public func fetchLayout(_ paneID: String) async throws -> ThyraRPC.PaneLayout {
        guard let context else { throw ThyraClient.Failure.disconnected }
        let version = layoutVersion
        let result = try await connection.call(.paneLayout, ThyraRPC.PaneLayoutParams(pane_id: paneID),
                                               as: ThyraRPC.PaneLayoutResult.self, in: context)
        guard self.context == context else { throw ThyraClient.Failure.disconnected }
        let tab = result.layout.tab_id
        if (layoutVersions[tab] ?? 0) > version {
            guard let newer = layout(forTab: tab) else { throw CancellationError() }
            return newer
        }
        storeLayout(result.layout)
        return result.layout
    }

    private func storeLayout(_ layout: ThyraRPC.PaneLayout) {
        let tab = layout.tab_id
        layoutVersion += 1
        layoutVersions[tab] = layoutVersion
        let old = layouts[tab]
        // A repeated fetch after a close must not displace the pre-close geometry.
        let same = old.map { StageLayout($0.current).rects == StageLayout(layout).rects &&
            $0.current.zoomed == layout.zoomed } ?? false
        layouts[tab] = PaneLayoutHistory(current: layout, previous: same ? old?.previous : old?.current)
        guard liveTree, let row = workspaceRows.first(where: { $0.id == layout.workspace_id }),
              let index = row.value.tabs.firstIndex(where: { $0.id == tab }) else { return }
        row.value.tabs[index].focusedPaneID = layout.focused_pane_id
        row.value.tabs[index].zoomed = layout.zoomed
    }

    // Focus-only changes do not send layout.updated. Preserve both geometry
    // snapshots and fence off older pane.layout replies.
    private func focusLayout(_ tab: String, pane: String) {
        guard let history = layouts[tab], history.current.focused_pane_id != pane else { return }
        let layout = history.current
        guard layout.panes.contains(where: { $0.pane_id == pane }) else { return }
        let updated = ThyraRPC.PaneLayout(workspace_id: layout.workspace_id, tab_id: tab, zoomed: layout.zoomed,
            area: layout.area, focused_pane_id: pane, panes: layout.panes.map {
                .init(pane_id: $0.pane_id, focused: $0.pane_id == pane, rect: $0.rect)
            }, splits: layout.splits)
        storeLayout(updated)
    }

    private func applyingLayouts(_ tree: [Workspace], since version: Int) -> [Workspace] {
        var result = tree
        var known: [String: String] = [:]
        if liveTree {
            for tab in workspaces.flatMap(\.tabs) { known[tab.id] = tab.focusedPaneID }
        }
        for w in tree.indices {
            for t in tree[w].tabs.indices {
                let tab = tree[w].tabs[t]
                let layout = layout(forTab: tab.id)
                if let layout, layout.workspace_id != tree[w].id { continue }
                let newer = (layoutVersions[tab.id] ?? 0) > version
                if let live = tab.panes.first(where: \.focused)?.paneID, !newer {
                    focusLayout(tab.id, pane: live)
                } else {
                    // Herdr only sets Pane.focused for the globally active pane.
                    let focus = layout?.focused_pane_id ?? known[tab.id]
                    if let focus, tab.panes.contains(where: { $0.paneID == focus }) {
                        result[w].tabs[t].focusedPaneID = focus
                    }
                }
                result[w].tabs[t].zoomed = layout?.zoomed
            }
        }
        return result
    }

    private func arranged(_ tree: [Workspace]) -> [Workspace] {
        arranging.reduce(tree) { $1.request.applied(to: $0) }
    }

    private func applyTopologyEvent(_ event: ThyraRPC.HerdrEventMsg) {
        switch event.name {
        case "tab.focused":
            guard liveTree, let focus = try? convert(event.data, to: ThyraRPC.TabFocusedEvent.self),
                  let row = workspaceRows.first(where: { $0.id == focus.workspace_id }) else { return }
            row.value.activeTabID = focus.tab_id
        case "pane.focused":
            guard let focus = try? convert(event.data, to: ThyraRPC.PaneFocusedEvent.self) else { return }
            if liveTree, let row = workspaceRows.first(where: { $0.id == focus.workspace_id }),
               let index = row.value.tabs.firstIndex(where: { $0.panes.contains { $0.paneID == focus.pane_id } }) {
                let tab = row.value.tabs[index].id
                row.value.activeTabID = tab
                row.value.tabs[index].focusedPaneID = focus.pane_id
                focusLayout(tab, pane: focus.pane_id)
            } else if let layout = layouts.values.first(where: { history in
                history.current.workspace_id == focus.workspace_id &&
                    history.current.panes.contains { $0.pane_id == focus.pane_id }
            }) {
                focusLayout(layout.current.tab_id, pane: focus.pane_id)
            }
        case "layout.updated":
            if let update = try? convert(event.data, to: ThyraRPC.LayoutUpdatedEvent.self) {
                storeLayout(update.layout)
            }
        case "pane.exited", "pane.closed":
            if case .string(let pane) = event.data["pane_id"] { removalEvidence.insert(pane) }
        case "workspace.closed":
            guard liveTree, case .string(let workspace) = event.data["workspace_id"],
                  let row = workspaceRows.first(where: { $0.id == workspace }) else { return }
            removalEvidence.formUnion(row.value.tabs.flatMap(\.panes).map(\.paneID))
        case "pane.moved":
            guard let move = try? convert(event.data, to: ThyraRPC.PaneMovedEvent.self) else { return }
            removalEvidence.remove(move.previous_pane_id)
            removalEvidence.remove(move.pane.pane_id)
            for tab in [move.previous_tab_id, move.pane.tab_id] {
                layoutVersion += 1
                layoutVersions[tab] = layoutVersion
                layouts[tab] = nil
            }
        default: break
        }
    }

    /// Whether the event says all there is to know, so nothing needs a refresh.
    func applyAgentEvent(_ event: ThyraRPC.HerdrEventMsg) -> Bool {
        if event.name == "pane.agent_detected" {
            guard let detected = try? convert(event.data, to: ThyraRPC.PaneAgentDetectedEvent.self),
                  let row = workspaceRows.first(where: { $0.id == detected.workspace_id }) else { return false }
            for tab in row.value.tabs.indices {
                guard let index = row.value.tabs[tab].panes.firstIndex(where: { $0.paneID == detected.pane_id }) else { continue }
                var pane = row.value.tabs[tab].panes[index]
                if detected.released == true {
                    pane.agent = nil
                    pane.agentID = nil
                    if let status = detected.final_status { pane.state = status }
                    pane.waitsFor = nil
                } else if let identity = detected.agent {
                    pane.agentID = identity
                    pane.agent = identity
                }
                guard pane != row.value.tabs[tab].panes[index] else { return true }
                enrichment?.cancel()
                agents.removeAll { $0.pane_id == pane.paneID }
                row.value.tabs[tab].panes[index] = pane
                return true
            }
            return false
        }
        guard event.name == "pane.agent_status_changed",
              let change = try? convert(event.data, to: ThyraRPC.PaneAgentStatusChangedEvent.self),
              let row = workspaceRows.first(where: { $0.id == change.workspace_id }) else { return false }
        for tab in row.value.tabs.indices {
            guard let index = row.value.tabs[tab].panes.firstIndex(where: { $0.paneID == change.pane_id }) else { continue }
            var pane = row.value.tabs[tab].panes[index]
            pane.state = change.agent_status
            // The event does not say what background work it waits for: a refresh does.
            let complete = change.agent_status != "background"
            if complete { pane.waitsFor = nil }
            if let identity = change.agent { pane.agentID = identity }
            pane.agent = change.display_agent ?? change.agent ?? pane.agent
            if pane.label == nil, let title = change.title, !title.isEmpty { pane.title = title }
            guard pane != row.value.tabs[tab].panes[index] else { return complete }
            enrichment?.cancel()
            agents.removeAll { $0.pane_id == pane.paneID }
            row.value.tabs[tab].panes[index] = pane
            return complete
        }
        return false
    }

    private func reload(in scope: ThyraConnection.Context) async throws {
        if let refresh { return try await refresh.value }
        let task = Task { [self] in
            defer { if context == scope { refresh = nil } }
            let version = layoutVersion
            async let ws = connection.call(.workspaceList, ThyraRPC.WorkspaceListParams(), as: ThyraRPC.WorkspaceListResult.self, in: scope)
            async let ts = connection.call(.tabList, ThyraRPC.TabListParams(), as: ThyraRPC.TabListResult.self, in: scope)
            async let ps = connection.panes(in: scope)
            // agent.list can do remote filesystem work. The panes already
            // contain basic status, so don't hold navigation up for it.
            enrichment?.cancel()
            let metadata = Task { [connection] in
                try await connection.call(.agentList, ThyraRPC.AgentListParams(), as: ThyraRPC.AgentListResult.self, in: scope)
            }
            let (workspaces, tabs, panes) = try await (ws.workspaces, ts.tabs, ps)
            try Task.checkCancellation()
            guard context == scope else { throw ThyraClient.Failure.disconnected }
            let owner = await connection.draftOwner(in: scope)
            let hello = await connection.hello
            let principal = hello?.principal
            let snapshot = await Self.treeOffMain(workspaces, tabs, panes, agents)
            guard !Task.isCancelled, context == scope else { throw CancellationError() }
            let tree = arranged(applyingLayouts(snapshot, since: version))
            let firstSnapshot = !liveTree
            draftOwner = owner
            canArrange = principal?.kind == .local || principal?.role == .admin
            canMovePanes = canArrange && hello?.capabilities.pane_move_workspace == true
            canNest = canArrange && hello?.capabilities.workspace_parent == true
            liveTree = true
            refreshRevision += 1
            finishWaiters()
            if firstSnapshot || self.workspaces != tree || state != .connected {
                self.workspaces = tree
                onSnapshot?(tree)
            }
            lastError = nil
            state = .connected
            enrichment = Task { [weak self] in
                do {
                    let result = try await metadata.value
                    guard !Task.isCancelled, let self, self.context == scope else { return }
                    self.agents = result.agents
                    let snapshot = await Self.treeOffMain(workspaces, tabs, panes, result.agents)
                    guard !Task.isCancelled, self.context == scope else { return }
                    let updated = self.arranged(self.applyingLayouts(snapshot, since: version))
                    if updated != self.workspaces {
                        self.workspaces = updated
                        self.onSnapshot?(updated)
                    }
                } catch {
                    if !Task.isCancelled { _ = BridgeDiagnostics.report(error, operation: "agent.list") }
                }
            }
        }
        refresh = task
        try await task.value
    }

    @concurrent private static func treeOffMain(_ workspaces: [ThyraRPC.Workspace], _ tabs: [ThyraRPC.Tab],
                                                 _ panes: [ThyraRPC.Pane], _ agents: [ThyraRPC.AgentInfo]) async -> [Workspace] {
        tree(workspaces, tabs, panes, agents)
    }

    nonisolated static func tree(_ workspaces: [ThyraRPC.Workspace], _ tabs: [ThyraRPC.Tab],
                                 _ panes: [ThyraRPC.Pane], _ agents: [ThyraRPC.AgentInfo]) -> [Workspace] {
        let byPane = Dictionary(agents.map { ($0.pane_id, $0) }, uniquingKeysWith: { _, last in last })
        let byTab = Dictionary(grouping: panes, by: \.tab_id)
        let byWorkspace = Dictionary(grouping: tabs, by: \.workspace_id)
        return workspaces.map { ws in
            var workspace = Workspace(id: ws.workspace_id, title: ws.label, tabs: (byWorkspace[ws.workspace_id] ?? []).map { tab in
                Tab(id: tab.tab_id, title: tab.label, panes: (byTab[tab.tab_id] ?? []).map { p in
                    let agent = byPane[p.pane_id]
                    var pane = Pane(id: p.terminal_id,
                                    title: p.label ?? p.terminal_title_stripped ?? p.title ?? p.pane_id,
                                    agent: agent?.display_agent ?? agent?.name ?? p.display_agent ?? agent?.agent ?? p.agent,
                                    state: agent?.agent_status ?? p.agent_status, focused: p.focused)
                    pane.paneID = p.pane_id
                    pane.terminalCreatedMS = p.terminal_created_ms
                    pane.label = p.label
                    pane.agentID = agent?.agent ?? p.agent
                    pane.cwd = p.foreground_cwd ?? p.cwd
                    pane.waitsFor = (agent?.waiting_for ?? p.waiting_for)?.map(\.label)
                    if let ms = [agent?.last_activity_at, p.last_activity_at].compactMap({ $0 }).max(), ms > 0 {
                        pane.lastActivity = Date(timeIntervalSince1970: Double(ms) / 1000)
                    }
                    return pane
                })
            })
            workspace.canEdit = ws.capabilities?.contains(.edit) ?? ws.access.map { $0 == .owner || $0 == .editor }
            workspace.activeTabID = ws.active_tab_id
            workspace.group = ws.group
            workspace.parent = ws.parent
            workspace.state = ws.agent_status
            return workspace
        }
    }

    private func mutate<P: Encodable & Sendable, R: Decodable & Sendable>(_ method: ThyraRPC.Method, _ params: P,
                                                                          _ type: R.Type,
                                                                          removing: Set<String> = []) async throws {
        guard let context else { throw ThyraClient.Failure.disconnected }
        _ = try await connection.call(method, params, as: type, in: context)
        if !removing.isEmpty { removalEvidence.formUnion(removing) }
        if let refresh { _ = try? await refresh.value }
        guard self.context == context else { throw ThyraClient.Failure.disconnected }
        try await reload(in: context)
    }

    private func pane(_ id: String) -> Pane? {
        for ws in workspaces {
            for tab in ws.tabs {
                if let match = tab.panes.first(where: { $0.id == id || $0.paneID == id }) { return match }
            }
        }
        return nil
    }

    /// Only the caller that still owns navigation should select the returned pane.
    public func launch(workspaceID: String?, title: String? = nil, path: String? = nil,
                       agent: ThyraRPC.LauncherLaunchParamsAgent? = nil,
                       view: ThyraRPC.LauncherLaunchParamsView = .gui) async throws -> (pane: Pane, warning: String?) {
        guard let context else { throw ThyraClient.Failure.disconnected }
        let created: String
        var warning: String?
        if let agent {
            let params = ThyraRPC.LauncherLaunchParams(path: path ?? "~", agent: agent, view: view, workspace_id: workspaceID)
            let reply = try await connection.begin(.launcherLaunch, params, in: context, timeout: .seconds(45))
            let result = try await reply.value(ThyraRPC.LauncherLaunchResult.self)
            created = result.pane_id
            warning = result.start_error
        } else if let workspaceID {
            let params = ThyraRPC.TabCreateParams(workspace_id: workspaceID, focus: false)
            created = try await connection.call(.tabCreate, params, as: ThyraRPC.TabCreateResult.self, in: context).root_pane.pane_id
        } else {
            let params = ThyraRPC.WorkspaceCreateParams(cwd: path, label: title, focus: false)
            created = try await connection.call(.workspaceCreate, params, as: ThyraRPC.WorkspaceCreateResult.self, in: context).root_pane.pane_id
        }
        if let refresh { _ = try? await refresh.value }
        guard self.context == context else { throw ThyraClient.Failure.disconnected }
        try await reload(in: context)
        guard let match = workspaces.lazy.flatMap(\.tabs).flatMap(\.panes).first(where: { $0.paneID == created }) else {
            throw ThyraClient.Failure.invalidTerminal
        }
        return (match, warning)
    }

    public func createWorkspace(title: String?) async throws {
        try await mutate(.workspaceCreate, ThyraRPC.WorkspaceCreateParams(label: title, focus: true), ThyraRPC.WorkspaceCreateResult.self)
    }

    public func createTab(workspaceID: String) async throws {
        try await mutate(.tabCreate, ThyraRPC.TabCreateParams(workspace_id: workspaceID, focus: true), ThyraRPC.TabCreateResult.self)
    }

    public func splitPane(_ paneID: String, vertical: Bool) async throws {
        let params = ThyraRPC.PaneSplitParams(target_pane_id: pane(paneID)?.paneID ?? paneID, direction: vertical ? .right : .down, focus: true)
        try await mutate(.paneSplit, params, ThyraRPC.PaneSplitResult.self)
    }

    public func closePane(_ paneID: String) async throws {
        let target = pane(paneID)?.paneID ?? paneID
        try await mutate(.paneClose, ThyraRPC.PaneCloseParams(pane_id: target), ThyraRPC.PaneCloseResult.self,
                         removing: [target])
    }

    public func renamePane(_ paneID: String, title: String?) async throws {
        try await mutate(.paneRename, ThyraRPC.PaneRenameParams(label: title, pane_id: pane(paneID)?.paneID ?? paneID), ThyraRPC.PaneRenameResult.self)
    }

    public func zoomPane(_ paneID: String) async throws {
        try await mutate(.paneZoom, ThyraRPC.PaneZoomParams(pane_id: pane(paneID)?.paneID ?? paneID, mode: .toggle), ThyraRPC.PaneZoomResult.self)
    }

    public func focusPane(_ paneID: String) async throws {
        guard let context else { throw ThyraClient.Failure.disconnected }
        let target = pane(paneID)
        try await connection.focus(terminal: target?.id ?? paneID, pane: target?.paneID, in: context)
        if let refresh { _ = try? await refresh.value }
        guard self.context == context else { throw ThyraClient.Failure.disconnected }
        try await reload(in: context)
    }

    public func renameWorkspace(_ id: String, title: String) async throws {
        try await mutate(.workspaceRename, ThyraRPC.WorkspaceRenameParams(workspace_id: id, label: title), ThyraRPC.WorkspaceRenameResult.self)
    }

    /// Shown at once and kept over older reads until the server has answered.
    public func arrange(_ request: ThyraRPC.WorkspaceArrangeParams) async throws {
        guard !request.workspaces.isEmpty else { return }
        let id = UUID(), before = workspaces
        arranging.append((id, request))
        workspaces = request.applied(to: before)
        #if DEBUG
        if subscription == nil { arranging = []; return }
        #endif
        do {
            guard let context else { throw ThyraClient.Failure.disconnected }
            _ = try await connection.call(.workspaceArrange, request, as: ThyraRPC.WorkspaceArrangeResult.self, in: context)
            arranging.removeAll { $0.id == id }
            // This read was already under way and may predate the change.
            if let refresh { _ = try? await refresh.value }
            if self.context == context { try await reload(in: context) }
        } catch {
            if arranging.contains(where: { $0.id == id }) {
                arranging.removeAll { $0.id == id }
                let order = Dictionary(uniqueKeysWithValues: before.enumerated().map { ($1.id, ($0, $1.group, $1.parent)) })
                workspaces = workspaces.enumerated().map { index, row in
                    var row = row
                    if let old = order[row.id] { row.group = old.1; row.parent = old.2 }
                    return (order[row.id]?.0 ?? index, row)
                }.sorted { $0.0 < $1.0 }.map(\.1)
            }
            scheduleRefresh(immediate: true)
            throw error
        }
    }

    /// Move a pane into another workspace. Its program keeps running, and a
    /// workspace this leaves empty closes.
    public func movePane(_ paneID: String, to workspace: String) async throws {
        let target = pane(paneID)?.paneID ?? paneID
        moving.insert(target)
        defer { moving.remove(target) }
        #if DEBUG
        if subscription == nil { workspaces = Self.moving(target, to: workspace, in: workspaces); return }
        #endif
        try await mutate(.paneMove, ThyraRPC.PaneMoveParams(destination: .init(type: .workspace, workspace_id: workspace),
                                                           pane_id: target), ThyraRPC.PaneMoveResult.self)
    }

    #if DEBUG
    /// The server's rule, for windows without one.
    nonisolated static func moving(_ paneID: String, to workspace: String, in tree: [Workspace]) -> [Workspace] {
        guard let from = tree.first(where: { $0.tabs.contains { $0.panes.contains { $0.paneID == paneID } } }),
              var tab = from.tabs.first(where: { $0.panes.contains { $0.paneID == paneID } }),
              from.id != workspace, tree.contains(where: { $0.id == workspace }) else { return tree }
        if tab.panes.count > 1 {
            let panes = tab.panes.filter { $0.paneID == paneID }
            tab = Tab(id: "tab-" + paneID, title: "\((tree.first { $0.id == workspace }?.tabs.count ?? 0) + 1)", panes: panes)
        }
        return tree.compactMap { row in
            var row = row
            row.tabs = row.tabs.compactMap { old in
                var old = old
                old.panes.removeAll { $0.paneID == paneID }
                return old.panes.isEmpty ? nil : old
            }
            if row.id == workspace { row.tabs.append(tab) }
            return row.tabs.isEmpty ? nil : row
        }
    }
    #endif

    public func closeWorkspace(_ id: String, closeGroup: Bool = false) async throws {
        let panes = Set(workspaces.filter { $0.id == id }.flatMap(\.tabs).flatMap(\.panes).map(\.paneID))
        try await mutate(.workspaceClose, ThyraRPC.WorkspaceCloseParams(workspace_id: id, close_group: closeGroup),
                         ThyraRPC.WorkspaceCloseResult.self, removing: panes)
    }

    /// Insert text or uploaded paths into a live pane without attaching a full terminal stream.
    public func sendInput(_ text: String, to paneID: String) async throws {
        guard !text.isEmpty else { return }
        guard let context else { throw ThyraClient.Failure.disconnected }
        let caps = await connection.hello?.capabilities
        let params = try ThyraSession.validatedPasteInputParams(
            text,
            pane: paneID,
            supportsPasteControl: caps?.pane_send_input_paste_control == true
        )
        let reply = try await connection.begin(.paneSendInput, params, in: context)
        try await ThyraSession.awaitPaneSendInputReply(reply)
    }

    /// Upload an encoded image attachment for a live pane without attaching a full terminal stream.
    public func attachImage(_ data: Data, to paneID: String) async throws -> String {
        guard let context else { throw ThyraClient.Failure.disconnected }
        let params = ThyraRPC.PaneAttachImageParams(image_base64: data.base64EncodedString(), pane_id: paneID)
        let image = try await connection.call(.paneAttachImage, params, as: ThyraRPC.PaneAttachImageResult.self, in: context)
        guard self.context == context, image.path.hasPrefix("/"),
              image.path.rangeOfCharacter(from: .controlCharacters) == nil else { throw ThyraClient.Failure.unexpectedResponse }
        return image.path
    }
}

extension ThyraWorkspaceModel {
    /// A read-only projection. No terminal attachment, resize, or presence update.
    public func thumbnail(_ pane: Pane, lines: Int = 28) async throws -> String {
        guard let context else { throw ThyraClient.Failure.disconnected }
        let params = ThyraRPC.TerminalPreviewTextParams(lines: min(200, max(1, lines)), pane_id: pane.paneID)
        return try await connection.call(.terminalPreviewText, params, as: ThyraRPC.TerminalHistoryData.self, in: context).text
    }
}

private extension ThyraRPC.PaneWait {
    var label: String { "slurm:\(host)/\(job_ids.joined(separator: ","))" }
}
