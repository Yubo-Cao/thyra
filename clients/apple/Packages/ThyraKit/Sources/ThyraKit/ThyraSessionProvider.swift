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
    public init(source: any ThyraServerSource) { self.source = source }

    @MainActor public func makeSession(for descriptor: SessionDescriptor) throws -> any TerminalSession {
        guard descriptor.kind == .thyra, let id = descriptor.profileID else { throw ThyraClient.Failure.unknownConnection }
        return try ThyraSession(descriptor: descriptor, connection: connection(for: id))
    }

    @MainActor public func connection(for serverID: UUID) -> ThyraConnection {
        Connections.get(serverID, source: source)
    }
}

/// Live herdr state for one server, for the sidebar.
@MainActor @Observable
public final class ThyraWorkspaceModel {
    public struct Pane: Identifiable, Equatable, Sendable {
        public var id: String           // terminal id used as SessionDescriptor.target
        public var title: String
        public var paneID: String       // stable Herdr pane used for mutations
        public var agent: String?       // agent name when herdr knows it ("claude", "codex"...)
        public var state: String?       // idle / working / blocked / done ...
        public var focused: Bool
        public init(id: String, title: String, agent: String? = nil, state: String? = nil, focused: Bool = false) {
            self.paneID = id
            self.id = id; self.title = title; self.agent = agent; self.state = state; self.focused = focused
        }
    }
    public struct Tab: Identifiable, Equatable, Sendable {
        public var id: String
        public var title: String
        public var panes: [Pane]
        public init(id: String, title: String, panes: [Pane]) { self.id = id; self.title = title; self.panes = panes }
    }
    public struct Workspace: Identifiable, Equatable, Sendable {
        public var id: String
        public var title: String
        public var tabs: [Tab]
        public init(id: String, title: String, tabs: [Tab]) { self.id = id; self.title = title; self.tabs = tabs }
    }
    public enum ConnectionState: Equatable, Sendable { case idle, connecting, connected, failed(String) }

    public let serverID: UUID
    public private(set) var workspaces: [Workspace] = []
    public private(set) var state: ConnectionState = .idle

    @ObservationIgnored private let connection: ThyraConnection
    @ObservationIgnored private var subscription: UUID?
    @ObservationIgnored private var listener: Task<Void, Never>?
    @ObservationIgnored private var reconciliation: Task<Void, Never>?
    @ObservationIgnored private var context: ThyraConnection.Context?
    @ObservationIgnored private var refresh: Task<Void, any Error>?
    @ObservationIgnored private var scheduled: Task<Void, Never>?

    public init(serverID: UUID, source: any ThyraServerSource) {
        self.serverID = serverID
        self.connection = Connections.get(serverID, source: source)
    }

    deinit { listener?.cancel(); reconciliation?.cancel(); scheduled?.cancel(); refresh?.cancel() }

