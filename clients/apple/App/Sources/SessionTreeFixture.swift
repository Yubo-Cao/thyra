#if DEBUG
import SessionKit
import SwiftUI
import ThyraKit

extension AppEnvironment {
    /// Workspaces shaped like a real herdr-core server: split and multi-tab
    /// workspaces, agents in every status, and terminals that only have an ID.
    func installSessionTree(on server: ThyraServerProfile, arguments: [String]) {
        func pane(_ id: String, _ title: String, agent: String? = nil, state: String = "idle",
                  cwd: String? = nil, focused: Bool = false, minutes: Double = 3, waitsFor: [String]? = nil) -> ThyraWorkspaceModel.Pane {
            var pane = ThyraWorkspaceModel.Pane(id: id, title: title, agent: agent, state: state, focused: focused)
            pane.agentID = agent
            pane.cwd = cwd
            pane.waitsFor = waitsFor
            pane.lastActivity = Date.now.addingTimeInterval(-minutes * 60)
            return pane
        }
        let thyra = "/home/dev/data/project/herdr/thyra"
        func workspace(_ id: String, _ title: String, _ tabs: [ThyraWorkspaceModel.Tab]) -> ThyraWorkspaceModel.Workspace {
            var workspace = ThyraWorkspaceModel.Workspace(id: id, title: title, tabs: tabs)
            workspace.canEdit = true
            return workspace
        }
        var tree = [
            workspace("w0", "thyra", [
                .init(id: "t0", title: "main", panes: [
                    pane("p0", "THYRA \u{79fb}\u{52a8}\u{7aef}\u{534f}\u{8bae}\u{517c}\u{5bb9}", agent: "claude",
                         state: "working", cwd: thyra, focused: true, minutes: 1),
                    pane("p1", "dev@kitu: ~/data/project/herdr/thyra", cwd: thyra),
                ]),
                .init(id: "t1", title: "web", panes: [
                    pane("p2", "Rebuild the web sidebar", agent: "codex", state: "background", cwd: thyra + "/web",
                         waitsFor: ["slurm:caltech/10533035,10533036"]),
                ]),
                .init(id: "t2", title: "3", panes: [
                    pane("p3", "p_7f3a9c21", cwd: thyra + "/server", minutes: 40),
                ]),
            ]),
            workspace("w1", "site", [
                .init(id: "t3", title: "main", panes: [
                    pane("p4", "Fix the blog layout", agent: "claude", state: "waiting", cwd: "/home/dev/site"),
                    pane("p5", "p_c0ffee12"),
                    pane("p6", "Codex", agent: "codex", state: "done", cwd: "/home/dev/site/theme"),
                ]),
                .init(id: "t4", title: "deploy", panes: [
                    pane("p7", "bun run dev", cwd: "/home/dev/site", minutes: 15),
                ]),
            ]),
            workspace("w2", "config", [
                .init(id: "t5", title: "1", panes: [
                    pane("p8", "Claude Code", agent: "claude", state: "done", cwd: "/home/dev/data/project/config",
                         minutes: 120),
                ]),
            ]),
            workspace("w3", "notes", [
                .init(id: "t6", title: "notes", panes: [
                    pane("p9", "Summarize the week", agent: "gemini", state: "error", minutes: 8),
                    pane("p10", "", agent: "pi", state: "quantum-flux", cwd: "/home/dev/notes"),
                ]),
            ]),
        ]
        if arguments.contains("--folders") {
            for (index, group) in ["Personal/Side projects", "Personal/Side projects", "Personal"].enumerated() {
                tree[index].group = group
            }
        }
        self.workspace(server).restoreSnapshot(tree)
        for id in ["p2", "p0"] {
            guard let pane = tree.flatMap(\.tabs).flatMap(\.panes).first(where: { $0.paneID == id }) else { continue }
            showPane(pane, on: server)
            (current?.session.backend as? FakeSession)?.history = [
                "$ cd ~/data/project/herdr/thyra", "$ git status --short", " M clients/apple/App/Sources/WorkspaceTree.swift",
            ]
        }
        if arguments.contains("--home") { showTerminal = false }
    }
}
#endif
