#if DEBUG
import SessionKit
import SwiftUI
import ThyraKit

extension AppEnvironment {
    func installStage(on server: ThyraServerProfile, style: String) {
        usesStageFixture = true
        var panes = ["Build", "Review", "Logs"].enumerated().map { i, label in
            var pane = ThyraWorkspaceModel.Pane(id: "p\(i)", title: label,
                agent: ["shell", "codex", "shell"][i], state: "idle", focused: i == 0)
            pane.label = label
            return pane
        }
        if style != "three" { panes.removeLast() }
        let tab = ThyraWorkspaceModel.Tab(id: "split", title: "Atlas", panes: panes)
        let second = ThyraWorkspaceModel.Tab(id: "next", title: "Server", panes: [.init(id: "server", title: "Server")])
        workspace(server).restoreSnapshot([.init(id: "atlas", title: "Atlas", tabs: [tab, second])])
        showPane(panes[0], on: server)
        guard let stage = current?.stage else { return }
        let history = [
            ["$ cd ~/Projects/atlas", "$ git diff --stat", " Sources/Map.swift  | 16 ++++++---",
             " Tests/Routes.swift | 12 ++++++++", " 2 files changed, 22 insertions", "", "$ swift build", "Build complete! (1.83s)"],
            ["$ swift test", "Building for debugging...", "Test Suite 'Routes' started", "  Passed testRouteDistance",
             "  Passed testEmptyTrail", "  Passed testGPXImport", "", "Executed 24 tests, 0 failures"],
            ["$ bun run dev", "Listening on localhost", "GET /                  200", "GET /assets/main.js    200"]
        ]
        for (i, pane) in panes.enumerated() {
            (stage.members[pane.paneID]?.session.backend as? FakeSession)?.history = FakeSession.seededHistory + history[i]
        }
        let area = ThyraRPC.Rect(x: 0, y: 0, width: 100, height: 100)
        let right = style == "right"
        let first = ThyraRPC.Rect(x: 0, y: 0, width: right ? 50 : 100, height: right ? 100 : 50)
        let other = ThyraRPC.Rect(x: right ? 50 : 0, y: right ? 0 : 50, width: first.width, height: first.height)
        var splits: [ThyraRPC.LayoutSplit] = [.init(id: "root", direction: right ? .right : .down, ratio: 0.5, rect: area)]
        var rects = [first, other]
        if panes.count == 3 {
            splits.append(.init(id: "bottom", direction: .down, ratio: 0.5, rect: other))
            rects[1] = .init(x: 0, y: 50, width: 100, height: 25)
            rects.append(.init(x: 0, y: 75, width: 100, height: 25))
        }
        let tiles = zip(panes, rects).map { ThyraRPC.LayoutPane(pane_id: $0.paneID, focused: $0.focused, rect: $1) }
        stage.update(.init(workspace_id: "atlas", tab_id: tab.id, zoomed: style == "zoomed",
                           area: area, focused_pane_id: "p0", panes: tiles, splits: splits))
    }
}

extension TabStage {
    // Mirror the two independent notifications from the bridge. There is
    // no workspace socket to supply the surviving split in a fake session.
    func exitFixturePane() {
        let ids = members.keys.filter { $0 != active }.sorted()
        current?.closed(.paneClosed(pane: active, workspace: "atlas"))
        guard ids.count == 2, let layout, let root = layout.splits.first else { return }
        let panes = ids.enumerated().map { index, id in
            ThyraRPC.LayoutPane(pane_id: id, focused: id == active,
                rect: .init(x: 0, y: Double(index) * 50, width: 100, height: 50))
        }
        update(.init(workspace_id: layout.workspace_id, tab_id: key.tab, zoomed: false, area: layout.area,
                     focused_pane_id: active, panes: panes, splits: [root]))
    }
}
#endif