    public func connect() async {
        guard subscription == nil else { return }
        let id = UUID()
        subscription = id
        state = .connecting
        let updates = await connection.subscribe(id, frames: false)
        guard subscription == id else { await connection.unsubscribe(id); return }
        // The bridge forwards a subset of Herdr events. In particular a pane label can
        // change without a push. Match the Windows sidebar's reconciliation interval.
        reconciliation = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(15)) } catch { return }
                self?.scheduleRefresh(immediate: true)
            }
        }
        listener = Task { [weak self] in
            for await update in updates {
                guard let self, subscription == id else { return }
                switch update {
                case .ready(let scope, _):
                    if context != scope {
                        context = scope
                        scheduleRefresh(immediate: true)
                    }
                case .offline(let reason):
                    context = nil
                    cancelRefresh()
                    state = .failed(reason)
                case .push(let push):
                    guard let context, context.matches(push), case .herdrEventMsg(let event) = push else { continue }
                    let name = event.name
                    if applyAgentEvent(event), refresh == nil { continue }
                    if ["pane.", "workspace.", "tab.", "agent.", "worktree.", "layout."].contains(where: name.hasPrefix) {
                        scheduleRefresh(immediate: false)
                    }
                }
            }
        }
        do {
            try await connection.connect()
            let scope = try await connection.context()
            guard subscription == id else { return }
            context = scope
            try await reload(in: scope)
        } catch {
            if subscription == id { state = .failed(error.localizedDescription) }
        }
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
        state = .idle
        if let id { Task { await connection.unsubscribe(id) } }
    }

    public func resume() async { await connection.resume() }

    private func cancelRefresh() {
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
            catch { if context == scope { state = .failed(error.localizedDescription) } }
        }
    }

    private func applyAgentEvent(_ event: ThyraRPC.HerdrEventMsg) -> Bool {
        guard event.name == "pane.agent_status_changed",
              let change = try? convert(event.data, to: ThyraRPC.PaneAgentStatusChangedEvent.self),
              let ws = workspaces.firstIndex(where: { $0.id == change.workspace_id }) else { return false }
        for tab in workspaces[ws].tabs.indices {
            guard let index = workspaces[ws].tabs[tab].panes.firstIndex(where: { $0.paneID == change.pane_id }) else { continue }
            var pane = workspaces[ws].tabs[tab].panes[index]
            pane.state = change.agent_status
            pane.agent = change.display_agent ?? change.agent ?? pane.agent
            if let title = change.title { pane.title = title }
            workspaces[ws].tabs[tab].panes[index] = pane
            return true
        }
        return false
    }

    private func reload(in scope: ThyraConnection.Context) async throws {
        if let refresh { return try await refresh.value }
        let task = Task {
            defer { if context == scope { refresh = nil } }
            async let ws = connection.call(.workspaceList, ThyraRPC.WorkspaceListParams(), as: ThyraRPC.WorkspaceListResult.self, in: scope)
            async let ts = connection.call(.tabList, ThyraRPC.TabListParams(), as: ThyraRPC.TabListResult.self, in: scope)
            async let ps = connection.call(.paneList, ThyraRPC.PaneListParams(), as: ThyraRPC.PaneListResult.self, in: scope)
            async let agents = connection.call(.agentList, ThyraRPC.AgentListParams(), as: ThyraRPC.AgentListResult.self, in: scope)
            let tree = try await Self.tree(ws.workspaces, ts.tabs, ps.panes, agents.agents)
            try Task.checkCancellation()
            guard context == scope else { throw ThyraClient.Failure.disconnected }
            workspaces = tree
            state = .connected
        }
        refresh = task
        try await task.value
    }

    nonisolated static func tree(_ workspaces: [ThyraRPC.Workspace], _ tabs: [ThyraRPC.Tab],
                                 _ panes: [ThyraRPC.Pane], _ agents: [ThyraRPC.AgentInfo]) -> [Workspace] {
        let byPane = Dictionary(agents.map { ($0.pane_id, $0) }, uniquingKeysWith: { _, last in last })
        let byTab = Dictionary(grouping: panes, by: \.tab_id)
        let byWorkspace = Dictionary(grouping: tabs, by: \.workspace_id)
        return workspaces.map { ws in
            Workspace(id: ws.workspace_id, title: ws.label, tabs: (byWorkspace[ws.workspace_id] ?? []).map { tab in
                Tab(id: tab.tab_id, title: tab.label, panes: (byTab[tab.tab_id] ?? []).map { p in
                    let agent = byPane[p.pane_id]
                    var pane = Pane(id: p.terminal_id,
                                    title: p.label ?? p.terminal_title_stripped ?? p.title ?? p.pane_id,
                                    agent: agent?.display_agent ?? agent?.name ?? p.display_agent ?? agent?.agent ?? p.agent,
                                    state: agent?.agent_status ?? p.agent_status, focused: p.focused)
                    pane.paneID = p.pane_id
                    return pane
                })
            })
        }
    }

    private func mutate<P: Encodable & Sendable, R: Decodable & Sendable>(_ method: ThyraRPC.Method, _ params: P,
                                                                          _ type: R.Type) async throws {
        guard let context else { throw ThyraClient.Failure.disconnected }
        _ = try await connection.call(method, params, as: type, in: context)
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
        try await mutate(.paneClose, ThyraRPC.PaneCloseParams(pane_id: pane(paneID)?.paneID ?? paneID), ThyraRPC.PaneCloseResult.self)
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

    public func closeWorkspace(_ id: String, closeGroup: Bool = false) async throws {
        try await mutate(.workspaceClose, ThyraRPC.WorkspaceCloseParams(workspace_id: id, close_group: closeGroup), ThyraRPC.WorkspaceCloseResult.self)
    }
}
