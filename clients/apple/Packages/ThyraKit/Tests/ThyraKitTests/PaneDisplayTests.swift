import Foundation
import SessionKit
import Testing
import Synchronization
@testable import ThyraKit

struct PaneDisplayTests {
    enum Outcome: CaseIterable { case quietReturn, pinned, skippedFocus, skippedResize, lostDisplay, accepted, retake, handoff, sameGrid, concurrentRelease, concurrentForeignPush }

    @Test(arguments: Outcome.allCases)
    func sizesOnlyWhilePermitted(_ outcome: Outcome) async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let origin = try #require(URL(string: "http://127.0.0.1:\(port.rawValue)"))
        let connection = try ThyraConnection(origin: origin, options: .init(timeout: .seconds(2), monitorPath: false))
        let (resizes, notify) = AsyncStream<Void>.makeStream()
        let decisions = Mutex<[String]>([])
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: "Shell"), connection: connection) { _, event in
            if String(describing: event.name) == "session.resize", let grid = event.size {
                if grid.columns == 84 { notify.yield() }
                decisions.withLock { $0.append("\(event.reason) \(grid.columns)x\(grid.rows)") }
            }
        }
        async let exercise: Void = {
            try await session.start(size: .default)
            await session.resize(.init(columns: 99, rows: 32))
            await session.setActive(true)
            await session.setActive(true)
            // Showing an attached pane only joins. Typing takes it (focusForTyping).
            await session.focus()
            await session.resize(.init(columns: 99, rows: 32, pixelWidth: 1200))
            await session.resize(.init(columns: 84, rows: 30))
            await session.resize(.init(columns: 84, rows: 30, pixelHeight: 620))
            if outcome == .quietReturn {
                await session.setActive(false)
                await session.setActive(true)
            }
            if outcome == .retake {
                await session.send(key: .init(key: "c", modifiers: .control))
            }
            if outcome == .handoff {
                let owner = ThyraRPC.CollaborationDisplayOwner(pane_id: "p", participant_id: "pad", pinned: false, since_unix_ms: 2)
                let event = ThyraRPC.CollaborationDisplayEvent(display_owners: [owner])
                await connection.observeDisplay(.herdrEventMsg(.init(connection_id: "local", event: "collaboration.display",
                                                                    data: try convert(event))))
                // A duplicate owner event must not send a second resize.
                await connection.observeDisplay(.herdrEventMsg(.init(connection_id: "local", event: "collaboration.display",
                                                                    data: try convert(event))))
                for await _ in resizes { break }
            }
            await session.setActive(false)
            await session.resize(.default)
            await session.close()
        }()
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.send(ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2, default_connection_id: "local",
                                             participant_id: "pad", capabilities: .init()))
        var trace: [String] = []
        var attaches = 0
        var taken = false
        let owner = ThyraRPC.CollaborationDisplayOwner(pane_id: "p", participant_id: "pad", pinned: false, since_unix_ms: 1)
        let pin = ThyraRPC.CollaborationDisplayOwner(pane_id: "p", participant_id: "desktop", pinned: true, since_unix_ms: 1)
        while true {
            let rpc = try await peer.receive(ThyraRPC.RpcRequest.self)
            switch ThyraRPC.Method(rawValue: rpc.method) {
            case .paneList:
                try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: [
                    .init(pane_id: "p", terminal_id: "t", workspace_id: "w", tab_id: "tab",
                          focused: true, agent_status: "idle", revision: 1)
                ]))
            case .terminalAttach:
                attaches += 1
                if attaches == 2 {
                    #expect(outcome == .quietReturn)
                    #expect(rpc.params?["display"] == .string("take"))
                    try await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil, controls_display: true))
                    continue
                }
                #expect(rpc.params?["preserve_size"] == .bool(true))
                if outcome == .sameGrid {
                    let frame = ThyraRPC.ByteFrame(terminal_id: "t", width: 99, height: 32, full: true, follow: true, bytes: "")
                    try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .byteFrame(frame)))
                }
                try await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil))
            case .collaborationUpdate:
                trace.append("presence")
                try await peer.reply(rpc, result: ThyraRPC.CollaborationUpdateResult(snapshot: .init(
                    participants: [], pane_claims: [], display_owners: outcome == .pinned ? [pin] : [], lease_ttl_ms: 45000)))
            case .terminalDisplay:
                let params = try convert(rpc.params, to: ThyraRPC.TerminalDisplayParams.self)
                #expect(params.pane_id == "p")
                #expect(params.automatic == true)
                trace.append(params.action.rawValue)
                if params.action == .take { taken = true }
                if outcome == .concurrentRelease, params.action == .take {
                    let event = ThyraRPC.CollaborationDisplayEvent(display_owners: [])
                    await connection.observeDisplay(.herdrEventMsg(.init(connection_id: "local",
                        event: "collaboration.display", data: try convert(event))))
                }
                if outcome == .concurrentForeignPush, params.action == .take {
                    // Simulate a high-latency stale broadcast from the previous
                    // owner arriving while `.take` is still in flight.
                    let event = ThyraRPC.CollaborationDisplayEvent(display_owners: [
                        ThyraRPC.CollaborationDisplayOwner(pane_id: "p", participant_id: "desktop", pinned: false, since_unix_ms: 1),
                    ])
                    await connection.observeDisplay(.herdrEventMsg(.init(connection_id: "local",
                        event: "collaboration.display", data: try convert(event))))
                }
                try await peer.reply(rpc, result: ThyraRPC.TerminalDisplayResult(display_owners: params.action == .take ? [owner] : outcome == .pinned ? [pin] : []))
            case .terminalFocus:
                trace.append("focus")
                #expect(rpc.params?["terminal_id"] == .string("t"))
                try await peer.reply(rpc, result: ThyraRPC.TerminalFocusResult(ok: true, skipped: outcome == .skippedFocus))
            case .terminalResize:
                let params = try convert(rpc.params, to: ThyraRPC.TerminalResizeParams.self)
                trace.append("\(params.cols ?? 0)x\(params.rows ?? 0)")
                if [.lostDisplay, .handoff, .retake].contains(outcome), params.cols == 99, taken {
                    try await peer.send(ThyraRPC.HerdrEventMsg(connection_id: "local", event: "collaboration.display",
                        data: convert(ThyraRPC.CollaborationDisplayEvent(display_owners: [pin]))))
                }
                try await peer.reply(rpc, result: ThyraRPC.TerminalResizeResult(ok: true, skipped: outcome == .skippedResize,
                    reason: outcome == .skippedResize ? .follow : nil))
            case .terminalKey:
                trace.append("key")
                try await peer.reply(rpc, result: ThyraRPC.TerminalKeyResult(ok: true))
            case .collaborationRelease:
                try await peer.reply(rpc, result: ThyraRPC.CollaborationReleaseResult(released: true))
            case .terminalDetach:
                try await peer.reply(rpc, result: ThyraRPC.TerminalDetachResult(ok: true))
                if outcome == .quietReturn, attaches == 1 { continue }
                try await exercise
                var expected = ["presence", "join", "presence"]
                if outcome != .pinned {
                    // A take first hands the bridge this screen's viewport.
                    expected += ["99x32", "take", "focus"]
                    if outcome != .skippedFocus && outcome != .sameGrid { expected.append("99x32") }
                    if outcome == .retake { expected += ["presence", "84x30", "take", "focus"] }
                    if [.accepted, .retake, .handoff, .sameGrid, .concurrentRelease, .concurrentForeignPush, .quietReturn].contains(outcome) {
                        expected.append("84x30")
                    }
                    if outcome == .quietReturn { expected.append("presence") }
                    if outcome == .retake { expected.append("key") }
                } else { expected.append("join") }
                #expect(trace == expected)
                let logged = decisions.withLock { $0 }
                switch outcome {
                case .sameGrid: #expect(logged == ["following 99x32", "applied 84x30"])
                case .pinned: #expect(logged == ["pinned 99x32", "pinned 99x32"])
                case .skippedFocus: #expect(logged == ["following 99x32", "focus skipped 99x32"])
                case .skippedResize: #expect(logged == ["following 99x32", "follow 99x32"])
                case .lostDisplay: #expect(logged == ["following 99x32", "applied 99x32"])
                case .accepted, .retake, .handoff, .concurrentRelease, .concurrentForeignPush, .quietReturn:
                    #expect(logged == ["following 99x32", "applied 99x32", "applied 84x30"])
                }
                return
            default: throw ThyraClient.Failure.unexpectedResponse
            }
        }
    }
}

