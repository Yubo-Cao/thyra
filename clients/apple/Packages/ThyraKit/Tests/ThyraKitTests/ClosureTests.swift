import Foundation
import SessionKit
import Testing
@testable import ThyraKit

private extension LoopbackWebSocket.Peer {
    func end(_ reason: String, replacement: String? = nil, generation: Int? = nil) async throws {
        try await send(ThyraRPC.ClosedMessage(connection_id: "local", connection_generation: generation,
            terminal_closed: .init(terminal_id: "t", reason: reason, pane_id: "a", replacement_terminal_id: replacement)))
    }
}

@MainActor
private final class Viewer {
    let server: LoopbackWebSocket
    let connection: ThyraConnection
    let session: ThyraSession
    let peer: LoopbackWebSocket.Peer
    var paneID: String?
    var identities: [String] = []
    var closures: [ThyraSession.Closure] = []
    var reconnecting: [Bool] = []

    init(role: ThyraSession.Role = .lead, generation: Int? = nil, heartbeat: Duration = .seconds(60)) async throws {
        let server = try LoopbackWebSocket { _ in true }
        self.server = server
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")),
            options: .init(timeout: .seconds(3), heartbeat: heartbeat, initialRetry: .milliseconds(10), monitorPath: false))
        self.connection = connection
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        self.session = session
        await session.preparePresentation(active: true, mode: .control)
        await session.setRole(role)
        async let started: Void = session.start(size: .default)
        let peer = try await server.accept()
        self.peer = peer
        try await peer.hello(generation: generation)
        try await peer.list([stagePane()])
        try await peer.attach("t", pane: "a", display: role == .lead ? .take : nil)
        try await started
        await session.setIdentityHandler { [weak self] pane, terminal, workspace in
            self?.paneID = pane
            self?.identities.append("\(workspace ?? "")/\(pane)/\(terminal)")
        }
        await session.setReconnectingHandler { [weak self] in self?.reconnecting.append($0) }
        await session.setClosureHandler { [weak self] in self?.closures.append($0) }
    }

    func stop() {
        peer.close()
        server.stop()
    }

    func verifyExit(reason: String, closure: ThyraSession.Closure) async {
        var exits: [SessionEvent] = []
        for await event in session.events {
            if case .exited = event { exits.append(event) }
            if case .streamEnded = closure { #expect(event != .status("Reconnecting")) }
        }
        #expect(exits == [.exited(code: nil, reason: reason)])
        #expect(closures == [closure])
        #expect(await session.closure == closure)
    }

    func verifyRecovery(on peer: LoopbackWebSocket.Peer, terminal: String = "t") async throws {
        var connected = 0
        for await event in session.events {
            if case .exited = event { Issue.record("Premature exit"); break }
            if event == .status(nil) { connected += 1 }
            if connected == 2 { break }
        }
        #expect(connected == 2 && closures.isEmpty)
        #expect(reconnecting == [false, true, false])
        #expect(await !session.isReconnecting)
        async let close: Void = session.close()
        try await peer.detach(terminal)
        await close
        #expect(closures.isEmpty)
    }
}

