import Foundation
import Observation
import Testing
@testable import ThyraKit

struct WorkspaceTests {
    @Test func understandsLegacyEventFamilyNames() {
        for name in ["pane_agent_status_changed", "pane.agent_status_changed"] {
            #expect(ThyraRPC.HerdrEventMsg(connection_id: "one", event: name, data: [:]).name == "pane.agent_status_changed")
        }
    }

    @Test func preservesWorkspaceEditPermission() {
        func editable(_ access: ThyraRPC.WorkspaceAccess?, _ capabilities: [ThyraRPC.WorkspaceCapability]?) -> Bool? {
            let ws = ThyraRPC.Workspace(workspace_id: "w", number: 1, label: "Work", focused: true,
                pane_count: 0, tab_count: 0, agent_status: "idle", access: access, capabilities: capabilities)
            return ThyraWorkspaceModel.tree([ws], [], [], []).first?.canEdit
        }
        #expect(editable(.viewer, []) == false)
        #expect(editable(.viewer, nil) == false)
        #expect(editable(.editor, [.edit]) == true)
        #expect(editable(nil, nil) == nil)
    }

    @Test func preservesTabOrderAndJoinsAgentIdentityByPane() {
        let ws = ThyraRPC.Workspace(workspace_id: "w", number: 1, label: "Work", focused: true, pane_count: 2, tab_count: 2,
                                    agent_status: "idle")
        let tabs = ["2", "1"].map { ThyraRPC.Tab(tab_id: $0, workspace_id: "w", number: 1, label: $0, focused: true,
                                                 pane_count: 1, agent_status: "idle") }
        let panes = ["1", "2"].map { ThyraRPC.Pane(pane_id: "p" + $0, terminal_id: "t" + $0, workspace_id: "w", tab_id: $0,
                                                   focused: $0 == "2", agent_status: "idle", terminal_title_stripped: "Shell", revision: 1) }
        let agent = ThyraRPC.AgentInfo(pane_id: "p2", terminal_id: "t2", workspace_id: "w", tab_id: "2", focused: true,
                                       agent_status: "working", display_agent: "Codex", last_activity_at: 1234000, revision: 2)
        let tree = ThyraWorkspaceModel.tree([ws], tabs, panes, [agent])
        #expect(tree.first?.tabs.map(\.id) == ["2", "1"])
        let first = tree.first?.tabs.first?.panes.first
        #expect(first?.id == "t2" && first?.paneID == "p2")
        #expect(first?.agent == "Codex" && first?.state == "working")
        #expect(first?.lastActivity == Date(timeIntervalSince1970: 1234))
        #expect(first?.focused == true && first?.title == "Shell")
        #expect(tree.first?.tabs.last?.panes.first?.state == "idle")
        #expect(tree.first?.tabs.last?.focusedPaneID == "p1")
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

extension WorkspaceTests {
    @Test @MainActor func retriesListWithoutReopeningSocketAndAttachesBeforeAgents() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let source = TestServerSource(profile: .init(name: "Test", origin: URL(string: "http://127.0.0.1:\(port)")!))
        let id = source.profile.id
        let model = ThyraWorkspaceModel(serverID: id, source: source)
        model.restoreSnapshot([.init(id: "cached", title: "Old", tabs: [])])
        defer { model.disconnect() }
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                let peer = try await server.accept()
                defer { peer.close() }
                try await peer.send(ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2,
                    default_connection_id: "local", capabilities: .init()))
                for attempt in 0...1 {
                    var requests: [ThyraRPC.RpcRequest] = []
                    for _ in 0..<4 { requests.append(try await peer.receive(ThyraRPC.RpcRequest.self)) }
                    for rpc in requests {
                        switch ThyraRPC.Method(rawValue: rpc.method) {
                        case .workspaceList:
                            if attempt == 0 {
                                try await peer.send(ThyraRPC.RpcFailure(connection_id: "local", id: rpc.id,
                                    error: .init(message: "private backend detail")))
                            } else {
                                try await peer.reply(rpc, result: ThyraRPC.WorkspaceListResult(workspaces: []))
                            }
                        case .tabList: try await peer.reply(rpc, result: ThyraRPC.TabListResult(tabs: []))
                        case .paneList:
                            try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: [
                                .init(pane_id: "p", terminal_id: "t", workspace_id: "w", tab_id: "tab",
                                      focused: true, agent_status: "working", revision: 1)
                            ]))
                        case .agentList: break // A slow agent file lookup cannot delay navigation.
                        default: throw ThyraClient.Failure.unexpectedResponse
                        }
                    }
                }
                let attach = try await peer.receive(ThyraRPC.RpcRequest.self)
                #expect(attach.method == "terminal.attach")
                #expect(attach.params?["pane_id"] == .string("p"))
                #expect(attach.params?["preserve_size"] == .bool(true))
                #expect(attach.params?["encoding"] == nil)
                try await peer.reply(attach, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil))
                let detach = try await peer.receive(ThyraRPC.RpcRequest.self)
                #expect(detach.method == "terminal.detach")
                try await peer.reply(detach, result: ThyraRPC.TerminalDetachResult(ok: true))
            }
            group.addTask { try await Self.exercise(model, source: source) }
            group.addTask {
                try await Task.sleep(for: .seconds(5))
                throw LoopbackWebSocket.Failure.timedOut
            }
            defer { group.cancelAll() }
            try await group.next()
            try await group.next()
        }
    }

    @MainActor private static func exercise(_ model: ThyraWorkspaceModel, source: TestServerSource) async throws {
        let id = source.profile.id
        await model.connect()
        #expect(model.workspaces.first?.id == "cached")
        let error = try #require(model.lastError)
        #expect(!error.contains("private backend detail"))
        await model.connect()
        #expect(model.state == .connected)
        #expect(model.lastError == nil && model.workspaces.isEmpty)
        let session = try #require(try ThyraSessionProvider(source: source).makeSession(for:
            .init(kind: .thyra, profileID: id, target: "t", title: "Viewer")) as? ThyraSession)
        await session.setActive(false)
        try await session.start(size: .default)
        await session.close()
    }
}

