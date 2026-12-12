import Foundation
import Testing
@testable import ThyraKit

struct WorkspaceTests {
    @Test func understandsLegacyEventFamilyNames() {
        for name in ["pane_agent_status_changed", "pane.agent_status_changed"] {
            #expect(ThyraRPC.HerdrEventMsg(connection_id: "one", event: name, data: [:]).name == "pane.agent_status_changed")
        }
    }

    @Test func preservesTabOrderAndJoinsAgentIdentityByPane() {
        let ws = ThyraRPC.Workspace(workspace_id: "w", number: 1, label: "Work", focused: true, pane_count: 2, tab_count: 2,
                                    agent_status: "idle")
        let tabs = ["2", "1"].map { ThyraRPC.Tab(tab_id: $0, workspace_id: "w", number: 1, label: $0, focused: true,
                                                 pane_count: 1, agent_status: "idle") }
        let panes = ["1", "2"].map { ThyraRPC.Pane(pane_id: "p" + $0, terminal_id: "t" + $0, workspace_id: "w", tab_id: $0,
                                                   focused: $0 == "2", agent_status: "idle", terminal_title_stripped: "Shell", revision: 1) }
        let agent = ThyraRPC.AgentInfo(pane_id: "p2", terminal_id: "t2", workspace_id: "w", tab_id: "2", focused: true,
                                       agent_status: "working", display_agent: "Codex", revision: 2)
        let tree = ThyraWorkspaceModel.tree([ws], tabs, panes, [agent])
        #expect(tree.first?.tabs.map(\.id) == ["2", "1"])
        let first = tree.first?.tabs.first?.panes.first
        #expect(first?.id == "t2" && first?.paneID == "p2")
        #expect(first?.agent == "Codex" && first?.state == "working")
        #expect(first?.focused == true && first?.title == "Shell")
        #expect(tree.first?.tabs.last?.panes.first?.state == "idle")
    }
}

extension WorkspaceTests {
    @Test func acceptsFractionalFileTimesAndLegacyListMetadata() throws {
        let raw = Data(#"""
        {"agents":[{"pane_id":"p","terminal_id":"t","workspace_id":"w","tab_id":"tab",
         "focused":true,"agent_status":"new-status","last_activity_at":1797037802773.0818,
         "revision":1,"extension":true}]}
        """#.utf8)
        let value = try JSONDecoder().decode(ThyraProtocol.Value.self, from: raw)
        let agents = try ListCompatibility.decode(ThyraRPC.AgentListResult.self, from: value)
        #expect(agents.agents.first?.last_activity_at == 1797037802773)
        #expect(agents.agents.first?.agent_status == "new-status")
        let panes = try ListCompatibility.decode(ThyraRPC.PaneListResult.self, from: .object([
            "panes": .array([.object(["pane_id": .number(3), "terminal_id": .string("t"),
                "workspace_id": .string("w"), "tab_id": .number(7), "revision": .string("2")])])
        ]))
        #expect(panes.panes.first?.pane_id == "3")
        #expect(panes.panes.first?.revision == 2)
        let workspace = try ListCompatibility.decode(ThyraRPC.WorkspaceListResult.self, from: .object([
            "workspaces": .array([.object(["workspace_id": .number(12), "access": .string("future")])])
        ]))
        #expect(workspace.workspaces.first?.label == "12")
        #expect(workspace.workspaces.first?.access?.rawValue == "future")
        #expect(throws: DecodingError.self) {
            try ListCompatibility.decode(ThyraRPC.TabListResult.self, from: .object(["tabs": .array([.object([:])])]))
        }
    }
}
