import Foundation
import SessionKit
import Testing
@testable import ThyraKit

extension LoopbackWebSocket.Peer {
    func hello(generation: Int? = nil) async throws {
        try await send(ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2, default_connection_id: "local",
            participant_id: "phone", capabilities: .init(connection_runtime_generation: generation != nil)))
        if let generation {
            let list = try await request(.connectionsList)
            try await reply(list, result: ThyraRPC.ConnectionsListResult(default_connection_id: "local", connections: [
                .init(id: "local", label: "Test", source: "local", is_default: true,
                      state: .init(rawValue: "connected"), generation: generation)
            ]))
        }
    }

    func presence(_ pane: String, renewal: Bool = false) async throws {
        var rpc = try await receive(ThyraRPC.RpcRequest.self)
        // A delayed heartbeat can cross the idle threshold between the last
        // frame and renewal. Answer its probe before checking the lead.
        if renewal && rpc.method == ThyraRPC.Method.bridgePing.rawValue {
            try await reply(rpc, result: ThyraRPC.BridgePingResult(ok: true))
            rpc = try await receive(ThyraRPC.RpcRequest.self)
        }
        try #require(rpc.method == ThyraRPC.Method.collaborationUpdate.rawValue)
        #expect(rpc.params?["pane_id"] == .string(pane))
        try await reply(rpc, result: ThyraRPC.CollaborationUpdateResult(snapshot: .init(
            participants: [], pane_claims: [], display_owners: [], lease_ttl_ms: 45000)))
    }

    func attach(_ terminal: String, pane: String, display: ThyraRPC.TerminalAttachParamsDisplay?,
                surface: TerminalSize? = nil) async throws {
        let rpc = try await request(.terminalAttach)
        let params = try convert(rpc.params, to: ThyraRPC.TerminalAttachParams.self)
        #expect(params.terminal_id == terminal && params.pane_id == pane)
        #expect(params.display == display && params.preserve_size == (display == nil))
        #expect(params.surface_cols == surface?.columns && params.surface_rows == surface?.rows)
        try await reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil, controls_display: display != nil))
        if display != nil { try await presence(pane) }
    }

    func detach(_ terminal: String) async throws {
        let rpc = try await request(.terminalDetach)
        #expect(rpc.params?["terminal_id"] == .string(terminal))
        try await reply(rpc, result: ThyraRPC.TerminalDetachResult(ok: true))
    }

    func list(_ panes: [ThyraRPC.Pane]) async throws {
        let rpc = try await request(.paneList)
        try await reply(rpc, result: ThyraRPC.PaneListResult(panes: panes))
    }
}

struct StageSessionTests {
    @Test func promotesAtFrameGridAndDemotesWithoutRelease() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")),
                                               options: .init(heartbeat: .seconds(1), monitorPath: false))
        let a = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        let b = try ThyraSession(descriptor: .init(kind: .thyra, target: "u", title: ""), connection: connection)
        let surface = TerminalSize(columns: 84, rows: 64)
        let grid = TerminalSize(columns: 81, rows: 30)
        let (frames, frame) = AsyncStream<TerminalSize>.makeStream()
        let (renewals, renewed) = AsyncStream<Void>.makeStream()
        let (follow, flag) = AsyncStream<Bool>.makeStream()
        async let exercise: Void = {
            await a.preparePresentation(active: true, mode: .control)
            await a.setSurface(surface)
            try await a.start(size: grid)
            await b.preparePresentation(active: true, mode: .control)
            await b.setRole(.follower)
            await b.setSurface(surface)
            await b.setFrameSizeHandler { frame.yield($0) }
            try await b.start(size: .default)
            await b.resize(.init(columns: 123, rows: 45))
            await b.focus(explicit: true)
            await b.setActive(true, mode: .view)
            await b.setActive(true, mode: .control)
            try await b.setMinimumFrameInterval(milliseconds: 100)
            await a.send(Data("x".utf8))
            for await size in frames { #expect(size == grid); break }
            #expect(await b.frameSize == grid)
            await a.setRole(.follower)
            await a.focus()
            await b.adoptRequest(size: grid)
            await b.setRole(.lead)
            await b.focus()
            await b.setFollowHandler { flag.yield($0) }
            for await following in follow where following { break }
            await b.resize(.init(columns: 95, rows: 40))
            for await _ in renewals { break }
            await a.close()
            await b.close()
        }()
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.hello()
        try await peer.list([stagePane(), stagePane("b", terminal: "u")])
        try await peer.attach("t", pane: "a", display: .take, surface: surface)
        try await peer.attach("u", pane: "b", display: nil)
        let stream = try await peer.request(.terminalStream)
        #expect(stream.params?["terminal_id"] == .string("u"))
        #expect(stream.params?["min_frame_interval_ms"] == .number(100))
        try await peer.reply(stream, result: ThyraRPC.TerminalStreamResult(ok: true))
        func sendFrame(follow: Bool) async throws {
            let value = ThyraRPC.ByteFrame(terminal_id: "u", width: grid.columns, height: grid.rows,
                                           full: true, follow: follow, bytes: "")
            try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .byteFrame(value)))
        }
        let input = try await peer.request(.terminalInput)
        #expect(input.params?["terminal_id"] == .string("t"))
        try await peer.reply(input, result: ThyraRPC.TerminalInputResult(ok: true))
        try await sendFrame(follow: false)
        try await peer.presence("b")
        // A take first hands the bridge this screen's viewport, which it skips.
        let viewport = try await peer.request(.terminalResize)
        #expect(viewport.params?["terminal_id"] == .string("u"))
        try await peer.reply(viewport, result: ThyraRPC.TerminalResizeResult(ok: true, skipped: true, reason: .follow))
        let display = try await peer.request(.terminalDisplay)
        #expect(display.params?["action"] == .string("take") && display.params?["automatic"] == .bool(true))
        #expect(display.params?["pane_id"] == .string("b"))
        let owner = ThyraRPC.CollaborationDisplayOwner(pane_id: "b", participant_id: "phone", pinned: false, since_unix_ms: 1)
        try await peer.reply(display, result: ThyraRPC.TerminalDisplayResult(display_owners: [owner]))
        let focus = try await peer.request(.terminalFocus)
        #expect(focus.params?["terminal_id"] == .string("u"))
        try await peer.reply(focus, result: ThyraRPC.TerminalFocusResult(ok: true))
        let foreign = ThyraRPC.CollaborationDisplayOwner(pane_id: "b", participant_id: "desktop", pinned: true, since_unix_ms: 2)
        try await peer.event("collaboration.display", convert(ThyraRPC.CollaborationDisplayEvent(display_owners: [foreign])))
        try await sendFrame(follow: true)
        // Presence still renews for the new lead under a foreign owner.
        try await peer.presence("b", renewal: true)
        renewed.yield()
        let release = try await peer.request(.collaborationRelease)
        #expect(release.params?["pane_id"] == .string("a"))
        try await peer.reply(release, result: ThyraRPC.CollaborationReleaseResult(released: true))
        try await peer.detach("t")
        try await peer.detach("u")
        try await exercise
    }
}