extension WorkspaceTests {
    @Test func preservesAgentIdentityAndLabelsAlongsideDisplayText() throws {
        let ws = ThyraRPC.Workspace(workspace_id: "w", number: 1, label: "Work", focused: true, pane_count: 1,
                                    tab_count: 1, agent_status: "working")
        let tab = ThyraRPC.Tab(tab_id: "tab", workspace_id: "w", number: 1, label: "Fix", focused: true,
                               pane_count: 1, agent_status: "working")
        let pane = ThyraRPC.Pane(pane_id: "p", terminal_id: "t", workspace_id: "w", tab_id: "tab", focused: true,
                                 agent: "codex", agent_status: "working", display_agent: "Reviewer", title: "Busy",
                                 label: "Review PR", revision: 1)
        let result = try #require(ThyraWorkspaceModel.tree([ws], [tab], [pane], []).first)
        let item = try #require(result.tabs.first?.panes.first)
        #expect(result.state == "working")
        #expect(item.agentID == "codex" && item.agent == "Reviewer")
        #expect(item.label == "Review PR" && item.title == item.label)
        let old = Data(#"""
        {"id":"w","title":"Work","tabs":[{"id":"tab","title":"Fix","panes":[
        {"id":"t","paneID":"p","title":"Shell","focused":false}]}]}
        """#.utf8)
        let cached = try JSONDecoder().decode(ThyraWorkspaceModel.Workspace.self, from: old)
        #expect(cached.state == nil && cached.tabs.first?.panes.first?.agentID == nil)
    }
}

extension WorkspaceTests {
    @Test @MainActor func statusOnlyInvalidatesItsWorkspace() throws {
        let source = TestServerSource(profile: .init(name: "Test", origin: URL(string: "http://127.0.0.1")!))
        let tree = ThyraWorkspaceModel(serverID: source.profile.id, source: source)
        tree.restoreSnapshot(["a", "b"].map { id in
            .init(id: id, title: id, tabs: [.init(id: id, title: id, panes: [.init(id: id, title: id, state: "idle")])])
        })
        let first = tree.workspaceRows[0]
        let event = ThyraRPC.HerdrEventMsg(connection_id: "local", event: "pane.agent_status_changed",
            data: try convert(ThyraRPC.PaneAgentStatusChangedEvent(pane_id: "a", workspace_id: "a", agent_status: "working")))
        withObservationTracking {
            _ = tree.workspaceRows[1].value
        } onChange: { Issue.record("Unrelated row or list changed") }
        #expect(tree.applyAgentEvent(event))
        #expect(tree.workspaceRows.first === first)
        #expect(tree.workspaces.first?.tabs.first?.panes.first?.state == "working")
        withObservationTracking { _ = first.value } onChange: { Issue.record("Duplicate status changed row") }
        #expect(tree.applyAgentEvent(event))
    }
}

extension WorkspaceTests {
    @MainActor @Test func conversationIgnoresOverlapAndRequestsMissingBaseline() throws {
        let source = TestServerSource(profile: .init(name: "Offline", origin: try #require(URL(string: "http://127.0.0.1"))))
        let chat = Conversation(tree: .init(serverID: source.profile.id, source: source), pane: "p")
        chat.replace(.init(info: .init(pane_id: "p", kind: "codex", status: "running"),
                           items: [.init(id: "a", type: "assistant", text: "Hi")], approvals: [], seq: 2))
        let delta = ThyraRPC.AgentSessionEventEvent(pane_id: "p", seq: 3, type: "delta", id: "a", text: "!")
        #expect(chat.apply(delta))
        #expect(chat.apply(delta))
        #expect(chat.items.first?.text == "Hi!")
        #expect(!chat.apply(.init(pane_id: "p", seq: 5, type: "reset", items: [])))
        #expect(chat.apply(.init(pane_id: "p", seq: 4, type: "reset", items: [])))
        #expect(chat.items.isEmpty)
    }
}

extension WorkspaceTests {
    @Test func scopedDownloadPreservesHostAndPath() throws {
        let context = ThyraConnection.Context(epoch: UUID(), id: "remote dev", generation: 7)
        let upgrade = try ThyraConnection.upgrade(origin: #require(URL(string: "https://example.invalid")), cookie: "test=mock", nonce: "")
        let file = ThyraRPC.FilePreview(workspace_id: "w&1", checkout_path: "/", root: "/", path: "/a+b #c.pdf", size: 123,
                                        mtime_ms: 0, text: nil, binary: true, truncated: false, resource_revision: 4)
        let request = try WorkspaceFiles.request(file, pane: nil, upgrade: upgrade, scope: context)
        let url = try #require(request.url)
        #expect(url.host == "example.invalid")
        #expect(url.absoluteString.contains("/api/connections/remote%20dev/file/download?"))
        #expect(url.absoluteString.contains("path=/a%2Bb%20%23c.pdf"))
        #expect(url.absoluteString.contains("connection_generation=7&scope=filesystem&resource_revision=4"))
        #expect(!request.httpShouldHandleCookies)
        #expect(WorkspaceFiles.absolute("~/folder"))
        #expect(!WorkspaceFiles.absolute("folder/src"))
    }

    @Test func livePageAddressKeepsItsFolder() throws {
        let context = ThyraConnection.Context(epoch: UUID(), id: "local", generation: 7)
        let upgrade = try ThyraConnection.upgrade(origin: #require(URL(string: "https://example.invalid")), cookie: "test=mock", nonce: "")
        func request(_ path: String) throws -> URLRequest {
            try WorkspaceFiles.pageRequest(.init(workspace_id: "w:1", checkout_path: "/", root: "/", path: path, size: 1,
                mtime_ms: 0, text: "", binary: false, truncated: false), upgrade: upgrade, scope: context)
        }
        let host = try request("/tmp/my run/50%.html")
        #expect(host.url?.absoluteString ==
            "https://example.invalid/api/connections/local/file/raw/7/w%3A1/filesystem/-/tmp/my%20run/50%25.html")
        #expect(host.value(forHTTPHeaderField: "Sec-Fetch-Dest") == "iframe")
        #expect(try request("docs/a.html").url?.path().hasSuffix("/7/w%3A1/workspace/-/docs/a.html") == true)
        #expect(throws: URLError.self) { try request("../a.html") }
    }

    @Test func scopedUploadPreservesHostPathAndFilename() throws {
        let context = ThyraConnection.Context(epoch: UUID(), id: "remote dev", generation: 7)
        let upgrade = try ThyraConnection.upgrade(origin: #require(URL(string: "https://example.invalid")), cookie: "test=mock", nonce: "")
        let hostReq = try WorkspaceFiles.uploadRequest(workspace: "w&1", directory: "/a+b/dir", filename: "../c+d #1.pdf",
                                                       filesystem: true, upgrade: upgrade, scope: context)
        let hostURL = try #require(hostReq.url)
        #expect(hostReq.httpMethod == "POST")
        #expect(hostURL.host == "example.invalid")
        #expect(hostURL.absoluteString.contains("/api/connections/remote%20dev/file/upload?"))
        #expect(hostURL.absoluteString.contains("directory=/a%2Bb/dir"))
        #expect(hostURL.absoluteString.contains("filename=c%2Bd%20%231.pdf"))
        #expect(hostURL.absoluteString.contains("connection_generation=7&scope=filesystem"))
        #expect(hostReq.value(forHTTPHeaderField: "Origin") == "https://example.invalid")
        #expect(hostReq.value(forHTTPHeaderField: "Cookie") == "test=mock")
        #expect(!hostReq.httpShouldHandleCookies)

        let relReq = try WorkspaceFiles.uploadRequest(workspace: "w1", directory: "docs", filename: "notes.txt",
                                                      filesystem: false, upgrade: upgrade, scope: context)
        let relURL = try #require(relReq.url)
        #expect(!relURL.absoluteString.contains("scope=filesystem"))
        #expect(relURL.absoluteString.contains("directory=docs&filename=notes.txt"))
        #expect(WorkspaceFiles.sanitizeFilename("..") == "shared-file")
        #expect(WorkspaceFiles.sanitizeFilename("  ") == "shared-file")
    }
}

extension WorkspaceTests {
    @Test @MainActor func cursorLaunchSendsTerminalViewAndReturnsCreatedPane() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let source = TestServerSource(profile: .init(name: "Test", origin: URL(string: "http://127.0.0.1:\(port)")!))
        let model = ThyraWorkspaceModel(serverID: source.profile.id, source: source)
        defer { model.disconnect() }
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                let peer = try await server.accept()
                defer { peer.close() }
                try await peer.send(ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2,
                    default_connection_id: "local", capabilities: .init()))
                var launched = false
                while !Task.isCancelled {
                    let rpc = try await peer.receive(ThyraRPC.RpcRequest.self)
                    switch ThyraRPC.Method(rawValue: rpc.method) {
                    case .launcherLaunch:
                        #expect(rpc.params?["agent"] == .string("cursor"))
                        #expect(rpc.params?["view"] == .string("terminal"))
                        launched = true
                        try await peer.reply(rpc, result: ThyraRPC.LauncherLaunchResult(pane_id: "p"))
                    case .workspaceList:
                        try await peer.reply(rpc, result: ThyraRPC.WorkspaceListResult(workspaces: launched ? [
                            .init(workspace_id: "w", number: 1, label: "Work", focused: true, pane_count: 1, tab_count: 1,
                                  agent_status: "idle")
                        ] : []))
                    case .tabList:
                        try await peer.reply(rpc, result: ThyraRPC.TabListResult(tabs: launched ? [
                            .init(tab_id: "tab", workspace_id: "w", number: 1, label: "Cursor", focused: true,
                                  pane_count: 1, agent_status: "idle")
                        ] : []))
                    case .paneList:
                        try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: launched ? [
                            .init(pane_id: "p", terminal_id: "t", workspace_id: "w", tab_id: "tab",
                                  focused: true, agent_status: "idle", revision: 1)
                        ] : []))
                    case .agentList: try await peer.reply(rpc, result: ThyraRPC.AgentListResult(agents: []))
                    default: throw ThyraClient.Failure.unexpectedResponse
                    }
                }
            }
            group.addTask {
                await model.connect()
                let result = try await model.launch(workspaceID: nil, agent: .cursor, view: .terminal)
                #expect(result.pane.paneID == "p")
            }
            group.addTask {
                try await Task.sleep(for: .seconds(5))
                throw LoopbackWebSocket.Failure.timedOut
            }
            defer { group.cancelAll() }
            try await group.next()
        }
    }

    @Test @MainActor func closePaneRecordsRemovalEvidenceBeforeReloadSnapshot() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let source = TestServerSource(profile: .init(name: "Test", origin: URL(string: "http://127.0.0.1:\(port)")!))
        let model = ThyraWorkspaceModel(serverID: source.profile.id, source: source)
        defer { model.disconnect() }
        var sawEvidenceDuringSnapshot = false
        model.onSnapshot = { [weak model] workspaces in
            if workspaces.isEmpty, model?.removalEvidence.contains("p") == true {
                sawEvidenceDuringSnapshot = true
            }
        }
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                let peer = try await server.accept()
                defer { peer.close() }
                try await peer.send(ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2,
                    default_connection_id: "local", capabilities: .init()))
                var closed = false
                while !Task.isCancelled {
                    let rpc = try await peer.receive(ThyraRPC.RpcRequest.self)
                    switch ThyraRPC.Method(rawValue: rpc.method) {
                    case .paneClose:
                        #expect(rpc.params?["pane_id"] == .string("p"))
                        closed = true
                        try await peer.reply(rpc, result: ThyraRPC.PaneCloseResult(type: "pane_closed"))
                    case .workspaceList:
                        try await peer.reply(rpc, result: ThyraRPC.WorkspaceListResult(workspaces: closed ? [] : [
                            .init(workspace_id: "w", number: 1, label: "Work", focused: true, pane_count: 1, tab_count: 1,
                                  agent_status: "idle")
                        ]))
                    case .tabList:
                        try await peer.reply(rpc, result: ThyraRPC.TabListResult(tabs: closed ? [] : [
                            .init(tab_id: "tab", workspace_id: "w", number: 1, label: "Shell", focused: true,
                                  pane_count: 1, agent_status: "idle")
                        ]))
                    case .paneList:
                        try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: closed ? [] : [
                            .init(pane_id: "p", terminal_id: "t", workspace_id: "w", tab_id: "tab",
                                  focused: true, agent_status: "idle", revision: 1)
                        ]))
                    case .agentList: try await peer.reply(rpc, result: ThyraRPC.AgentListResult(agents: []))
                    default: throw ThyraClient.Failure.unexpectedResponse
                    }
                }
            }
            group.addTask {
                await model.connect()
                try await model.closePane("p")
            }
            group.addTask {
                try await Task.sleep(for: .seconds(5))
                throw LoopbackWebSocket.Failure.timedOut
            }
            defer { group.cancelAll() }
            try await group.next()
        }
        #expect(model.workspaces.isEmpty)
        #expect(sawEvidenceDuringSnapshot)
    }

    @Test @MainActor func sendInputAndAttachImageWorkDirectlyOnWorkspaceModel() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let source = TestServerSource(profile: .init(name: "Test", origin: URL(string: "http://127.0.0.1:\(port)")!))
        let model = ThyraWorkspaceModel(serverID: source.profile.id, source: source)
        defer { model.disconnect() }
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                let peer = try await server.accept()
                defer { peer.close() }
                try await peer.send(ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2,
                    default_connection_id: "local",
                    capabilities: .init(pane_send_input_paste_control: true)))
                var sendCount = 0
                while !Task.isCancelled {
                    let rpc = try await peer.receive(ThyraRPC.RpcRequest.self)
                    switch ThyraRPC.Method(rawValue: rpc.method) {
                    case .workspaceList:
                        try await peer.reply(rpc, result: ThyraRPC.WorkspaceListResult(workspaces: [
                            .init(workspace_id: "w", number: 1, label: "Work", focused: true, pane_count: 1, tab_count: 1,
                                  agent_status: "idle")
                        ]))
                    case .tabList:
                        try await peer.reply(rpc, result: ThyraRPC.TabListResult(tabs: [
                            .init(tab_id: "tab", workspace_id: "w", number: 1, label: "Shell", focused: true,
                                  pane_count: 1, agent_status: "idle")
                        ]))
                    case .paneList:
                        try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: [
                            .init(pane_id: "p", terminal_id: "t", workspace_id: "w", tab_id: "tab",
                                  focused: true, agent_status: "idle", revision: 1)
                        ]))
                    case .agentList: try await peer.reply(rpc, result: ThyraRPC.AgentListResult(agents: []))
                    case .paneSendInput:
                        sendCount += 1
                        if sendCount == 1 {
                            #expect(rpc.params?["pane_id"] == .string("p"))
                            #expect(rpc.params?["text"] == .string("line1\rline2"))
                            #expect(rpc.params?["require_bracketed_paste"] == .bool(true))
                            try await peer.reply(rpc, result: ThyraRPC.PaneSendInputResult(type: "ok"))
                        } else {
                            // Round 6 P2 #7: uncertain connection-change error maps to PartialSubmission.
                            try await peer.send(ThyraRPC.RpcFailure(
                                connection_id: rpc.connection_id,
                                connection_generation: rpc.connection_generation,
                                id: rpc.id,
                                error: .init(code: "connection_changed_during_request", message: "Connection changed during request")
                            ))
                        }
                    case .paneAttachImage:
                        #expect(rpc.params?["pane_id"] == .string("p"))
                        #expect(rpc.params?["image_base64"] == .string(Data("png".utf8).base64EncodedString()))
                        try await peer.reply(rpc, result: ThyraRPC.PaneAttachImageResult(path: "/tmp/img.png"))
                    default: throw ThyraClient.Failure.unexpectedResponse
                    }
                }
            }
            group.addTask {
                await model.connect()
                try await model.sendInput("line1\nline2", to: "p")
                let remotePath = try await model.attachImage(Data("png".utf8), to: "p")
                #expect(remotePath == "/tmp/img.png")
                await #expect(throws: PartialSubmission.self) {
                    try await model.sendInput("uncertain", to: "p")
                }
            }
            group.addTask {
                try await Task.sleep(for: .seconds(5))
                throw LoopbackWebSocket.Failure.timedOut
            }
            defer { group.cancelAll() }
            try await group.next()
        }
    }
}

extension WorkspaceTests {
    @MainActor @Test func backgroundPanesSayWhichJobsTheyWaitFor() throws {
        let scope = #"{"workspace_id":"w","tab_id":"t","focused":false"#
        let workspaces = [try JSONDecoder().decode(ThyraRPC.Workspace.self, from: Data(
            #"{"workspace_id":"w","label":"W","number":1,"focused":true,"pane_count":1,"tab_count":1,"active_tab_id":"t","agent_status":"background"}"#.utf8))]
        let tabs = [try JSONDecoder().decode(ThyraRPC.Tab.self, from: Data(
            (scope + #","label":"1","number":1,"pane_count":1,"agent_status":"background"}"#).utf8))]
        let pane = try JSONDecoder().decode(ThyraRPC.Pane.self, from: Data(
            (scope + #","pane_id":"p","terminal_id":"x","agent":"claude","agent_status":"background","revision":1,"waiting_for":[{"kind":"slurm","host":"caltech","job_ids":["10","11"]}]}"#).utf8))
        let source = TestServerSource(profile: .init(name: "Test", origin: try #require(URL(string: "http://127.0.0.1"))))
        let tree = ThyraWorkspaceModel(serverID: source.profile.id, source: source)
        tree.restoreSnapshot(ThyraWorkspaceModel.tree(workspaces, tabs, [pane], []))
        func waits() -> [String]? { tree.workspaces.first?.tabs.first?.panes.first?.waitsFor }
        func change(_ status: String) throws -> Bool {
            tree.applyAgentEvent(.init(connection_id: "local", event: "pane.agent_status_changed", data: try convert(
                ThyraRPC.PaneAgentStatusChangedEvent(pane_id: "p", workspace_id: "w", agent_status: status))))
        }
        #expect(waits() == ["slurm:caltech/10,11"])
        // The event carries no jobs, so background asks for a refresh.
        #expect(try !change("background"))
        #expect(waits() == ["slurm:caltech/10,11"])
        #expect(try change("working"))
        #expect(waits() == nil)
        let released = tree.applyAgentEvent(.init(connection_id: "local", event: "pane.agent_detected", data: try convert(
            ThyraRPC.PaneAgentDetectedEvent(pane_id: "p", workspace_id: "w", released: true, final_status: "idle"))))
        #expect(released)
        #expect(tree.workspaces.first?.tabs.first?.panes.first?.agent == nil)
        #expect(tree.workspaces.first?.tabs.first?.panes.first?.agentID == nil)
        #expect(tree.workspaces.first?.tabs.first?.panes.first?.state == "idle")
    }
}
