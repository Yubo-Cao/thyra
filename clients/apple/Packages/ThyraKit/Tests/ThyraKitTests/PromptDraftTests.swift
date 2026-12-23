import Foundation
import Testing
@testable import ThyraKit

struct PromptDraftTests {
    private func draft(_ text: String, _ revision: Int, time: Int = 0) -> ThyraRPC.PromptDraft {
        .init(text: text, images: [], revision: revision, updated_at: time,
              pane_id: "p", terminal_id: "t", terminal_created_ms: 42, kind: .terminal)
    }

    private func change(_ revision: Int, client: String = "web") -> ThyraRPC.DraftChangedEvent {
        .init(client_id: client, text: "see [Image #4]", images: [.init(ref: 4, path: "/tmp/web.png")],
              revision: revision, updated_at: revision, pane_id: "p", terminal_id: "t",
              terminal_created_ms: 42, kind: .terminal)
    }

    @Test func staleReadsEchoesAndInFlightEdits() {
        var state = DraftMerge()
        state.receive(change(2), clientID: "phone", now: 3)
        state.receive(change(3, client: "phone"), clientID: "phone", now: 4)
        state.load(draft("", 0))
        #expect(state.revision == 2 && state.content.images.first?.ref == 4)
        state.edit(.init(text: "first"), now: 5)
        let old = state.editNumber
        state.edit(.init(text: "second"), now: 6)
        state.acknowledge(draft("first", 3), edit: old)
        #expect(state.pending?.content.text == "second")
        let second = state.editNumber
        state.receive(change(5), clientID: "phone", now: 7)
        state.acknowledge(draft("second", 4), edit: second)
        #expect(state.pending != nil && state.revision == 5 && state.content.text == "second")
        state.acknowledge(draft("second", 6), edit: state.editNumber)
        state.receive(change(5), clientID: "phone", now: 8)
        #expect(state.pending == nil && state.content.text == "second")
    }

    @Test func recoveryComparesTimeButLiveEditsAndMarkedTextWin() {
        var live = DraftMerge()
        live.edit(.init(text: "offline"), now: 8)
        var older = DraftMerge(restoring: live.pending)
        var newer = DraftMerge(restoring: live.pending)
        older.load(draft("", 2, time: 9))
        newer.load(draft("server", 1, time: 7))
        live.load(draft("", 2, time: 9))
        #expect(older.content.text.isEmpty && older.pending == nil)
        #expect(newer.pending?.content.text == "offline")
        #expect(live.pending?.content.text == "offline")
        older.composing = true
        older.receive(change(3), clientID: "phone", now: 10)
        older.edit(.init(text: "输入"), now: 11)
        older.load(draft("other", 4, time: 12))
        #expect(older.content.text == "输入" && older.revision == 4)
    }

    @Test func imagesAndCaretSurviveEdits() {
        var content = DraftContent(text: "😀 /tmp/plain.png [Image #8] [image 2 PNG]", images: [.init(ref: 2, path: "/tmp/two")])
        let token = content.attach(["/tmp/a b.png"])
        #expect(token == "[Image #9]")
        content.text += " " + token + token
        #expect(content.expanded { "'\($0)'" } == "😀 /tmp/plain.png [Image #8] '/tmp/two' '/tmp/a b.png''/tmp/a b.png'")
        #expect(content.visiblePaths == ["/tmp/two", "/tmp/a b.png"])
        #expect(DraftContent.selection(.init(location: 2, length: 1), from: "😀ab", to: "x😀ab") == NSRange(location: 3, length: 1))
        #expect(DraftContent.selection(.init(location: 4, length: 0), from: "text", to: "") == NSRange(location: 0, length: 0))
    }

