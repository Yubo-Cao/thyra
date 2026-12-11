import Foundation
import Observation
import SessionKit

/// Where Thyra providers look up servers and the optional auth cookie (Keychain in the app).
public protocol ThyraServerSource: Sendable {
    func server(id: UUID) async -> ThyraServerProfile?
    func authCookie(serverID: UUID) async -> String?
}

/// Builds `thyra` sessions; `descriptor.target` is the terminal/pane id. TODO(ThyraKit agent): implement.
public struct ThyraSessionProvider: SessionProvider {
    public let kind = SessionDescriptor.Kind.thyra
    public let source: any ThyraServerSource
    public init(source: any ThyraServerSource) { self.source = source }

    @MainActor public func makeSession(for descriptor: SessionDescriptor) throws -> any TerminalSession {
        throw ThyraClient.Failure.disconnected
    }
}

/// Live herdr state for one server, for the sidebar. TODO(ThyraKit agent): implement.
@MainActor @Observable
public final class ThyraWorkspaceModel {
    public struct Pane: Identifiable, Equatable, Sendable {
        public var id: String           // terminal id used as SessionDescriptor.target
        public var title: String
        public var agent: String?       // agent name when herdr knows it ("claude", "codex"...)
        public var state: String?       // idle / working / blocked / done ...
        public var focused: Bool
        public init(id: String, title: String, agent: String? = nil, state: String? = nil, focused: Bool = false) {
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

    public init(serverID: UUID, source: any ThyraServerSource) { self.serverID = serverID }

    public func connect() async {}
    public func disconnect() {}
    public func createWorkspace(title: String?) async throws {}
    public func createTab(workspaceID: String) async throws {}
    public func splitPane(_ paneID: String, vertical: Bool) async throws {}
    public func closePane(_ paneID: String) async throws {}
}
