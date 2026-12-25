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
        #expect(trace == ["passive 80x24", "detach", "take 66x53", "detach"])
    }

    /// Finding #25: continuous preloads wait for the explicit `?9001[hl]`
    /// initial-paint completion marker (even across > 60 ms credit pauses) and
    /// discard incomplete replays on timeout instead of presenting truncated screens.
    @Test func continuousPreloadWaitsForModeSyncAndDiscardsIncompleteReplay() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")),
                                             options: .init(monitorPath: false))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        await session.preparePresentation(active: false, mode: .control, paneID: "p")
        async let started: Void = session.start(size: .default)
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.send(ThyraRPC.BridgeHello(
            hello: true,
            bridge_protocol_version: 2,
            default_connection_id: "local",
            participant_id: "phone",
            capabilities: .init(terminal_stream_continuous: true)
        ))
        try await started

        let bridge = Task {
            var attachCount = 0
            while true {
                let rpc = try await peer.receive(ThyraRPC.RpcRequest.self)
                switch ThyraRPC.Method(rawValue: rpc.method) {
                case .paneList:
                    try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: [stagePane("p")]))
                case .terminalAttach:
                    attachCount += 1
                    try await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil, controls_display: nil))
                    if attachCount == 1 {
                        // First preload: send chunk 1 without ?9001l, pause 120ms (> old 60ms silence), then send tail + ?9001l.
                        try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .byteFrame(.init(
                            terminal_id: "t", width: 80, height: 24, full: true,
                            bytes: Data("\u{18}\u{1b}cPART1-".utf8).base64EncodedString(), frame_seq: 1))))
                        try await Task.sleep(for: .milliseconds(120))
                        try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .byteFrame(.init(
                            terminal_id: "t", width: 80, height: 24, full: false,
                            bytes: Data("PART2\u{1b}[?9001l".utf8).base64EncodedString(), frame_seq: 2, base_seq: 1))))
                    } else {
                        // Second preload: send truncated chunk WITHOUT ?9001l and let preload time out.
                        try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .byteFrame(.init(
                            terminal_id: "t", width: 80, height: 24, full: true,
                            bytes: Data("\u{18}\u{1b}cTRUNCATED".utf8).base64EncodedString(), frame_seq: 1))))
                    }
                case .terminalFrameAck:
                    try await peer.reply(rpc, result: ThyraRPC.TerminalFrameAckResult(ok: true))
                case .terminalDetach:
                    try await peer.reply(rpc, result: ThyraRPC.TerminalDetachResult(ok: true))
                    if attachCount == 2 { return }
                default: break
                }
            }
        }

        // First preload captures BOTH chunks across the 120ms pause.
        #expect(await session.preload(timeout: .seconds(2)))
        await session.requestRepaint()
        var firstPaint = ""
        for await event in session.events {
            if case .output(let data) = event {
                firstPaint = String(decoding: data, as: UTF8.self)
                break
            }
        }
        #expect(firstPaint.contains("PART1-"))
        #expect(firstPaint.contains("PART2"))

        // Second preload times out without ?9001l, returns false, and discards truncated replay.
        #expect(await !session.preload(timeout: .milliseconds(200)))
        _ = await bridge.result
        await session.close()
    }

    /// Finding #11 & #26: post-dispatch transport failures in submitPrompt always
    /// throw PartialSubmission (preventing automatic replay), and passive preload
    /// refuses an already-attached foreground viewer atomically without detaching it.
    @Test func postDispatchDropThrowsPartialSubmissionAndPreloadRefusesActiveViewer() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")),
                                             options: .init(monitorPath: false))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        await session.preparePresentation(active: true, mode: .control, paneID: "p")
        async let started: Void = session.start(size: .default)
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.hello()
        let bridge = Task {
            while true {
                let rpc = try await peer.receive(ThyraRPC.RpcRequest.self)
                switch ThyraRPC.Method(rawValue: rpc.method) {
                case .paneList:
                    try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: [stagePane("p")]))
                case .terminalAttach:
                    try await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil, controls_display: true))
                    try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .byteFrame(.init(
                        terminal_id: "t", width: 80, height: 24, full: true,
                        bytes: Data("hi".utf8).base64EncodedString(), frame_seq: 1))))
                case .collaborationUpdate:
                    try await peer.reply(rpc, result: ThyraRPC.CollaborationUpdateResult(snapshot: .init(
                        participants: [], pane_claims: [], display_owners: [], lease_ttl_ms: 45000)))
                case .terminalFrameAck:
                    try await peer.reply(rpc, result: ThyraRPC.TerminalFrameAckResult(ok: true))
                case .paneSendInput:
                    // Drop the socket AFTER receiving the dispatched request without replying.
                    peer.close()
                    return
                default: break
                }
            }
        }
        try await started
        // Wait until the foreground session has received its first frame and is attached.
        for await event in session.events {
            if case .output = event { break }
        }
        // Passive preload from another parked session on the same connection must
        // refuse atomically without detaching the active foreground attachment.
        let parked = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        await parked.preparePresentation(active: false, mode: .control, paneID: "p")
        try await parked.start(size: .default)
        #expect(await !parked.preload(timeout: .milliseconds(250)))
        #expect(await connection.hasActiveAttachment(terminal: "t"))

        // Dropping the socket after pane.send_input reaches the wire must surface PartialSubmission.
        await #expect(throws: PartialSubmission.self) {
            try await session.submitPrompt("echo once", asPaste: false)
        }
        _ = await bridge.result
        await parked.close()
        await session.close()
    }

    /// Final review #12, #15, #16: passive preload sends follow=true & preserve_size=true,
    /// failed attach cleans up registration so later attaches succeed, and requestRepaint()
    /// mid-preload never exposes a truncated initial paint before ?9001[hl].
    @Test func passivePreloadFollowsCleansUpFailureAndNeverRepaintsTruncated() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")),
                                             options: .init(monitorPath: false))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        await session.preparePresentation(active: false, mode: .control, paneID: "p")
        async let started: Void = session.start(size: .default)
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.send(ThyraRPC.BridgeHello(
            hello: true,
            bridge_protocol_version: 2,
            default_connection_id: "local",
            participant_id: "phone",
            capabilities: .init(terminal_stream_continuous: true)
        ))
        try await started

        let bridge = Task {
            var attachCount = 0
            while true {
                let rpc = try await peer.receive(ThyraRPC.RpcRequest.self)
                switch ThyraRPC.Method(rawValue: rpc.method) {
                case .terminalAttach:
                    let params = try convert(rpc.params, to: ThyraRPC.TerminalAttachParams.self)
                    // #16: passive preload MUST attach with follow=true, preserve_size=true, display=nil.
                    #expect(params.follow == true)
                    #expect(params.preserve_size == true)
                    #expect(params.display == nil)
                    attachCount += 1
                    if attachCount == 1 {
                        // #15: fail the first attach on an otherwise healthy socket.
                        try await peer.send(ThyraRPC.RpcFailure(
                            connection_id: rpc.connection_id,
                            connection_generation: rpc.connection_generation,
                            id: rpc.id,
                            error: .init(code: "busy", message: "transient attach failure")
                        ))
                    } else {
                        try await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil, controls_display: nil))
                        // #12: send PART1- without ?9001l, pause 140ms so mid-preload requestRepaint runs, then send PART2 + ?9001l.
                        try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .byteFrame(.init(
                            terminal_id: "t", width: 80, height: 24, full: true,
                            bytes: Data("\u{18}\u{1b}cPART1-".utf8).base64EncodedString(), frame_seq: 1))))
                        try await Task.sleep(for: .milliseconds(140))
                        try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .byteFrame(.init(
                            terminal_id: "t", width: 80, height: 24, full: false,
                            bytes: Data("PART2\u{1b}[?9001l".utf8).base64EncodedString(), frame_seq: 2, base_seq: 1))))
                    }
                case .terminalFrameAck:
                    try await peer.reply(rpc, result: ThyraRPC.TerminalFrameAckResult(ok: true))
                case .terminalDetach:
                    try await peer.reply(rpc, result: ThyraRPC.TerminalDetachResult(ok: true))
                    if attachCount >= 2 { return }
                default: break
                }
            }
        }

        // #15: first preload fails cleanly without poisoning future attachments on the socket.
        #expect(await !session.preload(timeout: .seconds(1)))
        #expect(await !connection.hasActiveAttachment(terminal: "t"))

        // #12: second preload starts; call requestRepaint() during the 140ms gap after PART1-.
        let collector = Task<[String], Never> {
            var collected: [String] = []
            for await event in session.events {
                if case .output(let data) = event {
                    collected.append(String(decoding: data, as: UTF8.self))
                }
            }
            return collected
        }
        async let secondPreload = session.preload(timeout: .milliseconds(350))
        try await Task.sleep(for: .milliseconds(50))
        await session.requestRepaint()
        let ok = await secondPreload
        _ = await bridge.result
        await session.close()
        let outputs = await collector.value
        // requestRepaint mid-preload must NEVER have emitted truncated PART1-.
        #expect(outputs.isEmpty)
        #expect(ok == false || !outputs.contains { $0.contains("PART1-") && !$0.contains("PART2") })
    }

    /// Final review #2, #8, #13: reject multiline inserts without server capability,
    /// reject marker-only paste payloads before wire dispatch, and scope scrollCacheKey
    /// to runtime + terminal incarnation.
    @Test func insertGuardsAndIncarnationScrollCacheKey() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")),
                                             options: .init(monitorPath: false))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        let keyBeforeConnect = session.scrollCacheKey
        await session.preparePresentation(active: true, mode: .control, paneID: "p")
        async let started: Void = session.start(size: .default)
        let peer = try await server.accept()
        defer { peer.close() }
        // Server WITHOUT pane_send_input_paste_control capability.
        try await peer.send(ThyraRPC.BridgeHello(
            hello: true,
            bridge_protocol_version: 2,
            default_connection_id: "local",
            participant_id: "phone",
            capabilities: .init(connection_runtime_generation: true)
        ))
        let bridge = Task {
            var paneSendInputCount = 0
            while true {
                let rpc = try await peer.receive(ThyraRPC.RpcRequest.self)
                switch ThyraRPC.Method(rawValue: rpc.method) {
                case .connectionsList:
                    try await peer.reply(rpc, result: ThyraRPC.ConnectionsListResult(default_connection_id: "local", connections: [
                        .init(id: "local", label: "Test", source: "local", is_default: true,
                              state: .init(rawValue: "connected"), generation: 7)
                    ]))
                case .paneList:
                    try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: [
                        ThyraRPC.Pane(pane_id: "p", terminal_id: "t", terminal_created_ms: 1_700_000_000_000,
                                      workspace_id: "w", tab_id: "tab", focused: true, agent: "codex",
                                      agent_status: "idle", revision: 1)
                    ]))
                case .terminalAttach:
                    try await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil, controls_display: true))
                    try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", connection_generation: 7, terminal: .byteFrame(.init(
                        terminal_id: "t", width: 80, height: 24, full: true,
                        bytes: Data("ready".utf8).base64EncodedString(), frame_seq: 1))))
                case .collaborationUpdate:
                    try await peer.reply(rpc, result: ThyraRPC.CollaborationUpdateResult(snapshot: .init(
                        participants: [], pane_claims: [], display_owners: [], lease_ttl_ms: 45000)))
                case .collaborationRelease:
                    try await peer.reply(rpc, result: ThyraRPC.CollaborationReleaseResult(released: true))
                case .terminalFocus:
                    try await peer.reply(rpc, result: ThyraRPC.TerminalFocusResult(ok: true))
                case .terminalFrameAck:
                    try await peer.reply(rpc, result: ThyraRPC.TerminalFrameAckResult(ok: true))
                case .bridgePing:
                    try await peer.reply(rpc, result: ThyraRPC.BridgePingResult(ok: true))
                case .paneSendInput:
                    paneSendInputCount += 1
                    try await peer.reply(rpc, result: ThyraRPC.PaneSendInputResult(type: "ok"))
                case .terminalDetach:
                    try await peer.reply(rpc, result: ThyraRPC.TerminalDetachResult(ok: true))
                    return paneSendInputCount
                default:
                    try await peer.reply(rpc, result: ThyraRPC.BridgePingResult(ok: true))
                }
            }
        }
        try await started
        for await event in session.events {
            if case .output = event { break }
        }
        // #13: scrollCacheKey includes runtime generation and terminal_created_ms.
        let keyAfterConnect = session.scrollCacheKey
        #expect(keyAfterConnect != keyBeforeConnect)
        #expect(keyAfterConnect.contains("local#7"))
        #expect(keyAfterConnect.contains("1700000000000"))

        // #2: multiline insert fails closed without pane_send_input_paste_control capability.
        await #expect(throws: ThyraRPC.RpcError.self) {
            try await session.insertTranscript("echo 1\necho 2")
        }
        await #expect(throws: ThyraRPC.RpcError.self) {
            try await session.insertTranscript("a\u{2028}b")
        }
        // #8: marker-only paste rejected in BOTH insertTranscript and Codex submitPrompt.
        await #expect(throws: ThyraRPC.RpcError.self) {
            try await session.insertTranscript("\u{1b}[200~")
        }
        await #expect(throws: ThyraRPC.RpcError.self) {
            try await session.submitPrompt("\u{1b}[200~", asPaste: false)
        }
        await session.close()
        let wireCalls = try await bridge.value
        #expect(wireCalls == 0)
    }

    /// Round 2 New P2: a foreground follower opening during a passive preload must
    /// drain the read-only (`follow: true`) preload and open a writable (`follow: nil`)
    /// attachment so later promotion never inherits a read-only stream.
    @Test func foregroundFollowerDrainsPassivePreloadAndOpensWritableStream() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")),
                                             options: .init(monitorPath: false))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        await session.preparePresentation(active: false, mode: .control, paneID: "p")
        await session.setRole(.follower)
        async let started: Void = session.start(size: .default)
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.hello()
        try await started

        let (passiveStarted, yieldPassive) = AsyncStream<Void>.makeStream()
        let bridge = Task { () -> [(String, Bool)] in
            var trace: [(String, Bool)] = []
            while true {
                let rpc = try await peer.receive(ThyraRPC.RpcRequest.self)
                switch ThyraRPC.Method(rawValue: rpc.method) {
                case .paneList:
                    try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: [stagePane("p")]))
                case .terminalAttach:
                    let params = try convert(rpc.params, to: ThyraRPC.TerminalAttachParams.self)
                    let isPassive = params.follow == true
                    trace.append(("attach", isPassive))
                    try await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil, controls_display: nil))
                    if isPassive {
                        yieldPassive.yield()
                    } else {
                        try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .byteFrame(.init(
                            terminal_id: "t", width: 80, height: 24, full: true,
                            bytes: Data("writable".utf8).base64EncodedString(), frame_seq: 1))))
                    }
                case .terminalFrameAck:
                    try await peer.reply(rpc, result: ThyraRPC.TerminalFrameAckResult(ok: true))
                case .terminalDetach:
                    trace.append(("detach", false))
                    try await peer.reply(rpc, result: ThyraRPC.TerminalDetachResult(ok: true))
                    if trace.contains(where: { $0.0 == "attach" && $0.1 == false }) { return trace }
                default:
                    try await peer.reply(rpc, result: ThyraRPC.BridgePingResult(ok: true))
                }
            }
        }

        async let preloadResult = session.preload()
        for await _ in passiveStarted { break }
        await session.setActive(true)
        #expect(await !preloadResult)
        for await event in session.events {
            if case .output(let data) = event, String(decoding: data, as: UTF8.self) == "writable" { break }
        }
        await session.close()
        let trace = try await bridge.value
        #expect(trace.map(\.0) == ["attach", "detach", "attach", "detach"])
        #expect(trace[0].1 == true)
        #expect(trace[2].1 == false)
    }

    /// Round 2 #13: a parked session preloaded on runtime generation 7 must discard
    /// its preloaded replay if the connection drops and reconnects to generation 8
    /// while still parked.
    @Test func parkedPreloadDiscardsStaleReplayAcrossRuntimeGenerationChange() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")),
                                             options: .init(monitorPath: false))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        await session.preparePresentation(active: false, mode: .control, paneID: "p")
        async let started: Void = session.start(size: .default)
        let peer1 = try await server.accept()
        try await peer1.send(ThyraRPC.BridgeHello(
            hello: true,
            bridge_protocol_version: 2,
            default_connection_id: "local",
            participant_id: "phone",
            capabilities: .init(connection_runtime_generation: true)
        ))
        let bridge1 = Task {
            while true {
                let rpc = try await peer1.receive(ThyraRPC.RpcRequest.self)
                switch ThyraRPC.Method(rawValue: rpc.method) {
                case .connectionsList:
                    try await peer1.reply(rpc, result: ThyraRPC.ConnectionsListResult(default_connection_id: "local", connections: [
                        .init(id: "local", label: "Test", source: "local", is_default: true,
                              state: .init(rawValue: "connected"), generation: 7)
                    ]))
                case .terminalAttach:
                    try await peer1.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil, controls_display: nil))
                    try await peer1.send(ThyraRPC.FrameMessage(connection_id: "local", connection_generation: 7, terminal: .byteFrame(.init(
                        terminal_id: "t", width: 80, height: 24, full: true,
                        bytes: Data("stale-gen-7".utf8).base64EncodedString(), frame_seq: 1))))
                case .terminalFrameAck:
                    try await peer1.reply(rpc, result: ThyraRPC.TerminalFrameAckResult(ok: true))
                case .terminalDetach:
                    try await peer1.reply(rpc, result: ThyraRPC.TerminalDetachResult(ok: true))
                    return
                default:
                    try await peer1.reply(rpc, result: ThyraRPC.BridgePingResult(ok: true))
                }
            }
        }
        try await started
        #expect(await session.preload(timeout: .seconds(2)))
        try await bridge1.value
        let keyGen7 = session.scrollCacheKey
        #expect(keyGen7.contains("local#7"))

        // Drop socket 1 and accept reconnect on runtime generation 8 while session stays parked.
        peer1.close()
        let peer2 = try await server.accept()
        defer { peer2.close() }
        try await peer2.send(ThyraRPC.BridgeHello(
            hello: true,
            bridge_protocol_version: 2,
            default_connection_id: "local",
            participant_id: "phone",
            capabilities: .init(connection_runtime_generation: true)
        ))
        let bridge2 = Task {
            while !Task.isCancelled {
                guard let rpc = try? await peer2.receive(ThyraRPC.RpcRequest.self) else { return }
                switch ThyraRPC.Method(rawValue: rpc.method) {
                case .connectionsList:
                    try? await peer2.reply(rpc, result: ThyraRPC.ConnectionsListResult(default_connection_id: "local", connections: [
                        .init(id: "local", label: "Test", source: "local", is_default: true,
                              state: .init(rawValue: "connected"), generation: 8)
                    ]))
                default:
                    try? await peer2.reply(rpc, result: ThyraRPC.BridgePingResult(ok: true))
                }
            }
        }
        let deadline = ContinuousClock.now + .seconds(5)
        while !session.scrollCacheKey.contains("local#8"), .now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(session.scrollCacheKey.contains("local#8"))
        #expect(session.scrollCacheKey != keyGen7)

        // Collect events after requestRepaint(): stale gen-7 replay MUST NOT appear.
        let collector = Task { () -> Bool in
            var found = false
            for await event in session.events {
                if case .output(let data) = event, String(decoding: data, as: UTF8.self).contains("stale-gen-7") {
                    found = true
                }
            }
            return found
        }
        await session.requestRepaint()
        try await Task.sleep(for: .milliseconds(50))
        await session.close()
        bridge2.cancel()
        let replayed = await collector.value
        #expect(!replayed)
    }

    /// Round 3 P2-5: promoting a pane while its passive preload `terminal.attach`
    /// is still in flight must wait for the passive attach to settle before
    /// detaching and opening the foreground writable stream.
    @Test func foregroundPromotionWaitsForInFlightPassiveAttachBeforeDetaching() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")),
                                             options: .init(monitorPath: false))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        await session.preparePresentation(active: false, mode: .control, paneID: "p")
        await session.setRole(.follower)
        async let started: Void = session.start(size: .default)
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.hello()
        try await started

        let (passiveReceived, yieldPassiveReceived) = AsyncStream<Void>.makeStream()
        let (releasePassive, yieldReleasePassive) = AsyncStream<Void>.makeStream()
        let (detachedBeforeRelease, yieldDetachedBeforeRelease) = AsyncStream<Bool>.makeStream()
        actor ReleaseFlag {
            var released = false
            func mark() { released = true }
        }
        let passiveReleased = ReleaseFlag()
        let bridge = Task { () -> [(String, Bool)] in
            var trace: [(String, Bool)] = []
            while true {
                let rpc = try await peer.receive(ThyraRPC.RpcRequest.self)
                switch ThyraRPC.Method(rawValue: rpc.method) {
                case .paneList:
                    try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: [stagePane("p")]))
                case .terminalAttach:
                    let params = try convert(rpc.params, to: ThyraRPC.TerminalAttachParams.self)
                    let isPassive = params.follow == true
                    trace.append(("attach", isPassive))
                    if isPassive {
                        yieldPassiveReceived.yield()
                        // Hold ONLY the passive attach reply in a child task so the
                        // receive loop stays concurrent and would immediately observe
                        // any premature terminal.detach while attach is in flight.
                        Task {
                            for await _ in releasePassive { break }
                            await passiveReleased.mark()
                            try? await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil, controls_display: nil))
                        }
                    } else {
                        try await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil, controls_display: true))
                        try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .byteFrame(.init(
                            terminal_id: "t", width: 80, height: 24, full: true,
                            bytes: Data("fg-writable".utf8).base64EncodedString(), frame_seq: 1))))
                    }
                case .terminalFrameAck:
                    try await peer.reply(rpc, result: ThyraRPC.TerminalFrameAckResult(ok: true))
                case .terminalDetach:
                    if await !passiveReleased.released { yieldDetachedBeforeRelease.yield(true) }
                    trace.append(("detach", false))
                    try await peer.reply(rpc, result: ThyraRPC.TerminalDetachResult(ok: true))
                    if trace.contains(where: { $0.0 == "attach" && $0.1 == false }) { return trace }
                default:
                    try await peer.reply(rpc, result: ThyraRPC.BridgePingResult(ok: true))
                }
            }
        }

        async let preloadResult = session.preload()
        for await _ in passiveReceived { break }
        // Start foreground promotion BEFORE the passive attach reply has arrived!
        async let activate: Void = session.setActive(true)
        try await Task.sleep(for: .milliseconds(50))
        yieldReleasePassive.yield()
        await activate
        yieldDetachedBeforeRelease.finish()
        var sawEarlyDetach = false
        for await early in detachedBeforeRelease { if early { sawEarlyDetach = true } }
        #expect(!sawEarlyDetach)
        #expect(await !preloadResult)
        for await event in session.events {
            if case .output(let data) = event, String(decoding: data, as: UTF8.self) == "fg-writable" { break }
        }
        await session.close()
        let trace = try await bridge.value
        #expect(trace.map(\.0) == ["attach", "detach", "attach", "detach"])
        #expect(trace[0].1 == true)
        #expect(trace[2].1 == false)
    }

    /// Round 3 P2-6: malformed successful `pane.send_input` replies (`type != "ok"`
    /// or `ok == false`) must throw `PartialSubmission` so `CommandOutbox` enters
    /// `.partial` reconciliation and never advances subsequent queued prompts.
    @Test func malformedPaneSendInputReplyEntersPartialOutboxReconciliation() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")),
                                             options: .init(monitorPath: false))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        await session.preparePresentation(active: true, mode: .control, paneID: "p")
        async let started: Void = session.start(size: .default)
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.hello()

        struct BadReply: Encodable {
            let type: String
            let ok: Bool
        }
        let bridge = Task { () -> Int in
            var sendCount = 0
            while !Task.isCancelled {
                guard let rpc = try? await peer.receive(ThyraRPC.RpcRequest.self) else { return sendCount }
                switch ThyraRPC.Method(rawValue: rpc.method) {
                case .paneList:
                    try? await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: [stagePane("p")]))
                case .terminalAttach:
                    try? await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil, controls_display: true))
                    try? await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .byteFrame(.init(
                        terminal_id: "t", width: 80, height: 24, full: true,
                        bytes: Data("ready".utf8).base64EncodedString(), frame_seq: 1))))
                case .collaborationUpdate:
                    try? await peer.reply(rpc, result: ThyraRPC.CollaborationUpdateResult(snapshot: .init(
                        participants: [], pane_claims: [], display_owners: [], lease_ttl_ms: 45000)))
                case .collaborationRelease:
                    try? await peer.reply(rpc, result: ThyraRPC.CollaborationReleaseResult(released: true))
                case .terminalFocus:
                    try? await peer.reply(rpc, result: ThyraRPC.TerminalFocusResult(ok: true))
                case .terminalFrameAck:
                    try? await peer.reply(rpc, result: ThyraRPC.TerminalFrameAckResult(ok: true))
                case .paneSendInput:
                    sendCount += 1
                    try? await peer.reply(rpc, result: BadReply(type: "error", ok: false))
                case .terminalDetach:
                    try? await peer.reply(rpc, result: ThyraRPC.TerminalDetachResult(ok: true))
                    return sendCount
                default:
                    try? await peer.reply(rpc, result: ThyraRPC.BridgePingResult(ok: true))
                }
            }
            return sendCount
        }
        try await started
        for await event in session.events {
            if case .output = event { break }
        }

        let outbox = await MainActor.run {
            CommandOutbox { entry in
                try await session.submitPrompt(entry.text, asPaste: entry.kind == .paste)
            }
        }
        await MainActor.run {
            outbox.enqueue("first command")
            outbox.enqueue("second command")
        }
        let deadline = ContinuousClock.now + .seconds(5)
        while await MainActor.run(body: { outbox.entries.first?.state != .partial }), .now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        let states = await MainActor.run { outbox.entries.map(\.state) }
        #expect(states.count == 2)
        #expect(states[0] == .partial)
        #expect(states[1] == .queued)
        await session.close()
        let sendCount = await bridge.value
        #expect(sendCount == 1)
    }

    /// Round 5 F9 & F14:
    /// 1) `connection_changed_during_request` from `pane.send_input` maps to
    ///    `ThyraSession.PartialSubmission` on both `submitPrompt` and `insertTranscript`.
    /// 2) A failed passive preload retires cleanly via `terminal.detach` before
    ///    a subsequent foreground attach is allowed to proceed.
    @Test func connectionChangedDuringRequestMapsToPartialSubmissionAndFailedPassiveRetiresBeforeForeground() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port)")),
                                             options: .init(monitorPath: false))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: ""), connection: connection)
        await session.preparePresentation(active: false, mode: .control, paneID: "p")
        async let started: Void = session.start(size: .default)
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.hello()
        try await started

        let bridge = Task { () -> [String] in
            var trace: [String] = []
            var attachCount = 0
            while !Task.isCancelled {
                guard let rpc = try? await peer.receive(ThyraRPC.RpcRequest.self) else { return trace }
                switch ThyraRPC.Method(rawValue: rpc.method) {
                case .paneList:
                    try? await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: [stagePane("p")]))
                case .terminalAttach:
                    attachCount += 1
                    let params = try? convert(rpc.params, to: ThyraRPC.TerminalAttachParams.self)
                    let isPassive = params?.follow == true && params?.display == nil
                    trace.append(isPassive ? "attach:passive" : "attach:fg")
                    if attachCount == 1 {
                        try? await peer.send(ThyraRPC.RpcFailure(
                            connection_id: rpc.connection_id,
                            connection_generation: rpc.connection_generation,
                            id: rpc.id,
                            error: .init(code: "busy", message: "transient passive failure")
                        ))
                    } else {
                        try? await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil, controls_display: true))
                        try? await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .byteFrame(.init(
                            terminal_id: "t", width: 80, height: 24, full: true,
                            bytes: Data("fg-ready".utf8).base64EncodedString(), frame_seq: 1))))
                    }
                case .terminalDetach:
                    trace.append("detach")
                    try? await peer.reply(rpc, result: ThyraRPC.TerminalDetachResult(ok: true))
                    if attachCount >= 2 && trace.filter({ $0 == "detach" }).count >= 2 { return trace }
                case .collaborationUpdate:
                    try? await peer.reply(rpc, result: ThyraRPC.CollaborationUpdateResult(snapshot: .init(
                        participants: [], pane_claims: [], display_owners: [], lease_ttl_ms: 45000)))
                case .collaborationRelease:
                    try? await peer.reply(rpc, result: ThyraRPC.CollaborationReleaseResult(released: true))
                case .terminalFocus:
                    try? await peer.reply(rpc, result: ThyraRPC.TerminalFocusResult(ok: true))
                case .terminalFrameAck:
                    try? await peer.reply(rpc, result: ThyraRPC.TerminalFrameAckResult(ok: true))
                case .paneSendInput:
                    trace.append("send_input")
                    try? await peer.send(ThyraRPC.RpcFailure(
                        connection_id: rpc.connection_id,
                        connection_generation: rpc.connection_generation,
                        id: rpc.id,
                        error: .init(code: "connection_changed_during_request", message: "Connection changed during request")
                    ))
                default:
                    try? await peer.reply(rpc, result: ThyraRPC.BridgePingResult(ok: true))
                }
            }
            return trace
        }

        // 1. Passive preload fails and retires cleanly.
        #expect(await session.preload(timeout: .seconds(1)) == false)

        // 2. Subsequent foreground promotion awaits retiring detach before attaching.
        await session.setActive(true, mode: .control)
        for await event in session.events {
            if case .output(let data) = event, String(decoding: data, as: UTF8.self) == "fg-ready" { break }
        }

        // 3. Both `submitPrompt` and `insertTranscript` map `connection_changed_during_request`
        //    to `PartialSubmission`!
        await #expect(throws: PartialSubmission.self) {
            try await session.submitPrompt("hello", asPaste: false)
        }
        await #expect(throws: PartialSubmission.self) {
            try await session.insertTranscript("dictated")
        }

        await session.close()
        let trace = await bridge.value
        #expect(trace == ["attach:passive", "detach", "attach:fg", "send_input", "send_input", "detach"])
    }
}