    @Test @MainActor func recoveryIdentitySurvivesMovesButSeparatesOwnersAndReusedTerminals() throws {
        let profile = UUID()
        let connection = try ThyraConnection(origin: URL(string: "http://127.0.0.1")!)
        func route(_ pane: String, owner: String = "local", created: Int = 42) -> URL {
            let scope = ThyraConnection.Context(epoch: UUID(), id: "bridge", generation: 3)
            return PromptDraftSync.Route(connection: connection, scope: scope, profile: profile,
                owner: owner, workspace: "w", target: .init(pane_id: pane, terminal_id: "t",
                    terminal_created_ms: created, kind: .terminal), directory: .temporaryDirectory).file
        }
        #expect(route("p") == route("moved"))
        #expect(route("p") != route("p", owner: "user:reader"))
        #expect(route("p") != route("p", created: 43))
        let guest = ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2, default_connection_id: "bridge",
            principal: .init(kind: .guest, role: .guest, user: nil, share: nil), capabilities: .init(prompt_drafts: true))
        #expect(PromptDraftSync.owner(guest) == nil)
    }

    @Test @MainActor func unsentCopySurvivesRestartAndSendRemovesPayload() throws {
        let directory = URL.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appending(component: "pending")
        let first = PromptDraftSync(file: file)
        first.edit(.init(text: "private [Image #2]", images: [.init(ref: 2, path: "/tmp/image.png")]))
        let restored = PromptDraftSync(file: file)
        #expect(restored.content.text == first.content.text)
        #expect(restored.content.images.first?.path == "/tmp/image.png")
        restored.edit(.init())
        let clear = try JSONDecoder().decode(DraftMerge.Pending.self, from: Data(contentsOf: file))
        #expect(clear.content.text.isEmpty && clear.content.images.isEmpty)
    }

    @MainActor private func eventually(_ ready: () -> Bool) async throws {
        let end = ContinuousClock.now + .seconds(3)
        while !ready() {
            guard ContinuousClock.now < end else { throw LoopbackWebSocket.Failure.timedOut }
            try await Task.sleep(for: .milliseconds(10))
        }
    }

    private func request(_ peer: LoopbackWebSocket.Peer) async throws -> ThyraRPC.RpcRequest {
        try await withThrowingTaskGroup(of: ThyraRPC.RpcRequest.self) { group in
            group.addTask { try await peer.receive(ThyraRPC.RpcRequest.self) }
            group.addTask {
                try await Task.sleep(for: .seconds(4))
                throw LoopbackWebSocket.Failure.timedOut
            }
            defer { group.cancelAll() }
            return try await group.next()!
        }
    }

    private func handshake(_ peer: LoopbackWebSocket.Peer, generation: Int, enabled: Bool) async throws {
        try await peer.send(ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2,
            default_connection_id: "server", default_connection_generation: generation,
            principal: .init(kind: .local, role: .admin, user: nil, share: nil),
            capabilities: .init(connection_runtime_generation: true, prompt_drafts: enabled)))
        for _ in 0..<4 {
            let rpc = try await request(peer)
            switch ThyraRPC.Method(rawValue: rpc.method) {
            case .workspaceList:
                try await peer.reply(rpc, result: ThyraRPC.WorkspaceListResult(workspaces: [
                    .init(workspace_id: "w", number: 1, label: "W", focused: true, pane_count: 1, tab_count: 1, agent_status: "idle")
                ]))
            case .tabList:
                try await peer.reply(rpc, result: ThyraRPC.TabListResult(tabs: [
                    .init(tab_id: "a", workspace_id: "w", number: 1, label: "A", focused: true, pane_count: 1, agent_status: "idle")
                ]))
            case .paneList:
                try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: [
                    .init(pane_id: "p", terminal_id: "t", terminal_created_ms: 42, workspace_id: "w", tab_id: "a",
                          focused: true, agent_status: "idle", revision: 1)
                ]))
            case .agentList: try await peer.reply(rpc, result: ThyraRPC.AgentListResult(agents: []))
            default: throw ThyraClient.Failure.unexpectedResponse
            }
        }
    }

    @Test(arguments: [true, false]) @MainActor func loopback(enabled: Bool) async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let source = TestServerSource(profile: .init(name: "Test", origin: URL(string: "http://127.0.0.1:\(port)")!))
        let model = ThyraWorkspaceModel(serverID: source.profile.id, source: source)
        let directory = URL.temporaryDirectory.appending(component: UUID().uuidString)
        model.draftDirectory = directory
        defer { model.disconnect(); try? FileManager.default.removeItem(at: directory) }
        async let connecting: Void = model.connect()
        let peer = try await server.accept()
        defer { peer.close() }
        try await handshake(peer, generation: 7, enabled: enabled)
        await connecting
        guard enabled else {
            #expect(model.promptDraft(paneID: "p") == nil)
            return
        }
        let copy = try #require(model.promptDraft(paneID: "p"))
        let scope = try await model.connection.context()
        let upload = try await model.connection.draftImageRequest(in: scope)
        #expect(upload.url?.path == "/api/connections/server/upload-image")
        let download = try await model.connection.draftImageRequest(path: "/tmp/a+b.png", workspace: "w", pane: "p", in: scope)
        let url = try #require(download.url)
        #expect(url.path == "/api/connections/server/file/download")
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        #expect(items.contains(.init(name: "connection_generation", value: "7")))
        #expect(items.contains(.init(name: "scope", value: "prompt-image")))
        #expect(url.absoluteString.contains("a%2Bb.png"))
        let get = try await request(peer)
        #expect(get.method == "draft.get" && get.connection_id == "server" && get.connection_generation == 7)
        let target = try convert(get.params, to: ThyraRPC.DraftTarget.self)
        #expect(target.terminal_created_ms == 42 && target.terminal_id == "t" && target.pane_id == "p" && target.kind == .terminal)
        try await peer.reply(get, result: draft("initial", 1))
        try await eventually { copy.content.text == "initial" }
        // A wrong scope, agent draft or recycled terminal with a large
        // revision must not suppress the subsequent valid change.
        for (generation, created, kind) in [(6, 42, "terminal"), (7, 43, "terminal"), (7, 42, "agent")] {
            var data = try convert(change(20), to: [String: ThyraProtocol.Value].self)
            data["kind"] = .string(kind)
            data["terminal_created_ms"] = .number(Double(created))
            try await peer.send(ThyraRPC.HerdrEventMsg(connection_id: "server", connection_generation: generation,
                event: "draft.changed", data: data))
        }
        try await peer.send(ThyraRPC.HerdrEventMsg(connection_id: "server", connection_generation: 7,
            event: "draft.changed", data: convert(change(2))))
        try await eventually { copy.content.images.first?.ref == 4 }
        copy.composing = true
        copy.edit(.init(text: "marked"))
        try await Task.sleep(for: .milliseconds(350))
        copy.edit(.init(text: "edited [Image #4]", images: change(2).images))
        copy.composing = false
        let write = try await request(peer)
        let params = try convert(write.params, to: ThyraRPC.DraftSetParams.self)
        #expect(write.method == "draft.set" && write.connection_generation == 7)
        #expect(params.text == "edited [Image #4]" && params.images.first?.path == "/tmp/web.png")
        #expect(params.kind == .terminal && !params.client_id.isEmpty)
        copy.edit(.init())
        copy.flush()
        try await peer.reply(write, result: draft(params.text, 3))
        let clear = try await request(peer)
        let empty = try convert(clear.params, to: ThyraRPC.DraftSetParams.self)
        #expect(empty.text.isEmpty && empty.images.isEmpty && empty.client_id == params.client_id)
        try await peer.reply(clear, result: draft("", 4))
        try await eventually { (try? FileManager.default.contentsOfDirectory(atPath: directory.path).isEmpty) == true }
        peer.close()
        try await eventually { !model.hasLiveSnapshot }
        copy.edit(.init(text: "offline"))
        let next = try await server.accept()
        defer { next.close() }
        try await handshake(next, generation: 8, enabled: true)
        try await eventually { model.hasLiveSnapshot }
        #expect(model.promptDraft(paneID: "p") === copy)
        let reread = try await request(next)
        #expect(reread.method == "draft.get" && reread.connection_generation == 8)
        try await next.reply(reread, result: draft("other", 5))
        let retry = try await request(next)
        #expect(retry.method == "draft.set" && retry.params?["text"] == .string("offline"))
        try await next.reply(retry, result: draft("offline", 6))
        try await eventually { (try? FileManager.default.contentsOfDirectory(atPath: directory.path).isEmpty) == true }
    }
}
