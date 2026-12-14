import CoreGraphics
import Foundation
import Testing
@testable import ThyraKit

extension LoopbackWebSocket.Peer {
    func request(_ method: ThyraRPC.Method) async throws -> ThyraRPC.RpcRequest {
        let rpc = try await receive(ThyraRPC.RpcRequest.self)
        try #require(rpc.method == method.rawValue)
        return rpc
    }

    func event(_ name: String, _ data: [String: ThyraProtocol.Value]) async throws {
        try await send(ThyraRPC.HerdrEventMsg(connection_id: "local", event: name, data: data))
    }

    func topology(_ panes: [ThyraRPC.Pane]) async throws {
        let workspace = try #require(panes.first?.workspace_id)
        let tab = try #require(panes.first?.tab_id)
        for _ in 0..<4 {
            let rpc = try await receive(ThyraRPC.RpcRequest.self)
            switch ThyraRPC.Method(rawValue: rpc.method) {
            case .paneList: try await reply(rpc, result: ThyraRPC.PaneListResult(panes: panes))
            case .workspaceList:
                try await reply(rpc, result: ThyraRPC.WorkspaceListResult(workspaces: [
                    .init(workspace_id: workspace, number: 1, label: "Work", focused: true, pane_count: panes.count,
                          tab_count: 1, active_tab_id: tab, agent_status: "idle")
                ]))
            case .tabList:
                try await reply(rpc, result: ThyraRPC.TabListResult(tabs: [
                    .init(tab_id: tab, workspace_id: workspace, number: 1, label: "Tab", focused: true,
                          pane_count: panes.count, agent_status: "idle")
                ]))
            case .agentList: try await reply(rpc, result: ThyraRPC.AgentListResult(agents: []))
            default: throw ThyraClient.Failure.unexpectedResponse
            }
        }
    }
}

func stagePane(_ id: String = "a", terminal: String = "t", workspace: String = "w", tab: String = "tab") -> ThyraRPC.Pane {
    .init(pane_id: id, terminal_id: terminal, workspace_id: workspace, tab_id: tab,
          focused: id == "a", agent_status: "idle", revision: 1)
}

struct TopologyTests {
    typealias Model = ThyraWorkspaceModel