extension PaneDisplayTests {
    @Test func viewAllowsTypingWithoutClaimingTheGrid() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let origin = try #require(URL(string: "http://127.0.0.1:\(port.rawValue)"))
        let connection = try ThyraConnection(origin: origin, options: .init(timeout: .seconds(2), monitorPath: false))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: "Shell"), connection: connection)
        async let exercise: Void = {
            let light = ThyraRPC.HostTheme(appearance: .light, foreground: "#24292f", background: "#ffffff",
                                           palette: Array(repeating: "#123456", count: 16))
            await session.setViewerTheme(light)
            await session.setActive(true, mode: .view)
            try await session.start(size: .default)
            await session.setViewerTheme(light)
            await session.setViewerTheme(.init(appearance: .dark, foreground: "#d4d8df", background: "#0e1014"))
            await session.focus()
            await session.resize(.init(columns: 42, rows: 16))
            await session.send(Data("ok".utf8))
            await session.send(key: .init(key: "Enter"))
            await session.close()
        }()
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.send(ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2, default_connection_id: "local",
                                                 participant_id: "phone", capabilities: .init()))
        var methods: [String] = []
        while true {
            let request = try await peer.receive(ThyraRPC.RpcRequest.self)
            methods.append(request.method)
            switch ThyraRPC.Method(rawValue: request.method) {
            case .paneList:
                try await peer.reply(request, result: ThyraRPC.PaneListResult(panes: [
                    .init(pane_id: "p", terminal_id: "t", workspace_id: "w", tab_id: "tab",
                          focused: true, agent_status: "idle", revision: 1)
                ]))
            case .terminalAttach:
                #expect(request.params?["preserve_size"] == .bool(true))
                try await peer.reply(request, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil))
            case .terminalHostTheme:
                let theme = try convert(request.params, to: ThyraRPC.HostTheme.self)
                if methods.contains("terminal.attach") {
                    #expect(theme.appearance == .dark)
                    #expect(theme.background == "#0e1014")
                } else {
                    #expect(theme.appearance == .light)
                    #expect(theme.palette == Array(repeating: "#123456", count: 16))
                }
                try await peer.reply(request, result: ThyraRPC.TerminalHostThemeResult(ok: true))
            case .terminalInput:
                #expect(request.params?["data"] == .string("b2s="))
                try await peer.reply(request, result: ThyraRPC.TerminalInputResult(ok: true))
            case .terminalKey:
                let params = try convert(request.params, to: ThyraRPC.TerminalKeyParams.self)
                #expect(params.keys.first?.key == .enter)
                try await peer.reply(request, result: ThyraRPC.TerminalKeyResult(ok: true))
            case .collaborationRelease:
                try await peer.reply(request, result: ThyraRPC.CollaborationReleaseResult(released: true))
            case .terminalDetach:
                try await peer.reply(request, result: ThyraRPC.TerminalDetachResult(ok: true))
                try await exercise
                #expect(methods == ["pane.list", "terminal.host_theme", "terminal.attach", "terminal.host_theme",
                                    "terminal.input", "terminal.key",
                                    "collaboration.release", "terminal.detach"])
                return
            default: throw ThyraClient.Failure.unexpectedResponse
            }
        }
    }
}

