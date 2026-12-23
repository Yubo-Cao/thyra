import Foundation
import Testing
@testable import ThyraKit

private func outline(_ items: [(String, String)], collapsed: Set<String> = []) -> [String] {
    WorkspaceFolderRow.outline(items, collapsed: collapsed) { $0.1 }.map { row in
        switch row {
        case .folder(let folder, let count): "\(folder.depth) \(folder.name)(\(count))"
        case .item(let item, let depth): "\(depth) \(item.0)"
        }
    }
}

@Test func foldersNestAndStandWhereTheirFirstWorkspaceDoes() {
    let items = [("a", ""), ("b", "R/x"), ("c", ""), ("d", "R"), ("e", " P / q "), ("f", "R/x")]
    #expect(outline(items) == ["0 a", "0 R(3)", "1 x(2)", "2 b", "2 f", "1 d", "0 c", "0 P(1)", "1 q(1)", "2 e"])
    #expect(outline(items, collapsed: ["R", "P/q"]) == ["0 a", "0 R(3)", "0 c", "0 P(1)", "1 q(1)"])
}

@Test func folderPathsNormalize() {
    let folder = WorkspaceFolder(path: "/ Research  notes //Flows/ ")
    #expect(folder.path == "Research notes/Flows")
    #expect(folder.name == "Flows" && folder.parent == "Research notes" && folder.depth == 1)
    #expect(WorkspaceFolder(path: "R").parent.isEmpty)
    #expect(WorkspaceFolder(path: "R").contains("R/x") && !WorkspaceFolder(path: "R").contains("Rx"))
}

@Test @MainActor func groupChangesTheListButStatusDoesNot() throws {
    let source = TestServerSource(profile: .init(name: "Test", origin: try #require(URL(string: "http://127.0.0.1"))))
    let tree = ThyraWorkspaceModel(serverID: source.profile.id, source: source)
    var workspace = ThyraWorkspaceModel.Workspace(id: "a", title: "a", tabs: [
        .init(id: "a", title: "a", panes: [.init(id: "a", title: "a", state: "idle")])
    ])
    workspace.group = "R/x"
    tree.restoreSnapshot([workspace])
    #expect(tree.folders.map(\.path) == ["R", "R/x"])
    let event = ThyraRPC.HerdrEventMsg(connection_id: "local", event: "pane.agent_status_changed",
        data: try convert(ThyraRPC.PaneAgentStatusChangedEvent(pane_id: "a", workspace_id: "a", agent_status: "working")))
    withObservationTracking { _ = tree.workspaceRows[0].group } onChange: { Issue.record("Status redrew the folders") }
    #expect(tree.applyAgentEvent(event))
    #expect(tree.workspaceRows[0].value.tabs[0].panes[0].state == "working")
}