extension StageSessionTests {
    @Test @MainActor func topologyAndForeignOwnershipNeverPromoteTiles() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let source = TestServerSource(profile: .init(name: "Test", origin: URL(string: "http://127.0.0.1:\(port)")!))
        let model = ThyraWorkspaceModel(serverID: source.profile.id, source: source)
        defer { model.disconnect() }
        let lead = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: model.connection)
        let tile = try ThyraSession(descriptor: .init(kind: .thyra, target: "u", title: ""), connection: model.connection)
        let panes = [stagePane(), stagePane("b", terminal: "u"), stagePane("c", terminal: "v")]
        async let connected: Void = model.connect()
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.hello()
        try await peer.topology(Array(panes.prefix(2)))
        await connected
        await lead.preparePresentation(active: true, mode: .control)
        await tile.preparePresentation(active: true, mode: .control)
        await tile.setRole(.follower)
        async let first: Void = lead.start(size: .default)
        try await peer.attach("t", pane: "a", display: .take)
        try await first
        async let second: Void = tile.start(size: .default)
        try await peer.attach("u", pane: "b", display: nil)
        try await second

        func update(_ layout: ThyraRPC.PaneLayout, _ records: [ThyraRPC.Pane]) async throws {
            let revision = model.refreshRevision
            try await peer.event("layout.updated", convert(ThyraRPC.LayoutUpdatedEvent(layout: layout)))
            try await peer.topology(records)
            #expect(await model.awaitRefresh(after: revision))
        }
        let pair = splitLayout(ratio: 0.3)
        try await update(pair, Array(panes.prefix(2)))
        let right = pair.panes[1].rect
        let triple = ThyraRPC.PaneLayout(workspace_id: "w", tab_id: "tab", zoomed: false, area: pair.area,
            focused_pane_id: "a", panes: [
                pair.panes[0],
                .init(pane_id: "b", focused: false, rect: .init(x: 30, y: 0, width: 70, height: 50)),
                .init(pane_id: "c", focused: false, rect: .init(x: 30, y: 50, width: 70, height: 50))
            ], splits: pair.splits + [.init(id: "b-c", direction: .down, ratio: 0.5, rect: right)])
        try await update(triple, panes)
        let before = model.workspaces
        #expect(before.first?.tabs.first?.panes.count == 3)

        // Both session readers deliver follow flags. The app can scale the
        // whole stage without a passive tile claiming another display.
        let (changes, flags) = AsyncStream<Bool>.makeStream()
        await lead.setFollowHandler { flags.yield($0) }
        await tile.setFollowHandler { flags.yield($0) }
        var iterator = changes.makeAsyncIterator()
        for _ in 0..<2 { _ = await iterator.next() }
        for follow in [false, true] {
            if follow {
                let owner = ThyraRPC.CollaborationDisplayOwner(pane_id: "a", participant_id: "desktop",
                                                               pinned: false, since_unix_ms: 1)
                try await peer.event("collaboration.display", convert(ThyraRPC.CollaborationDisplayEvent(display_owners: [owner])))
            }
            for terminal in ["t", "u"] {
                let frame = ThyraRPC.ByteFrame(terminal_id: terminal, width: 80, height: 24, full: true, follow: follow, bytes: "")
                try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .byteFrame(frame)))
                #expect(await iterator.next() == follow)
            }
        }

        let survivors = Array(panes.dropFirst())
        try await peer.send(ThyraRPC.ClosedMessage(connection_id: "local",
            terminal_closed: .init(terminal_id: "t", reason: "terminal_gone", pane_id: "a")))
        try await peer.list(survivors)
        try await peer.detach("t")
        for await _ in lead.events {}
        let down = splitLayout(.down)
        let after = ThyraRPC.PaneLayout(workspace_id: "w", tab_id: "tab", zoomed: false, area: down.area,
            focused_pane_id: "c", panes: [
                .init(pane_id: "b", focused: false, rect: down.panes[0].rect),
                .init(pane_id: "c", focused: true, rect: down.panes[1].rect)
            ], splits: down.splits)
        try await update(after, survivors)
        let plan = ThyraWorkspaceModel.successor(of: "a", before: before, after: model.workspaces, layouts: model.layouts)
        guard case .sibling(let pane, let from, let to) = plan else {
            Issue.record("Missing sibling")
            return
        }
        #expect(pane.paneID == "c" && from?.minX == 0.3 && to?.minX == 0)
        // An ordered stream RPC fences reflow and explicit interaction.
        // Neither may insert display, focus or resize ahead of this marker.
        await tile.focus()
        await tile.resize(.init(columns: 120, rows: 60))
        async let throttle: Void = tile.setMinimumFrameInterval(milliseconds: 100)
        let stream = try await peer.request(.terminalStream)
        #expect(stream.params?["terminal_id"] == .string("u"))
        try await peer.reply(stream, result: ThyraRPC.TerminalStreamResult(ok: true))
        try await throttle
        async let close: Void = tile.close()
        try await peer.detach("u")
        await close
    }
}