extension PaneDisplayTests {
    @Test(arguments: [true, false])
    func atomicOpenAndReturn(granted: Bool) async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let origin = try #require(URL(string: "http://127.0.0.1:\(port.rawValue)"))
        let connection = try ThyraConnection(origin: origin, options: .init(timeout: .seconds(2), monitorPath: false))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: "Shell"), connection: connection)
        let grid = TerminalSize(columns: 82, rows: 67)
        async let exercise: Void = {
            await session.preparePresentation(active: true, mode: .control)
            try await session.start(size: grid)
            await session.resize(.init(columns: 82, rows: 67, pixelHeight: 800))
            await session.setActive(false)
            await session.setActive(true)
            await session.resize(.init(columns: 82, rows: 37))
            await session.resize(.init(columns: 82, rows: 37, pixelWidth: 390))
            await session.setActive(true, mode: .view)
            await session.close()
        }()
        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.send(ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2, default_connection_id: "local",
                                                participant_id: "phone", capabilities: .init()))
        var trace: [String] = []
        var detaches = 0
        while detaches < 3 {
            let rpc = try await peer.receive(ThyraRPC.RpcRequest.self)
            switch ThyraRPC.Method(rawValue: rpc.method) {
            case .paneList:
                try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: [
                    .init(pane_id: "p", terminal_id: "t", workspace_id: "w", tab_id: "a",
                          focused: true, agent_status: "idle", revision: 1)
                ]))
            case .terminalAttach:
                let params = try convert(rpc.params, to: ThyraRPC.TerminalAttachParams.self)
                trace.append(params.display?.rawValue ?? "view")
                if detaches < 2 {
                    #expect(params.cols == 82 && params.rows == 67 && params.preserve_size == false)
                    let frame = ThyraRPC.ByteFrame(terminal_id: "t", width: granted ? 82 : 219, height: granted ? 67 : 51,
                                                   full: true, follow: !granted, bytes: "eA==")
                    try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .byteFrame(frame)))
                } else { #expect(params.preserve_size == true) }
                try await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil,
                                                                              controls_display: detaches < 2 ? granted : nil))
            case .collaborationUpdate:
                try await peer.reply(rpc, result: ThyraRPC.CollaborationUpdateResult(snapshot: .init(
                    participants: [], pane_claims: [], display_owners: [], lease_ttl_ms: 45000)))
            case .terminalResize:
                let params = try convert(rpc.params, to: ThyraRPC.TerminalResizeParams.self)
                trace.append("\(params.cols ?? 0)x\(params.rows ?? 0)")
                try await peer.reply(rpc, result: ThyraRPC.TerminalResizeResult(ok: true))
            case .terminalDisplay:
                let params = try convert(rpc.params, to: ThyraRPC.TerminalDisplayParams.self)
                #expect(params.action == .release && params.automatic == nil)
                trace.append("release")
                try await peer.reply(rpc, result: ThyraRPC.TerminalDisplayResult(display_owners: []))
            case .terminalDetach:
                trace.append("detach")
                detaches += 1
                try await peer.reply(rpc, result: ThyraRPC.TerminalDetachResult(ok: true))
            default: throw ThyraClient.Failure.unexpectedResponse
            }
        }
        try await exercise
        let resize = granted ? ["82x37"] : []
        // Opening and returning both ask for control.
        #expect(trace == ["take", "detach", "take"] + resize + ["release", "detach", "view", "detach"])
    }

    @Test func onlyAPersonOpeningThePaneTakesItFromAnotherClient() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let origin = try #require(URL(string: "http://127.0.0.1:\(port.rawValue)"))
        let connection = try ThyraConnection(origin: origin, options: .init(timeout: .seconds(3), initialRetry: .milliseconds(10),
                                                                          monitorPath: false))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: "Shell"), connection: connection)
        let (changes, controls) = AsyncStream<Bool>.makeStream()
        await session.setControlHandler { controls.yield($0) }
        var controlled = changes.makeAsyncIterator()
        #expect(await controlled.next() == false)
        func owner(_ id: String) -> ThyraRPC.CollaborationDisplayOwner {
            .init(pane_id: "p", participant_id: id, pinned: false, since_unix_ms: 1)
        }
        func attach(_ peer: LoopbackWebSocket.Peer, _ display: ThyraRPC.TerminalAttachParamsDisplay, grant: Bool,
                    owners: [ThyraRPC.CollaborationDisplayOwner]) async throws {
            let rpc = try await peer.request(.terminalAttach)
            #expect(rpc.params?["display"] == .string(display.rawValue))
            try await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil, controls_display: grant))
            try await presence(peer, owners)
        }
        func presence(_ peer: LoopbackWebSocket.Peer, _ owners: [ThyraRPC.CollaborationDisplayOwner]) async throws {
            let rpc = try await peer.request(.collaborationUpdate)
            try await peer.reply(rpc, result: ThyraRPC.CollaborationUpdateResult(snapshot: .init(
                participants: [], pane_claims: [], display_owners: owners, lease_ttl_ms: 45000)))
        }
        await session.preparePresentation(active: true, mode: .control)
        async let started: Void = session.start(size: .default)
        let first = try await server.accept()
        try await first.hello()
        try await first.list([stagePane("p")])
        try await attach(first, .take, grant: true, owners: [owner("phone")])
        try await started
        #expect(await controlled.next() == true)

        // Much later the bridge restarts. Reconnecting alone only joins, but
        // nobody holds the pane now, so this session resumes control.
        await session.endOpening()
        first.close()
        let second = try await server.accept()
        defer { second.close() }
        try await second.hello()
        try await second.list([stagePane("p")])
        #expect(await controlled.next() == false)
        try await attach(second, .join, grant: false, owners: [])
        try await presence(second, [])
        let resize = try await second.request(.terminalResize)
        try await second.reply(resize, result: ThyraRPC.TerminalResizeResult(ok: true, skipped: true))
        let take = try await second.request(.terminalDisplay)
        #expect(take.params?["action"] == .string("take"))
        try await second.reply(take, result: ThyraRPC.TerminalDisplayResult(display_owners: [owner("phone")]))
        let focus = try await second.request(.terminalFocus)
        try await second.reply(focus, result: ThyraRPC.TerminalFocusResult(ok: true))
        #expect(await controlled.next() == true)
        let refit = try await second.request(.terminalResize)
        try await second.reply(refit, result: ThyraRPC.TerminalResizeResult(ok: true))

        // A desktop takes it, and later the person brings the app back.
        try await second.event("collaboration.display", convert(ThyraRPC.CollaborationDisplayEvent(display_owners: [owner("desktop")])))
        #expect(await controlled.next() == false)
        async let reopened: Void = session.reopen()
        try await second.detach("t")
        try await attach(second, .take, grant: true, owners: [owner("phone")])
        await reopened
        #expect(await controlled.next() == true)
        async let closed: Void = session.close()
        try await second.detach("t")
        await closed
    }

    @Test func explicitTakeOverridesInFlightJoinAndReportsPinnedPeer() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let origin = try #require(URL(string: "http://127.0.0.1:\(port.rawValue)"))
        let connection = try ThyraConnection(origin: origin, options: .init(timeout: .seconds(2), monitorPath: false))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: "Shell"), connection: connection)
        let grid = TerminalSize(columns: 120, rows: 40)
        final class Box: @unchecked Sendable {
            var pinnedEvents: [Bool] = []
            var controlEvents: [Bool] = []
        }
        let box = Box()
        await session.setPinnedHandler { box.pinnedEvents.append($0) }
        await session.setControlHandler { box.controlEvents.append($0) }

        let (joinSent, joinReady) = AsyncStream.makeStream(of: Void.self)
        async let exercise: Void = {
            await session.preparePresentation(active: true, mode: .control)
            try await session.start(size: grid)
            // Park and return, then trigger an explicit Take control while
            // that attach is still in flight on the wire.
            await session.setActive(false)
            async let rejoin: Void = session.setActive(true)
            for await _ in joinSent { break }
            await session.focus(explicit: true)
            await rejoin
            await session.close()
        }()

        let peer = try await server.accept()
        defer { peer.close() }
        try await peer.send(ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2, default_connection_id: "local",
                                                participant_id: "ipad", capabilities: .init()))
        let desktopPin = ThyraRPC.CollaborationDisplayOwner(pane_id: "p", participant_id: "desktop", pinned: true, since_unix_ms: 1)
        let ipadOwner = ThyraRPC.CollaborationDisplayOwner(pane_id: "p", participant_id: "ipad", pinned: false, since_unix_ms: 2)
        var attaches = 0
        var sawExplicitTake = false
        var detaches = 0
        while detaches < 2 {
            let rpc = try await peer.receive(ThyraRPC.RpcRequest.self)
            switch ThyraRPC.Method(rawValue: rpc.method) {
            case .paneList:
                try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: [
                    .init(pane_id: "p", terminal_id: "t", workspace_id: "w", tab_id: "a",
                          focused: true, agent_status: "idle", revision: 1)
                ]))
            case .terminalAttach:
                attaches += 1
                let params = try convert(rpc.params, to: ThyraRPC.TerminalAttachParams.self)
                if attaches == 1 {
                    try await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil, controls_display: false))
                    try await peer.send(ThyraRPC.HerdrEventMsg(
                        connection_id: "local", event: "collaboration.display",
                        data: try convert(ThyraRPC.CollaborationDisplayEvent(display_owners: [desktopPin]))
                    ))
                } else {
                    #expect(params.display == .take)
                    joinReady.yield()
                    joinReady.finish()
                    try await Task.sleep(for: .milliseconds(40))
                    try await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil, controls_display: false))
                }
            case .collaborationUpdate:
                try await peer.reply(rpc, result: ThyraRPC.CollaborationUpdateResult(snapshot: .init(
                    participants: [], pane_claims: [], display_owners: [desktopPin], lease_ttl_ms: 45000)))
            case .terminalDisplay:
                let params = try convert(rpc.params, to: ThyraRPC.TerminalDisplayParams.self)
                if params.action == .take && params.automatic == nil {
                    sawExplicitTake = true
                    try await peer.reply(rpc, result: ThyraRPC.TerminalDisplayResult(display_owners: [ipadOwner]))
                } else {
                    try await peer.reply(rpc, result: ThyraRPC.TerminalDisplayResult(display_owners: []))
                }
            case .terminalFocus:
                try await peer.reply(rpc, result: ThyraRPC.TerminalFocusResult(ok: true))
            case .terminalResize:
                try await peer.reply(rpc, result: ThyraRPC.TerminalResizeResult(ok: true))
            case .terminalDetach:
                detaches += 1
                try await peer.reply(rpc, result: ThyraRPC.TerminalDetachResult(ok: true))
            default: throw ThyraClient.Failure.unexpectedResponse
            }
        }
        try await exercise
        #expect(sawExplicitTake)
        #expect(box.pinnedEvents.contains(true))
        #expect(box.pinnedEvents.last == false)
        #expect(box.controlEvents.contains(true))
    }
}

private extension ThyraSession {
    func endOpening() { openingUntil = nil }
}
