import Foundation
import Testing
@testable import ThyraKit

@Test @MainActor func notificationWireAndNavigation() throws {
    let payload = #"{"profile_id":"server","badge":2,"notification":{"id":"abc","kind":"agent_needs_approval","title":"Claude","body":"Proceed?","target":{"connection_id":"local","connection_generation":1,"workspace_id":"w","tab_id":"t","pane_id":"p"}}}"#
    let push = try JSONDecoder().decode(ThyraRPC.ServerPush.self, from: Data(payload.utf8))
    guard case .notificationPush(let item) = push else { Issue.record("Unexpected push"); return }
    #expect(item.notification?.kind == .agentNeedsApproval)
    let target = try #require(item.notification?.target)
    var pane = ThyraWorkspaceModel.Pane(id: "terminal", title: "Tests")
    pane.paneID = "p"
    let tab = ThyraWorkspaceModel.Tab(id: "t", title: "Tab", panes: [pane])
    let workspace = ThyraWorkspaceModel.Workspace(id: "w", title: "Workspace", tabs: [tab])
    #expect(ThyraWorkspaceModel.findPane(target, in: [workspace]) == pane)
    #expect(ThyraWorkspaceModel.findPane(target, in: [.init(id: "other", title: "", tabs: [tab])]) == nil)
}