struct PreloadTests {
    /// A preload reads one screen as a passive viewer. Opening the pane paints
    /// it before the pane attaches at this device's own size.
    @Test(arguments: [false, true]) func readsTheScreenBeforeThePaneOpens(opensMeanwhile: Bool) async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")),
                                             options: .init(monitorPath: false))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        let desk = TerminalSize(columns: 120, rows: 40), phone = TerminalSize(columns: 66, rows: 53)
        await session.preparePresentation(active: false, mode: .control, paneID: "p")
        async let started: Void = session.start(size: .default)
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.hello()
        try await started

        let (passive, attached) = AsyncStream<Void>.makeStream()
        let bridge = Task { () -> [String] in
            var trace: [String] = []
            func frame(_ text: String, _ size: TerminalSize) async throws {
                try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .byteFrame(.init(
                    terminal_id: "t", width: size.columns, height: size.rows, full: true,
                    bytes: Data(text.utf8).base64EncodedString(), frame_seq: 1))))
            }
            while true {
                let rpc = try await peer.receive(ThyraRPC.RpcRequest.self)
                switch ThyraRPC.Method(rawValue: rpc.method) {
                case .paneList:
                    try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: [stagePane("p")]))
                case .terminalAttach:
                    let params = try convert(rpc.params, to: ThyraRPC.TerminalAttachParams.self)
                    trace.append("\(params.display?.rawValue ?? "passive") \(params.cols ?? 0)x\(params.rows ?? 0)")
                    try await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil,
                        controls_display: params.display == nil ? nil : true))
                    if params.display != nil { try await frame("live", phone) }
                    else if opensMeanwhile { attached.yield() }
                    else { try await frame("ready", desk) }
                case .terminalFrameAck:
                    try await peer.reply(rpc, result: ThyraRPC.TerminalFrameAckResult(ok: true))
                case .collaborationUpdate:
                    try await peer.reply(rpc, result: ThyraRPC.CollaborationUpdateResult(snapshot: .init(
                        participants: [], pane_claims: [], display_owners: [], lease_ttl_ms: 45000)))
                case .terminalDetach:
                    trace.append("detach")
                    try await peer.reply(rpc, result: ThyraRPC.TerminalDetachResult(ok: true))
                    if trace.contains(where: { $0.hasPrefix("take") }) { return trace }
                default:
                    trace.append(rpc.method)
                }
            }
        }
        async let read = session.preload()
        if opensMeanwhile {
            for await _ in passive { break }
        } else {
            #expect(await read)
            #expect(await session.frameSize == desk)
        }
        await session.adoptRequest(size: phone)
        await session.requestRepaint()
        await session.setActive(true)
        if opensMeanwhile { #expect(await !read) }
        var painted: [String] = []
        for await event in session.events {
            guard case .output(let data) = event else { continue }
            painted.append(String(decoding: data, as: UTF8.self))
            if painted.last == "live" { break }
        }
        #expect(painted == (opensMeanwhile ? ["live"] : ["ready", "live"]))
        await session.close()
        let trace = try await bridge.value
        #expect(trace == (opensMeanwhile ? ["passive 80x24", "take 66x53", "detach"]
                                         : ["passive 80x24", "detach", "take 66x53", "detach"]))
    }
}
