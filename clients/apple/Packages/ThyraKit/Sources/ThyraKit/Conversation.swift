import Foundation
import Observation

@Observable @MainActor
public final class Conversation {
    public private(set) var info: ThyraRPC.ConversationInfo?
    public private(set) var items: [ThyraRPC.ConversationItem] = []
    public private(set) var approvals: [ThyraRPC.ConversationApproval] = []
    @ObservationIgnored private var sequence = -1
    private let pane: String
    private let connection: ThyraConnection
    @ObservationIgnored private var scope: ThyraConnection.Context?

    public init(tree: ThyraWorkspaceModel, pane: String) {
        self.pane = pane
        connection = tree.connection
    }

    func replace(_ snapshot: ThyraRPC.AgentSessionSubscribeResult) {
        info = snapshot.info
        items = snapshot.items
        approvals = snapshot.approvals
        sequence = snapshot.seq
    }

    /// False asks the caller for a new baseline. Events can overlap the subscribe reply.
    func apply(_ event: ThyraRPC.AgentSessionEventEvent) -> Bool {
        guard event.pane_id == pane, event.seq > sequence else { return true }
        guard event.seq == sequence + 1 else { return false }
        switch event.type {
        case "info": info = event.info
        case "item":
            guard let item = event.item else { return false }
            if let i = items.lastIndex(where: { $0.id == item.id }) { items[i] = item }
            else {
                items.append(item)
                if items.count > 2000 { items.removeFirst() }
            }
        case "delta":
            guard let i = items.lastIndex(where: { $0.id == event.id }), let text = event.text else { return false }
            let item = items[i]
            items[i] = .init(id: item.id, type: item.type, text: (item.text ?? "") + text)
        case "reset":
            items = event.items ?? []
            approvals = []
        case "approval":
            guard let approval = event.approval else { return false }
            approvals.removeAll { $0.id == approval.id }
            approvals.append(approval)
        case "approval_resolved": approvals.removeAll { $0.id == event.id }
        default: break
        }
        sequence = event.seq
        return true
    }

    public func follow() async throws {
        let id = UUID()
        let updates = await connection.subscribe(id, frames: false)
        let pane = self.pane
        defer {
            scope = nil
            Task { [connection] in await connection.endConversation(id, pane: pane) }
        }
        let current = try await connection.context()
        await connection.watchConversation(id, pane: pane)
        func refresh() async throws {
            let params = ThyraRPC.AgentSessionSubscribeParams(pane_id: pane)
            let snapshot = try await connection.call(.agentSessionSubscribe, params,
                as: ThyraRPC.AgentSessionSubscribeResult.self, in: current)
            try Task.checkCancellation()
            guard snapshot.info.pane_id == pane else { throw ThyraClient.Failure.unexpectedResponse }
            replace(snapshot)
            scope = current
        }
        // A newly launched host may still be registering its socket.
        for attempt in 0...8 {
            do { try await refresh(); break }
            catch where attempt < 8 && error.localizedDescription.contains("no agent session") {
                try await Task.sleep(for: .milliseconds(350))
            }
        }
        for await update in updates {
            if case .offline = update { throw ThyraClient.Failure.disconnected }
            if case .ready(let next, _) = update, next != current { throw ThyraClient.Failure.disconnected }
            guard case .push(.herdrEventMsg(let event)) = update, event.event == "agent_session.event",
                  event.connection_id == current.id, current.generation == nil || event.connection_generation == current.generation,
                  event.data["pane_id"] == .string(pane) else { continue }
            if !apply(try convert(event.data)) { try await refresh() }
        }
    }

    public enum Action: Sendable {
        case send(String), interrupt, approve(String, String)
    }

    public func perform(_ action: Action) async throws {
        guard let scope, try await connection.context() == scope else { throw ThyraClient.Failure.disconnected }
        let ok: Bool
        switch action {
        case .send(let text):
            ok = try await connection.call(.agentSessionSend, ThyraRPC.AgentSessionSendParams(text: text, pane_id: pane),
                                           as: ThyraRPC.AgentSessionSendResult.self, in: scope).ok
        case .interrupt:
            ok = try await connection.call(.agentSessionInterrupt, ThyraRPC.AgentSessionInterruptParams(pane_id: pane),
                                           as: ThyraRPC.AgentSessionInterruptResult.self, in: scope).ok
        case .approve(let id, let option):
            let params = ThyraRPC.AgentSessionApproveParams(approval_id: id, option_id: option, pane_id: pane)
            ok = try await connection.call(.agentSessionApprove, params, as: ThyraRPC.AgentSessionApproveResult.self, in: scope).ok
        }
        guard ok else { throw ThyraClient.Failure.unexpectedResponse }
    }
}

extension ThyraConnection {
    func watchConversation(_ id: UUID, pane: String) {
        conversations[id] = pane
    }

    func endConversation(_ id: UUID, pane: String) async {
        unsubscribe(id)
        conversations.removeValue(forKey: id)
        guard !conversations.values.contains(pane), let scope = try? context() else { return }
        _ = try? await call(.agentSessionUnsubscribe, ThyraRPC.AgentSessionUnsubscribeParams(pane_id: pane),
                            as: ThyraRPC.AgentSessionUnsubscribeResult.self, in: scope)
    }
}
