import Foundation
import SessionKit
import Synchronization
import Testing
@testable import ThyraKit

struct TestServerSource: ThyraServerSource {
    let profile: ThyraServerProfile
    var cookie: String?
    func server(id: UUID) async -> ThyraServerProfile? { id == profile.id ? profile : nil }
    func authCookie(serverID: UUID) async -> String? { cookie }
}

struct SessionTests {
    @Test(arguments: [true, false])
    func ordersInputAndRecoversLiveViewer(pipeline: Bool) async throws {
        let cookie = Mutex<String?>(nil)
        let server = try LoopbackWebSocket { headers in
            cookie.withLock { $0 = headers.first { $0.name.lowercased() == "cookie" }?.value }
            return true
        }
        defer { server.stop() }
        let port = try await server.start()
        let origin = try #require(URL(string: "http://127.0.0.1:\(port.rawValue)"))
        let connection = try ThyraConnection(origin: origin, cookie: "sid=test", session: URLSession(configuration: .ephemeral),
            options: .init(timeout: .seconds(3), heartbeat: .seconds(60), initialRetry: .milliseconds(10), monitorPath: false))
        let diagnostics = Mutex<[ThyraDiagnostic]>([])
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "term", title: "Shell"), connection: connection) { _, event in
            diagnostics.withLock { $0.append(event) }
        }
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                for index in 0...1 {
                    let peer = try await server.accept()
                    defer { peer.close() }
                    let hello = ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2, default_connection_id: "local",
                        participant_id: "phone", capabilities: .init(terminal_input_pipeline: pipeline,
                            terminal_input_echo: pipeline && index == 0 ? true : nil,
                            terminal_frame_ack_notify: true, terminal_stream_ansi: index == 0))
                    try await peer.send(hello)
                    var held: ThyraRPC.RpcRequest?
                    var operations: [String] = []
                    var sizes: [Int] = []
                    var wheels: [ThyraRPC.RpcRequest] = []
                    while true {
                        let request = try await peer.receive(ThyraProtocol.Request<ThyraProtocol.Value>.self)
                        if request.id == nil {
                            #expect(request.method == "terminal.frame_ack")
                            continue
                        }
                        let rpc: ThyraRPC.RpcRequest = try convert(request)
                        switch ThyraRPC.Method(rawValue: rpc.method) {
                        case .paneList:
                            try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: [
                                .init(pane_id: "pane", terminal_id: "term", workspace_id: "ws", tab_id: "tab",
                                      focused: true, agent_status: "idle", title: "Shell title", revision: 1)
                            ]))
                        case .terminalAttach:
                            let params = try convert(rpc.params, to: ThyraRPC.TerminalAttachParams.self)
                            #expect(params.terminal_id == "term" && params.pane_id == "pane")
                            #expect(params.display == .join)
                            #expect(params.cols == (index == 0 ? 80 : 120))
                            #expect(params.encoding == (index == 0 ? .ansi : nil))
                            let frame: ThyraRPC.WireFrame = index == 0
                                ? .byteFrame(.init(terminal_id: "term", width: 3, height: 1, full: true,
                                                   history: .init(revision: 1, top: 8, total: 9, cols: 3, rows: 1), bytes: "dmUx", frame_seq: 4))
                                : .rowFrame(.init(rows: ["ve2"], tail: "", terminal_id: "term", width: 3, height: 1, full: true, frame_seq: 1))
                            try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: frame))
                            try await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil, controls_display: true))
                        case .collaborationUpdate:
                            try await peer.reply(rpc, result: ThyraRPC.CollaborationUpdateResult(snapshot: .init(
                                participants: [], pane_claims: [], display_owners: [], lease_ttl_ms: 45000)))
                        case .terminalFocus:
                            try await peer.reply(rpc, result: ThyraRPC.TerminalFocusResult(ok: true))
                        case .terminalInput:
                            operations.append("text")
                            let params = try convert(rpc.params, to: ThyraRPC.TerminalInputParams.self)
                            #expect(params.data == "YWJj")
                            #expect(params.seq == (pipeline ? 1 : nil))
                            if pipeline { held = rpc }
                            else { try await peer.reply(rpc, result: ThyraRPC.TerminalInputResult(ok: true)) }
                        case .terminalKey:
                            if !wheels.isEmpty {
                                #expect(wheels.count == 3)
                                operations.append("after wheels")
                                try await peer.reply(rpc, result: ThyraRPC.TerminalKeyResult(ok: true))
                                for wheel in wheels.reversed() {
                                    try await peer.reply(wheel, result: ThyraRPC.TerminalScrollResult(ok: pipeline))
                                }
                                if pipeline {
                                    let change = ThyraRPC.PaneAgentStatusChangedEvent(pane_id: "pane", workspace_id: "ws",
                                                                                       agent_status: "working", title: "Done")
                                    try await peer.send(ThyraRPC.HerdrEventMsg(connection_id: "local", event: "pane.agent_status_changed",
                                                                              data: convert(change)))
                                }
                                continue
                            }
                            operations.append("key")
                            let params = try convert(rpc.params, to: ThyraRPC.TerminalKeyParams.self)
                            #expect(params.keys.first?.char == "/" && params.keys.first?.mods == 2)
                            #expect(operations == ["text", "key"])
                            #expect(params.seq == (pipeline ? 2 : nil))
                            // An echo is ordered with the two surrounding frames, independently of RPC replies.
                            for seq in 5...6 {
                                let frame = ThyraRPC.ByteFrame(terminal_id: "term", width: 3, height: 1, full: false,
                                    bytes: Data([UInt8(seq)]).base64EncodedString(), frame_seq: seq, base_seq: seq - 1)
                                try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .byteFrame(frame)))
                                if seq == 5 {
                                    for target in ["other", "term"] {
                                        let echo = ThyraRPC.TerminalInputEchoEvent(terminal_id: target, seq: 2)
                                        try await peer.send(ThyraRPC.HerdrEventMsg(connection_id: "local",
                                            event: "terminal.input_echo", data: convert(echo)))
                                    }
                                }
                            }
                            try await peer.reply(rpc, result: ThyraRPC.TerminalKeyResult(ok: true))
                            if let held { try await peer.reply(held, result: ThyraRPC.TerminalInputResult(ok: true)) }
                            let change = ThyraRPC.PaneAgentStatusChangedEvent(pane_id: "pane", workspace_id: "ws",
                                                                               agent_status: "working", title: "Review")
                            try await peer.send(ThyraRPC.HerdrEventMsg(connection_id: "local", event: "pane.agent_status_changed",
                                                                      data: convert(change)))
                        case .terminalResize:
                            let size = try convert(rpc.params, to: ThyraRPC.TerminalResizeParams.self)
                            sizes.append(try #require(size.cols))
                            try await peer.reply(rpc, result: ThyraRPC.TerminalResizeResult(ok: true))
                        case .terminalScroll:
                            #expect(sizes == [120])
                            let params = try convert(rpc.params, to: ThyraRPC.TerminalScrollParams.self)
                            if params.source == .wheel {
                                #expect(params.direction == .down && params.lines == (wheels.count < 2 ? 8 : 2))
                                #expect(params.column == 1 && params.row == 0)
                                wheels.append(rpc)
                                continue
                            }
                            #expect(operations.last == "after wheels")
                            #expect(params.source == .history && params.column == nil && params.row == nil)
                            #expect(params.direction == .up && params.lines == 3)
                            try await peer.reply(rpc, result: ThyraRPC.TerminalScrollResult(ok: true))
                        case .collaborationRelease:
                            try await peer.reply(rpc, result: ThyraRPC.CollaborationReleaseResult(released: true))
                        case .terminalDetach:
                            #expect(sizes.isEmpty)
                            try await peer.reply(rpc, result: ThyraRPC.TerminalDetachResult(ok: true))
                            return
                        default: throw ThyraClient.Failure.unexpectedResponse
                        }
                        if rpc.method == "terminal.scroll" { break } // close the first socket after all input
                    }
                }
            }
            group.addTask {
                await session.setActive(true)
                try await session.start(size: .default)
                let originalCookie = try #require(cookie.withLock { $0 })
                #expect(originalCookie.hasPrefix("sid=test; thyra_device="))
                let firstSeq = session.nextInputSequence()
                #expect(firstSeq == (pipeline ? 1 : nil))
                await session.send(Data("abc".utf8), seq: firstSeq)
                await session.send(key: .init(key: "/", code: "Slash", modifiers: .control), seq: session.nextInputSequence())
                var ordered: [SessionEvent] = []
                var recovered = false, first = false, sawStatus = false, onlineAgain = false, disconnected = false
                var gotPosition = false
                for await event in session.events {
                    if case .scrollPosition(let position?) = event {
                        #expect(first && position == .init(top: 8, maximum: 8))
                        gotPosition = true
                    }
                    if event == .output(Data("ve1".utf8)) { first = true }
                    if case .status(let text?) = event, text.hasPrefix("Reconnecting") { disconnected = true }
                    if event == .status(nil) {
                        sawStatus = true
                        onlineAgain = disconnected
                    }
                    if case .inputEcho = event { ordered.append(event) }
                    if event == .output(Data([5])) || event == .output(Data([6])) { ordered.append(event) }
                    if event == .title("Review") {
                        let expected: [SessionEvent] = pipeline ? [.inputEcho(2)] : []
                        #expect(ordered == [.output(Data([5]))] + expected + [.output(Data([6]))])
                        await session.resize(.init(columns: 120, rows: 40))
                        await session.scroll(lines: -18, target: .wheel(column: 1, row: 0))
                        // No wheel replies until this key is on the wire.
                        await session.send(key: .init(key: "/", code: "Slash", modifiers: .control))
                    }
                    if event == .status(ThyraClient.Failure.unexpectedResponse.localizedDescription) || event == .title("Done") {
                        await session.scroll(lines: 3)
                    }
                    if case .output(let bytes) = event, String(decoding: bytes, as: UTF8.self).contains("ve2") {
                        recovered = true
                    }
                    if recovered && onlineAgain { break }
                }
                #expect(first && recovered && sawStatus && gotPosition)
                #expect(session.nextInputSequence() == nil)
                #expect(cookie.withLock { $0 } == originalCookie)
                await session.close()
                let events = diagnostics.withLock { $0 }
                let errors = events.filter { String(describing: $0.reason) == "terminal.scroll" }
                #expect(errors.count == (pipeline ? 0 : 1))
                let loss = try #require(events.first { String(describing: $0.name) == "session.reconnecting" })
                #expect(String(describing: loss.reason) == "receive")
                #expect(loss.delay == .milliseconds(10))
                #expect(loss.failure?.domain.isEmpty == false)
                #expect(loss.failure?.description.isEmpty == false)
                #expect(events.last.map { String(describing: $0.reason) } == "local close")
            }
            group.addTask {
                try await Task.sleep(for: .seconds(15))
                throw LoopbackWebSocket.Failure.timedOut
            }
            defer { group.cancelAll() }
            try await group.next()
            try await group.next()
        }
    }
}