    @Test func plansSiblingTabDirectionAndWorkspaceDestinations() {
        func pane(_ id: String) -> Model.Pane {
            var value = Model.Pane(id: "term-" + id, title: id)
            value.paneID = id
            return value
        }
        let pair = Model.Tab(id: "tab", title: "", panes: [pane("a"), pane("b")])
        let other = Model.Tab(id: "other", title: "", panes: [pane("c"), pane("d")], focusedPaneID: "d")
        let single = Model.Tab(id: "tab", title: "", panes: [pane("b")])
        func tree(_ tabs: [Model.Tab], _ active: String? = nil) -> [Model.Workspace] {
            [.init(id: "w", title: "", tabs: tabs, activeTabID: active)]
        }
        let survivor = ThyraRPC.PaneLayout(workspace_id: "w", tab_id: "tab", zoomed: false,
            area: splitLayout().area, focused_pane_id: "b", panes: [
                .init(pane_id: "b", focused: true, rect: splitLayout().area)
            ], splits: [])
        let layouts = ["tab": PaneLayoutHistory(current: survivor, previous: splitLayout(ratio: 0.3))]
        #expect(Model.successor(of: "a", before: tree([pair]), after: tree([single]), layouts: layouts) ==
                .sibling(pane("b"), from: CGRect(x: 0.3, y: 0, width: 0.7, height: 1),
                         to: CGRect(x: 0, y: 0, width: 1, height: 1)))
        let three = Model.Tab(id: "tab", title: "", panes: [pane("a"), pane("b"), pane("c")])
        #expect(Model.successor(of: "c", before: tree([three]), after: tree([pair]),
            layouts: ["tab": .init(current: splitLayout(focused: "b"))]) ==
            .sibling(pane("b"), from: nil, to: CGRect(x: 0.5, y: 0, width: 0.5, height: 1)))
        for forward in [true, false] {
            let before = tree(forward ? [single, other] : [other, single])
            #expect(Model.successor(of: "b", before: before, after: tree([other], "other"), layouts: [:]) ==
                    .tab(pane("d"), forward: forward))
        }
        #expect(Model.successor(of: "b", before: tree([single, other]), after: tree([single, other]),
                                layouts: [:], recentPaneID: "c") == .tab(pane("c"), forward: true))
        #expect(Model.successor(of: "b", before: tree([single]), after: [.init(id: "pending", title: "", tabs: [])],
                                layouts: [:]) == .workspaceGone(anyRemaining: true))
        for remaining in [true, false] {
            let after: [Model.Workspace] = remaining ? [.init(id: "new", title: "", tabs: [other])] : []
            #expect(Model.successor(of: "b", before: tree([single]), after: after, layouts: [:]) ==
                    .workspaceGone(anyRemaining: remaining))
        }
    }

    @Test @MainActor func readsAndUpdatesLayoutsWithoutDisplayAndScopesEvidence() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let source = TestServerSource(profile: .init(name: "Test", origin: URL(string: "http://127.0.0.1:\(port)")!))
        let model = Model(serverID: source.profile.id, source: source)
        defer { model.disconnect() }
        model.restoreSnapshot([.init(id: "w", title: "", tabs: [
            .init(id: "tab", title: "", panes: [.init(id: "cached", title: "")])
        ])])
        let hello = ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2, default_connection_id: "local", capabilities: .init())
        let panes = [stagePane(), stagePane("b", terminal: "u")]
        async let connected: Void = model.connect()
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.send(hello)
        try await peer.topology(panes)
        await connected
        #expect(model.removalEvidence.isEmpty)
        #expect(model.workspaces.first?.activeTabID == "tab")
        async let layout = model.fetchLayout("a")
        let read = try await peer.request(.paneLayout)
        #expect(read.params?["pane_id"] == .string("a"))
        try await peer.reply(read, result: ThyraRPC.PaneLayoutResult(layout: splitLayout()))
        _ = try await layout
        let revision = model.refreshRevision
        let changed = splitLayout(ratio: 0.3, zoomed: true, focused: "b")
        try await peer.event("layout_updated", convert(ThyraRPC.LayoutUpdatedEvent(layout: changed)))
        try await peer.topology(panes)
        #expect(await model.awaitRefresh(after: revision))
        #expect(model.layouts["tab"]?.previous?.splits.first?.ratio == 0.5)
        #expect(model.layout(forTab: "tab")?.splits.first?.ratio == 0.3)
        #expect(model.workspaces.first?.tabs.first?.focusedPaneID == "b")
        #expect(model.workspaces.first?.tabs.first?.zoomed == true)

        let next = model.refreshRevision
        let moved = stagePane("x", workspace: "new", tab: "new-tab")
        try await peer.event("pane.moved", convert(ThyraRPC.PaneMovedEvent(previous_pane_id: "a",
            previous_workspace_id: "w", previous_tab_id: "tab", pane: moved)))
        try await peer.topology([moved])
        #expect(await model.awaitRefresh(after: next))
        #expect(model.layouts.isEmpty && model.removalEvidence.isEmpty)
        #expect(model.workspaces.first?.tabs.first?.panes.first?.paneID == "x")
        let movedRevision = model.refreshRevision
        try await peer.event("workspace.closed", ["workspace_id": .string("new")])
        try await peer.event("pane_exited", ["pane_id": .string("other")])
        try await peer.topology(panes)
        #expect(await model.awaitRefresh(after: movedRevision))
        #expect(model.removalEvidence == ["x", "other"])

        let last = model.refreshRevision
        await model.resume()
        let restarted = try await server.accept()
        defer { restarted.close() }
        try await restarted.send(hello)
        try await restarted.topology([moved])
        #expect(await model.awaitRefresh(after: last))
        #expect(model.removalEvidence.isEmpty && model.layouts.isEmpty)
    }

    @Test func freshListOvertakesOldReadAndRemovalEvictsIndex() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")))
        let updates = await connection.subscribe(UUID(), frames: false)
        async let connected = connection.connect()
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.send(ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2,
                                                 default_connection_id: "local", capabilities: .init()))
        _ = try await connected
        let scope = try await connection.context()
        async let slow = connection.panes(in: scope)
        let old = try await peer.request(.paneList)
        async let fresh = connection.panes(in: scope, fresh: true)
        let new = try await peer.request(.paneList)
        try await peer.reply(new, result: ThyraRPC.PaneListResult(panes: [stagePane()]))
        _ = try await fresh
        try await peer.reply(old, result: ThyraRPC.PaneListResult(panes: [stagePane("stale")]))
        _ = try await slow
        let cached = try await connection.resolve(terminal: "t", pane: nil, in: scope)
        #expect(cached?.pane_id == "a")
        try await peer.event("pane.closed", ["pane_id": .string("a")])
        for await update in updates { if case .push = update { break } }
        async let resolved = connection.resolve(terminal: "t", pane: nil, in: scope)
        let request = try await peer.request(.paneList)
        try await peer.reply(request, result: ThyraRPC.PaneListResult(panes: []))
        let gone = try await resolved
        #expect(gone == nil)
        await connection.close()
    }
}
