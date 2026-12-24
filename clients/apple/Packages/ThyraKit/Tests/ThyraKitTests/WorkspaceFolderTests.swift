import Foundation
import Testing
@testable import ThyraKit

private func outline(_ items: [(String, String)], collapsed: Set<String> = []) -> [String] {
    WorkspaceFolderRow.outline(items, collapsed: collapsed, group: \.1, id: \.0, parent: { _ in nil }).map { row in
        switch row {
        case .folder(let folder, let count): "\(folder.depth) \(folder.name)(\(count))"
        case .item(let item, let depth, _): "\(depth) \(item.0)"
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

/// "a:R/x b c@b" -> workspaces in that order, c nested in b, and an outline like the web tests' "R(x(a)) b[c]".
private func workspaces(_ spec: String) -> [ThyraWorkspaceModel.Workspace] {
    spec.split(separator: " ").map { item in
        let nested = item.split(separator: "@").map(String.init)
        let parts = nested[0].split(separator: ":").map(String.init)
        var workspace = ThyraWorkspaceModel.Workspace(id: parts[0], title: parts[0], tabs: [])
        workspace.parent = nested.count > 1 ? nested[1] : nil
        workspace.group = parts.count > 1 ? parts[1] : nil
        return workspace
    }
}

private func drop(_ spec: String, _ item: WorkspaceTreeItem, _ position: WorkspaceDropPosition,
                  _ target: WorkspaceTreeItem?, nests: Bool = false) -> String {
    let tree = workspaces(spec)
    guard let plan = WorkspaceDropPlan(tree, dropping: item, position, target, nests: nests)
    else { return "unchanged" }
    if nests { return nestedOutline(plan.request.applied(to: tree)) }
    var result = "", depth = 0
    func close(to next: Int) {
        while depth > next { result += ")"; depth -= 1 }
        if !result.isEmpty, result.last != "(" { result += " " }
    }
    for row in WorkspaceFolderRow.outline(plan.request.applied(to: tree), group: { $0.group ?? "" },
                                              id: \.id, parent: \.parent) {
        switch row {
        case .folder(let folder, _):
            close(to: folder.depth)
            result += folder.name + "("
            depth = folder.depth + 1
        case .item(let item, let at, _):
            close(to: at)
            result += item.id
        }
    }
    return result + String(repeating: ")", count: depth)
}

@Test func droppingFollowsTheWebRules() {
    let list = "a b:R c:R d"
    func w(_ id: String) -> WorkspaceTreeItem { .workspace(id) }
    let R = WorkspaceTreeItem.folder("R")
    #expect(drop(list, w("d"), .before, w("b")) == "a R(d b c)")
    #expect(drop(list, w("a"), .after, w("b")) == "R(b a c) d")
    #expect(drop(list, w("a"), .into, R) == "R(b c a) d")
    #expect(drop(list, w("d"), .before, R) == "a d R(b c)")
    #expect(drop(list, w("b"), .before, nil) == "a R(c) d b")
    #expect(drop(list, R, .before, w("a")) == "R(b c) a d")
    #expect(drop(list, R, .before, nil) == "a d R(b c)")
    #expect(drop(list, w("a"), .before, w("b")) == "R(a b c) d")
    #expect(drop(list, w("b"), .before, w("c")) == "unchanged")
    #expect(drop(list, w("b"), .into, w("b")) == "unchanged")
    #expect(drop(list, R, .after, w("b")) == "unchanged")
    #expect(drop("a:R/x b", .folder("R"), .into, .folder("R/x")) == "unchanged")
    #expect(drop("a b:R c", w("b"), .before, R) == "a b c")
    #expect(drop("a:P b:R/x", .folder("R/x"), .into, .folder("P")) == "P(a x(b))")
    #expect(drop("a:P/q b:P c", w("c"), .into, .folder("P")) == "P(q(a) b c)")
    #expect(drop("a hc-terminals", w("hc-terminals"), .before, w("a")) == "unchanged")
    #expect(drop("a b hc-terminals", w("a"), .before, nil) == "b a hc-terminals")
}

@Test func droppingIntoAWorkspaceFilesBothInANewFolder() throws {
    #expect(drop("a b c", .workspace("c"), .into, .workspace("a")) == "a(a c) b")
    #expect(drop("a b c", .workspace("a"), .into, .workspace("b")) == "b(b a) c")
    #expect(drop("a b:R c:R", .workspace("a"), .into, .workspace("b")) == "R(b(b a) c)")
    #expect(drop("a b:R", .folder("R"), .into, .workspace("a")) == "a(a R(b))")
    #expect(drop("a:R b:R", .folder("R"), .into, .workspace("a")) == "unchanged")
    #expect(drop("a hc-terminals", .workspace("a"), .into, .workspace("hc-terminals")) == "unchanged")
    var taken = workspaces("1 2 3")
    taken[0].title = "x/y"
    taken[2].group = "x y"
    let plan = try #require(WorkspaceDropPlan(taken, dropping: .workspace("2"), .into, .workspace("1"), nests: false))
    #expect(plan.newFolder?.path == "x y 2")
}

/// Indentation as brackets: "R/" is a folder.
private func nestedOutline(_ tree: [ThyraWorkspaceModel.Workspace], collapsed: Set<String> = []) -> String {
    WorkspaceFolderRow.outline(tree, collapsed: collapsed, group: { $0.group ?? "" }, id: \.id, parent: \.parent).map { row in
        switch row {
        case .folder(let folder, let count): String(repeating: ">", count: folder.depth) + folder.name + "/\(count)"
        case .item(let item, let depth, let nested):
            String(repeating: ">", count: depth) + item.id + (nested > 0 ? "+\(nested)" : "")
        }
    }.joined(separator: " ")
}

@Test func workspacesNestInWorkspaces() {
    let tree = workspaces("a b@a c@b d:R e@d lost@gone x@y y@x")
    #expect(nestedOutline(tree) == "a+2 >b+1 >>c R/2 >d+1 >>e lost x y")
    #expect(nestedOutline(tree, collapsed: ["/a", "R"]) == "a+2 R/2 lost x y")
}

@Test func droppingOnAWorkspaceNestsThere() throws {
    func w(_ id: String) -> WorkspaceTreeItem { .workspace(id) }
    func move(_ spec: String, _ item: WorkspaceTreeItem, _ position: WorkspaceDropPosition, _ target: WorkspaceTreeItem?) -> String {
        drop(spec, item, position, target, nests: true)
    }
    #expect(move("a b c", w("c"), .into, w("a")) == "a+1 >c b")
    // Last among the ones already there, and with what it holds itself.
    #expect(move("a b@a c d@c", w("c"), .into, w("a")) == "a+3 >b >c+1 >>d")
    #expect(move("a:R b", w("b"), .into, w("a")) == "R/2 >a+1 >>b")
    // Beside a nested one it is nested too; anywhere else it comes out.
    #expect(move("a b@a c", w("c"), .before, w("b")) == "a+2 >c >b")
    #expect(move("a b@a c", w("b"), .after, w("a")) == "a b c")
    #expect(move("a b@a c", w("b"), .before, nil) == "a c b")
    #expect(move("a b@a c:R", w("b"), .into, .folder("R")) == "a R/2 >c >b")
    // A parent takes its nested ones along.
    #expect(move("a b@a c:R", w("a"), .into, .folder("R")) == "R/3 >c >a+1 >>b")
    #expect(move("a:R b:R@a c", .folder("R"), .after, w("c")) == "c R/2 >a+1 >>b")
    for (spec, item, position, target) in [
        ("a b@a c@b", w("a"), WorkspaceDropPosition.into, w("c")), ("a b@a", w("a"), .before, w("b")),
        ("a b@a", w("b"), .into, w("a")), ("a b:R", .folder("R"), .into, w("a")),
        ("a b@a c:R", .folder("R"), .before, w("b")), ("a hc-terminals", w("a"), .into, w("hc-terminals")),
    ] { #expect(move(spec, item, position, target) == "unchanged", "\(spec)") }
    // Taking it out where it already stands still has something to ask.
    let out = try #require(WorkspaceDropPlan(workspaces("a b@a"), dropping: w("b"), .after, w("a"), nests: true))
    #expect(out.request.workspaces.first?.parent == "" && out.request.before_workspace_id == nil)
}

@Test @MainActor func arrangingShowsAtOnceAndRollsBack() async throws {
    let server = try LoopbackWebSocket { _ in true }
    defer { server.stop() }
    let port = try await server.start()
    let source = TestServerSource(profile: .init(name: "Test", origin: try #require(URL(string: "http://127.0.0.1:\(port)"))))
    let model = ThyraWorkspaceModel(serverID: source.profile.id, source: source)
    async let connected: Void = model.connect()
    let peer = try await server.accept()
    defer { peer.close() }
    try await peer.send(ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2, default_connection_id: "local",
        principal: .init(kind: .local, role: .admin, user: nil), capabilities: .init(pane_move_workspace: true)))
    /// Answer whole reads until the request, or until the model has settled.
    func serve(_ groups: [(String, String?)], until method: ThyraRPC.Method? = nil, reads: Int = 100) async throws -> ThyraRPC.RpcRequest? {
        var answered = 0
        while answered < reads * 4 {
            let rpc = try await peer.receive(ThyraRPC.RpcRequest.self)
            if rpc.method == method?.rawValue { return rpc }
            switch ThyraRPC.Method(rawValue: rpc.method) {
            case .workspaceList:
                try await peer.reply(rpc, result: ThyraRPC.WorkspaceListResult(workspaces: groups.enumerated().map {
                    .init(workspace_id: $1.0, number: $0 + 1, label: $1.0, focused: false, pane_count: 0, tab_count: 0,
                          group: $1.1, active_tab_id: "", agent_status: "idle")
                }))
            case .tabList: try await peer.reply(rpc, result: ThyraRPC.TabListResult(tabs: []))
            case .paneList: try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: []))
            case .agentList:
                try await peer.reply(rpc, result: ThyraRPC.AgentListResult(agents: []))
            default: throw ThyraClient.Failure.unexpectedResponse
            }
            answered += 1
        }
        return nil
    }
    func shown() -> [String] { model.workspaces.map { $0.id + ":" + ($0.group ?? "") } }
    let old: [(String, String?)] = [("a", nil), ("b", nil)]
    _ = try await serve(old, reads: 1)
    await connected
    #expect(model.canArrange && model.canMovePanes && shown() == ["a:", "b:"])

    let plan = try #require(model.plan(dropping: .workspace("b"), .before, .workspace("a")))
    let refused = Task { try await model.arrange(plan.request) }
    let first = try #require(try await serve(old, until: .workspaceArrange))
    #expect(shown() == ["b:", "a:"])
    // A read from before the change does not move the row back.
    let revision = model.refreshRevision
    async let settled = model.awaitRefresh(after: revision)
    _ = try await serve(old, reads: 1)
    #expect(await settled)
    #expect(shown() == ["b:", "a:"])
    try await peer.send(ThyraRPC.RpcFailure(connection_id: "local", id: first.id, error: .init(message: "no")))
    await #expect(throws: (any Error).self) { try await refused.value }
    #expect(shown() == ["a:", "b:"])
    _ = try await serve(old, reads: 1)

    async let filed: Void = model.file("b", in: "R")
    let second = try #require(try await serve(old, until: .workspaceArrange))
    try await peer.reply(second, result: ThyraRPC.WorkspaceArrangeResult(type: "ok"))
    _ = try await serve([("a", nil), ("b", "R")], reads: 1)
    try await filed
    #expect(shown() == ["a:", "b:R"])
}
