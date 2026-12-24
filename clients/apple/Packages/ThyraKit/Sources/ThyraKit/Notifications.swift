import Foundation

extension ThyraWorkspaceModel {
    public func notificationKey() async throws -> String? {
        try await connection.call(.bridgeNotificationsKey, ThyraRPC.BridgeNotificationsKeyParams(),
                                  as: ThyraRPC.BridgeNotificationsKeyResult.self).applicationServerKey
    }

    public func registerNotifications(_ registration: ThyraRPC.BridgeNotificationsRegisterParams) async throws
        -> ThyraRPC.BridgeNotificationsRegisterResult {
        try await connection.call(.bridgeNotificationsRegister, registration, as: ThyraRPC.BridgeNotificationsRegisterResult.self)
    }

    public func messages(archived: Bool = false, limit: Int = 50, after cursor: String? = nil) async throws
        -> ThyraRPC.MessageBoardList {
        try await connection.call(.messageBoardList,
            ThyraRPC.MessageBoardListParams(archived: archived, limit: limit, cursor: cursor), as: ThyraRPC.MessageBoardList.self)
    }

    public func updateMessage(_ id: String, pinned: Bool? = nil, read: Bool? = nil, archived: Bool? = nil) async throws {
        _ = try await connection.call(.messageBoardUpdate,
            ThyraRPC.MessageBoardUpdateParams(id: id, pinned: pinned, read: read, archived: archived),
            as: ThyraRPC.BoardMessage.self)
    }

    public func openMessage(_ id: String) async throws -> ThyraRPC.BoardMessage {
        try await connection.call(.bridgeMessageOpen, ThyraRPC.BridgeMessageOpenParams(message_id: id),
                                  as: ThyraRPC.BoardMessage.self)
    }

    public func answerMessage(_ id: String, reply: String) async throws {
        let params = ThyraRPC.BridgeMessageReplyParams(message_id: id, reply: reply)
        guard try await connection.call(.bridgeMessageReply, params, as: ThyraRPC.BridgeMessageReplyResult.self).ok
        else { throw ThyraClient.Failure.unexpectedResponse }
    }

    public func answerPrompt(_ event: ThyraRPC.NotificationEvent, action: ThyraRPC.PaneNotificationActionParamsAction,
                             text: String?) async throws {
        guard let target = event.target else { throw ThyraClient.Failure.invalidTerminal }
        let scope = try await connection.resolveContext(target.connection_id)
        guard scope.generation == target.connection_generation else { throw ThyraClient.Failure.unknownConnection }
        let params = ThyraRPC.PaneNotificationActionParams(pane_id: target.pane_id, notification_id: event.id,
                                                            action: action, text: text)
        guard try await connection.call(.paneNotificationAction, params, as: ThyraRPC.PaneNotificationActionResult.self,
                                        in: scope).ok else { throw ThyraClient.Failure.unexpectedResponse }
    }

    public func notificationPane(_ target: ThyraRPC.NotificationTarget) async throws -> Pane {
        let scope = try await connection.context()
        guard scope.id == target.connection_id, scope.generation == target.connection_generation else {
            throw ThyraClient.Failure.unknownConnection
        }
        guard let pane = Self.findPane(target, in: workspaces) else { throw ThyraClient.Failure.invalidTerminal }
        return pane
    }

    static func findPane(_ target: ThyraRPC.NotificationTarget, in tree: [Workspace]) -> Pane? {
        tree.first { $0.id == target.workspace_id }?.tabs
            .filter { target.tab_id == nil || $0.id == target.tab_id }
            .flatMap(\.panes).first { $0.paneID == target.pane_id }
    }
}