extension SessionTests {
    @Test func retriesStaleLinkWithNewTokenAndResolvesFileWithoutTakingControl() async throws {
        let server = try LoopbackWebSocket { _ in true }
        defer { server.stop() }
        let port = try await server.start()
        let connection = try ThyraConnection(origin: #require(URL(string: "http://127.0.0.1:\(port.rawValue)")),
            options: .init(timeout: .seconds(3), monitorPath: false))
        let session = try ThyraSession(descriptor: .init(kind: .thyra, target: "t", title: "Shell"), connection: connection)
        let host = Task {
            let peer = try await server.accept()
            defer { peer.close() }
            try await peer.send(ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2, default_connection_id: "local",
                capabilities: .init(terminal_frame_ack_notify: true)))
            func sendFrame(_ token: String, _ sequence: Int) async throws {
                let frame = ThyraRPC.RowFrame(rows: ["abc"], tail: "", terminal_id: "t", width: 3, height: 1,
                                              full: true, link_frame: token, frame_seq: sequence)
                try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .rowFrame(frame)))
            }
            var frames: [String] = []
            while true {
                let request = try await peer.receive(ThyraProtocol.Request<ThyraProtocol.Value>.self)
                if request.id == nil { continue }
                let rpc: ThyraRPC.RpcRequest = try convert(request)
                switch ThyraRPC.Method(rawValue: rpc.method) {
                case .paneList:
                    let pane = ThyraRPC.Pane(pane_id: "p", terminal_id: "t", workspace_id: "w", tab_id: "tab",
                                             focused: false, cwd: "/root", agent_status: "idle", revision: 1)
                    try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: [pane]))
                case .terminalAttach:
                    try await sendFrame("old", 1)
                    try await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil))
                case .terminalFrameAck:
                    try await peer.reply(rpc, result: ThyraRPC.TerminalFrameAckResult(ok: true))
                case .terminalLinkResolve:
                    let params: ThyraRPC.TerminalLinkResolveParams = try convert(rpc.params)
                    frames.append(params.frame)
                    if frames.count == 1 {
                        try await peer.send(ThyraRPC.RpcFailure(connection_id: "local", id: rpc.id,
                                                               error: .init(message: "Terminal link frame changed")))
                        try await sendFrame("fresh", 2)
                    } else {
                        try await peer.reply(rpc, result: ThyraRPC.TerminalLinkResolveResult(url: "https://example.invalid", regions: []))
                    }
                case .fileResolve:
                    #expect(frames == ["old", "fresh"])
                    let params: ThyraRPC.FileResolveParams = try convert(rpc.params)
                    #expect(params.paths == ["main.swift"] && params.pane_id == "p")
                    try await peer.reply(rpc, result: ThyraRPC.FileResolveResult(workspace_id: "w", checkout_path: "/root",
                        files: [.init(absolute_path: "/root/main.swift", candidate: "main.swift", path: "main.swift")]))
                case .paneAttachImage:
                    let params: ThyraRPC.PaneAttachImageParams = try convert(rpc.params)
                    #expect(params.pane_id == "p" && params.image_base64 == "AQID")
                    try await peer.reply(rpc, result: ThyraRPC.PaneAttachImageResult(path: "/tmp/test.png"))
                case .fileStat:
                    let params: ThyraRPC.FileStatParams = try convert(rpc.params)
                    #expect(params.pane_id == "p" && params.scope == nil)
                    try await peer.reply(rpc, result: ThyraRPC.FileStat(workspace_id: "w", path: params.path, absolute_path: "/root/main.swift", type: .file, size: 4, mtime_ms: 1, etag: "old", writable: true))
                case .fileWrite:
                    let params: ThyraRPC.FileWriteParams = try convert(rpc.params)
                    #expect(params.pane_id == "p" && params.expected_etag == "old" && params.content == "test")
                    if params.force == true {
                        try await peer.reply(rpc, result: ThyraRPC.SavedFile(workspace_id: "w", path: params.path, absolute_path: "/root/main.swift", type: .file, size: 4, mtime_ms: 2, etag: "new", writable: true, created: false))
                    } else {
                        try await peer.send(ThyraRPC.RpcFailure(connection_id: "local", id: rpc.id,
                            error: .init(code: "file_conflict", current_etag: "other", message: "file changed on disk")))
                    }
                case .terminalDetach:
                    try await peer.reply(rpc, result: ThyraRPC.TerminalDetachResult(ok: true))
                    return
                default:
                    Issue.record("Unexpected method \(rpc.method)")
                    throw ThyraClient.Failure.unexpectedResponse
                }
            }
        }
        try await session.start(size: .default)
        for await event in session.events {
            if case .output = event { break }
        }
        #expect(await session.resolveLink(row: 0, column: 1)?.url == "https://example.invalid")
        #expect(await session.resolveFile("main.swift") == "/root/main.swift")
        #expect(try await session.uploadImage(Data([1,2,3]), to: "p") == "/tmp/test.png")
        let files = try await WorkspaceFiles(connection: connection, scope: connection.context(), workspace: "w", currentPane: { "p" })
        let stat = try await files.stat("/root/main.swift")
        do {
            _ = try await files.write(stat.path, text: "test", etag: stat.etag, force: false)
            Issue.record("Expected a conflict")
        } catch let error as ThyraRPC.RpcError {
            #expect(error.code == "file_conflict" && error.current_etag == "other")
        }
        #expect(try await files.write(stat.path, text: "test", etag: stat.etag, force: true).etag == "new")
        await session.close()
        try await host.value
    }
}

@Test func onlyMousePressesAndWheelsCountAsInput() {
    for press in ["\u{1b}[<0;69;19M", "\u{1b}[<64;1;1M", "\u{1b}[M !!"] {
        #expect(ThyraSession.isMousePress(Data(press.utf8)))
    }
    for other in ["", "a", "\u{1b}[A", "\u{1b}[I", "\u{1b}[<0;69;19m", "\u{1b}[<35;1;1M", "\u{1b}[M#!!", "\u{1b}[?1;2c"] {
        #expect(!ThyraSession.isMousePress(Data(other.utf8)))
    }
}