@MainActor
struct ClosureTests {
    @Test(arguments: [false, true])
    func restoredIdentityNeverAttachesToAReusedTerminal(removed: Bool) async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        await session.preparePresentation(active: true, mode: .control, restored: true, paneID: "a")
        async let started: Void = session.start(size: .default)
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.hello()
        let reused = stagePane("b", terminal: "t")
        if removed {
            try await peer.list([reused])
            try await peer.list([reused])
            try await started
            #expect(await session.closure == .paneClosed(pane: "a", workspace: nil))
        } else {
            try await peer.list([reused, stagePane("a", terminal: "u")])
            try await peer.attach("u", pane: "a", display: .join)
            try await started
            async let close: Void = session.close()
            try await peer.detach("u")
            await close
        }
    }

    @Test func snapshotIdentityWinsDuringTerminalLookup() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        await session.preparePresentation(active: true, mode: .control, restored: true)
        async let started: Void = session.start(size: .default)
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.hello()
        let lookup = try await peer.request(.paneList)
        session.adoptPaneIdentity("a")
        session.adoptPaneIdentity("b")
        let panes = [stagePane("b"), stagePane("a", terminal: "u")]
        try await peer.reply(lookup, result: ThyraRPC.PaneListResult(panes: panes))
        try await peer.list(panes)
        try await peer.attach("u", pane: "a", display: .join)
        try await started
        async let close: Void = session.close()
        try await peer.detach("u")
        await close
    }

    @Test(arguments: ["terminal_gone", "pane.exited", "pane_closed", "workspace.closed"])
    func confirmsOwnRemovalAndStopsPresence(hint: String) async throws {
        let viewer = try await Viewer(heartbeat: .milliseconds(500))
        defer { viewer.stop() }
        let peer = viewer.peer
        let keeper = await viewer.connection.subscribe(UUID(), frames: false)
        // A marker after the unrelated event proves the listener consumed it.
        try await peer.event("pane.exited", ["pane_id": .string("b")])
        try await peer.event("pane.renamed", ["pane_id": .string("a"), "title": .string("marker")])
        for await event in viewer.session.events { if event == .title("marker") { break } }
        if hint == "terminal_gone" {
            try await peer.end(hint)
        } else {
            try await peer.event(hint, ["pane_id": .string("a"), "workspace_id": .string("w")])
        }
        try await peer.list([])
        try await peer.detach("t")
        await viewer.verifyExit(reason: "terminal_gone", closure: .paneClosed(pane: "a", workspace: "w"))
        for _ in 0..<2 {
            let ping = try await peer.request(.bridgePing)
            try await peer.reply(ping, result: ThyraRPC.BridgePingResult(ok: true))
        }
        await viewer.connection.close()
        withExtendedLifetime(keeper) {}
    }

    @Test(arguments: ["terminal_replaced", "terminal_gone", "pane.moved"])
    func followsIdentityWithoutExiting(reason: String) async throws {
        let viewer = try await Viewer()
        defer { viewer.stop() }
        let peer = viewer.peer
        let moved = reason == "pane.moved"
        if moved {
            let change = ThyraRPC.PaneMovedEvent(previous_pane_id: "a", previous_workspace_id: "w",
                previous_tab_id: "tab", pane: stagePane("x", terminal: "u", workspace: "next", tab: "two"))
            try await peer.event(reason, convert(change))
        } else {
            try await peer.end(reason, replacement: reason == "terminal_replaced" ? "u" : nil)
            if reason == "terminal_gone" {
                // Even if a different pane now uses t, prefer the original pane.
                try await peer.list([stagePane("b"), stagePane(terminal: "u")])
            }
        }
        try await peer.detach("t")
        try await peer.attach("u", pane: moved ? "x" : "a", display: .join)
        try await viewer.verifyRecovery(on: peer, terminal: "u")
        #expect(viewer.identities == ["w/a/t", moved ? "next/x/u" : "w/a/u"])
    }

    @Test func openInspectorUsesTheMovedPaneForFileRequests() async throws {
        let viewer = try await Viewer()
        defer { viewer.stop() }
        let peer = viewer.peer
        let files = try await WorkspaceFiles(connection: viewer.connection, scope: viewer.connection.context(),
                                             workspace: "w", currentPane: { await viewer.paneID })
        let path = "/root/main.swift"
        async let opening = files.preview(path)
        let read = try await peer.request(.fileRead)
        #expect(read.params?["pane_id"] == .string("a"))
        try await peer.reply(read, result: ThyraRPC.FilePreview(workspace_id: "w", checkout_path: "/root",
            root: "/root", path: path, size: 1, mtime_ms: 1, text: "1", binary: false, truncated: false,
            etag: "old", pane_id: "a", scope: .workspace))
        let preview = try await opening

        let move = ThyraRPC.PaneMovedEvent(previous_pane_id: "a", previous_workspace_id: "w",
            previous_tab_id: "tab", pane: stagePane("x", tab: "two"))
        try await peer.event("pane.moved", convert(move))
        try await peer.detach("t")
        try await peer.attach("t", pane: "x", display: .join)

        async let checking = files.stat(path)
        let stat = try await peer.request(.fileStat)
        #expect(stat.params?["pane_id"] == .string("x"))
        try await peer.reply(stat, result: ThyraRPC.FileStat(workspace_id: "w", path: path, absolute_path: path,
            type: .file, size: 1, mtime_ms: 1, etag: "old", writable: true))
        let checked = try await checking
        async let saving = files.write(path, text: "2", etag: checked.etag, force: false)
        let write = try await peer.request(.fileWrite)
        #expect(write.params?["pane_id"] == .string("x"))
        #expect(write.params?["workspace_id"] == .string("w"))
        #expect(write.params?["expected_etag"] == .string("old"))
        try await peer.reply(write, result: ThyraRPC.SavedFile(workspace_id: "w", path: path, absolute_path: path,
            type: .file, size: 1, mtime_ms: 2, etag: "new", writable: true, created: false))
        _ = try await saving

        let request = try await files.downloadRequest(preview)
        let url = try #require(request.url)
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        #expect(query?.filter { $0.name == "pane_id" }.map(\.value) == ["x"])
        try await viewer.verifyRecovery(on: peer)
    }

    @Test func fileLookupFollowsPaneIdentityWithinWorkspace() async throws {
        let viewer = try await Viewer()
        defer { viewer.stop() }
        let peer = viewer.peer
        async let original = viewer.session.resolveFile("main.swift")
        let pending = try await peer.request(.fileResolve)
        #expect(pending.params?["pane_id"] == .string("a"))

        // Keep the socket, workspace and terminal unchanged across the move.
        let change = ThyraRPC.PaneMovedEvent(previous_pane_id: "a", previous_workspace_id: "w",
            previous_tab_id: "tab", pane: stagePane("x", tab: "two"))
        try await peer.event("pane.moved", convert(change))
        try await peer.detach("t")
        try await peer.attach("t", pane: "x", display: .join)
        try await peer.reply(pending, result: ThyraRPC.FileResolveResult(workspace_id: "w", checkout_path: "/root",
            files: [.init(absolute_path: "/root/old/main.swift", candidate: "main.swift", path: "old/main.swift")]))
        let stale = await original
        #expect(stale == nil)

        async let current = viewer.session.resolveFile("main.swift")
        let retry = try await peer.request(.fileResolve)
        #expect(retry.params?["pane_id"] == .string("x"))
        try await peer.reply(retry, result: ThyraRPC.FileResolveResult(workspace_id: "w", checkout_path: "/root",
            files: [.init(absolute_path: "/root/new/main.swift", candidate: "main.swift", path: "new/main.swift")]))
        let resolved = await current
        #expect(resolved == "/root/new/main.swift")
        try await viewer.verifyRecovery(on: peer)
    }

    @Test func livePaneAfterExitHintKeepsItsStream() async throws {
        let viewer = try await Viewer()
        defer { viewer.stop() }
        let peer = viewer.peer
        try await peer.event("pane.exited", ["pane_id": .string("a"), "workspace_id": .string("w")])
        try await peer.list([stagePane()])
        try await peer.event("pane.renamed", ["pane_id": .string("a"), "title": .string("survived")])
        for await event in viewer.session.events {
            if event == .title("survived") { break }
            if case .exited = event { Issue.record("Exit hint closed a live pane") }
        }
        #expect(viewer.closures.isEmpty)
        async let close: Void = viewer.session.close()
        try await peer.detach("t")
        await close
    }

    @Test func transientListFailureRejoins() async throws {
        let viewer = try await Viewer()
        defer { viewer.stop() }
        let peer = viewer.peer
        try await peer.end("terminal_gone")
        let read = try await peer.request(.paneList)
        try await peer.send(ThyraRPC.RpcFailure(connection_id: "local", id: read.id, error: .init(message: "transient")))
        try await peer.detach("t")
        try await peer.list([stagePane()])
        try await peer.attach("t", pane: "a", display: .join)
        try await viewer.verifyRecovery(on: peer)
    }

    @Test(arguments: [false, true])
    func parkedSocketRecoveryPreservesFirstControlIntent(restored: Bool) async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")),
            options: .init(initialRetry: .milliseconds(10), monitorPath: false))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        await session.preparePresentation(active: false, mode: .control, restored: restored)
        let (states, changes) = AsyncStream<Bool>.makeStream()
        await session.setReconnectingHandler { changes.yield($0) }
        var iterator = states.makeAsyncIterator()
        #expect(await iterator.next() == false)
        async let started: Void = session.start(size: .default)
        let first = try await server.accept()
        try await first.hello()
        try await started
        first.close()
        #expect(await iterator.next() == true)
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.hello()
        #expect(await iterator.next() == false)
        #expect(await !session.isReconnecting)
        async let active: Void = session.setActive(true, mode: .control)
        try await peer.list([stagePane()])
        try await peer.attach("t", pane: "a", display: restored ? .join : .take)
        await active
        async let close: Void = session.close()
        try await peer.detach("t")
        await close
    }

    @Test func followsWorkspaceMoveMissedWhileDisconnected() async throws {
        let viewer = try await Viewer(generation: 1)
        defer { viewer.stop() }
        viewer.peer.close()
        let peer = try await viewer.server.accept()
        defer { peer.close() }
        try await peer.hello(generation: 1)
        try await peer.list([stagePane("next:p1", workspace: "next")])
        try await peer.attach("t", pane: "next:p1", display: .join)
        try await viewer.verifyRecovery(on: peer)
        #expect(viewer.identities == ["w/a/t", "next/next:p1/t"])
    }

    @Test(arguments: [1, 2])
    func rejectsTerminalReuseWithoutEvidenceOfAMove(generation: Int) async throws {
        let viewer = try await Viewer(generation: 1)
        defer { viewer.stop() }
        viewer.peer.close()
        let peer = try await viewer.server.accept()
        defer { peer.close() }
        try await peer.hello(generation: generation)
        let reused = stagePane("b", workspace: generation == 1 ? "w" : "other")
        try await peer.list([reused])
        try await peer.list([reused])
        await viewer.verifyExit(reason: "terminal_gone", closure: .paneClosed(pane: "a", workspace: "w"))
    }

    @Test func socketLossDuringConfirmationRejoinsNewGeneration() async throws {
        let viewer = try await Viewer(generation: 1)
        defer { viewer.stop() }
        try await viewer.peer.end("terminal_gone", generation: 1)
        _ = try await viewer.peer.request(.paneList)
        viewer.peer.close()
        let peer = try await viewer.server.accept()
        defer { peer.close() }
        try await peer.hello(generation: 2)
        try await peer.list([stagePane(terminal: "u")])
        try await peer.attach("u", pane: "a", display: .join)
        try await viewer.verifyRecovery(on: peer, terminal: "u")
        #expect(viewer.identities.last == "w/a/u")
    }

    @Test(arguments: [ThyraSession.Role.lead, .follower])
    func exhaustsRollingRetryBudgetWithoutPromotingFollowers(role: ThyraSession.Role) async throws {
        let viewer = try await Viewer(role: role)
        defer { viewer.stop() }
        let peer = viewer.peer
        for attempt in 0...3 {
            try await peer.end(attempt == 1 ? "terminal_configuration_changed" : "stream_closed")
            try await peer.detach("t")
            if attempt < 3 {
                try await peer.list([stagePane()])
                try await peer.attach("t", pane: "a", display: role == .lead ? .join : nil)
            }
        }
        await viewer.verifyExit(reason: "stream_closed", closure: .streamEnded("stream_closed"))
    }

    @Test func retryReplacesEndedStreamWhileAnotherSceneStillHoldsIt() async throws {
        let viewer = try await Viewer()
        defer { viewer.stop() }
        let connection = viewer.connection, peer = viewer.peer
        let context = try await connection.context()
        // A second window holds a live display but delays its close handler.
        let slow = UUID()
        try await connection.attach(viewer: slow, terminal: "t", pane: "a", size: .default,
                                    context: context, refreshForNewViewer: false)
        await connection.present(viewer: slow, terminal: "t", pane: "a", size: .default, in: context)
        try await peer.end("stream_closed")
        try await peer.list([stagePane()])
        try await peer.detach("t")
        try await peer.attach("t", pane: "a", display: .join)
        // A late withdrawal cannot detach the replacement.
        await connection.detach(viewer: slow, terminal: "t", context: context)
        let (sizes, changes) = AsyncStream<TerminalSize>.makeStream()
        await viewer.session.setFrameSizeHandler { changes.yield($0) }
        let frame = ThyraRPC.ByteFrame(terminal_id: "t", width: 88, height: 33, full: true, bytes: "")
        try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .byteFrame(frame)))
        var iterator = sizes.makeAsyncIterator()
        #expect(await iterator.next() == TerminalSize(columns: 88, rows: 33))
        try await viewer.verifyRecovery(on: peer)
    }

    @Test func finishedSubscriptionOffersRecoveryWithoutDeclaringPaneLoss() async throws {
        let viewer = try await Viewer()
        defer { viewer.stop() }
        await viewer.connection.close()
        await viewer.verifyExit(reason: ThyraClient.Failure.disconnected.localizedDescription,
                                closure: .streamEnded("connection_closed"))
    }

    @Test func startupWaitsForThreeHandshakeRetriesBeforeExiting() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")),
            options: .init(initialRetry: .milliseconds(10), monitorPath: false))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        async let started: Void = session.start(size: .default)
        for _ in 0...3 {
            let peer = try await server.accept()
            #expect(await session.closure == nil)
            try await peer.send(ThyraRPC.BridgeHello(hello: false, bridge_protocol_version: 2,
                default_connection_id: "local", capabilities: .init()))
            peer.close()
        }
        do {
            try await started
            Issue.record("An invalid handshake cannot open the terminal")
        } catch {
            #expect(error as? ThyraClient.Failure == .invalidHello)
        }
        #expect(await session.closure == .streamEnded("startup"))
    }

    @Test func startupRetriesFailedAttachmentsPassivelyAndPreservesTheError() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        await session.preparePresentation(active: true, mode: .control)
        async let started: Void = session.start(size: .default)
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.hello()
        try await peer.list([stagePane()])
        for attempt in 0...3 {
            let attach = try await peer.request(.terminalAttach)
            #expect(attach.params?["display"] == .string(attempt == 0 ? "take" : "join"))
            #expect(await session.closure == nil)
            try await peer.send(ThyraRPC.RpcFailure(connection_id: "local", id: attach.id,
                error: .init(message: "Unavailable \(attempt)")))
            try await peer.detach("t")
        }
        try await started
        var events: [SessionEvent] = []
        for await event in session.events { events.append(event) }
        #expect(events.last == .exited(code: nil, reason: "Unavailable 3"))
        #expect(await session.closure == .streamEnded("startup"))
    }

    @Test func attachErrorDoesNotRacePastConfirmation() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        async let started: Void = session.start(size: .default)
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.hello()
        try await peer.list([stagePane()])
        let attach = try await peer.request(.terminalAttach)
        try await peer.end("terminal_gone")
        try await peer.send(ThyraRPC.RpcFailure(connection_id: "local", id: attach.id, error: .init(message: "missing")))
        try await peer.list([])
        try await peer.detach("t")
        try await started
        for await _ in session.events {}
        #expect(await session.closure == .paneClosed(pane: "a", workspace: "w"))
    }
}
