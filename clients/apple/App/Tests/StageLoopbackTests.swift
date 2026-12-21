#if DEBUG && targetEnvironment(simulator)
import SessionKit
import SwiftUI
import TerminalKit
import XCTest
@testable import Thyra
@testable import ThyraKit

/// A disposable bridge for the app's actual workspace, session and voice readers.
/// Keep pane IDs distinct from terminal IDs to catch misaddressed input.
@MainActor
private final class StageWire {
    var ids = ["a", "b"]
    var focus = "a"
    var ratio = 0.5
    var peer: LoopbackWebSocket.Peer?
    var calls: [ThyraRPC.RpcRequest] = []
    var error: (any Error)?
    var skipFocus = false

    func calls(_ method: ThyraRPC.Method) -> [ThyraRPC.RpcRequest] {
        calls.filter { $0.method == method.rawValue }
    }

    /// Resizes that can move a grid: leaves out the viewport a take hands
    /// the bridge first, which it records and skips.
    var gridResizes: [ThyraRPC.RpcRequest] {
        let display = [ThyraRPC.Method.terminalDisplay, .terminalResize, .terminalFocus].map(\.rawValue)
        return calls.enumerated().compactMap { index, call in
            guard call.method == ThyraRPC.Method.terminalResize.rawValue else { return nil }
            let next = calls[(index + 1)...].first { display.contains($0.method) }
            let handoff = next?.method == ThyraRPC.Method.terminalDisplay.rawValue && next?.params?["action"] == .string("take")
            return handoff ? nil : call
        }
    }

    var layout: ThyraRPC.PaneLayout {
        let area = ThyraRPC.Rect(x: 0, y: 0, width: 100, height: 100)
        var splits = [ThyraRPC.LayoutSplit(id: "top", direction: .down, ratio: ratio, rect: area)]
        let height = 100 * ratio
        let bottom = ThyraRPC.Rect(x: 0, y: height, width: 100, height: 100 - height)
        var rects = [ThyraRPC.Rect(x: 0, y: 0, width: 100, height: height), bottom]
        if ids.count == 3 {
            splits.append(.init(id: "bottom", direction: .down, ratio: 0.5, rect: bottom))
            let half = bottom.height / 2
            rects[1] = .init(x: 0, y: height, width: 100, height: half)
            rects.append(.init(x: 0, y: height + half, width: 100, height: half))
        }
        return .init(workspace_id: "w", tab_id: "tab", zoomed: false, area: area, focused_pane_id: focus,
                     panes: zip(ids, rects).map { .init(pane_id: $0, focused: $0 == focus, rect: $1) }, splits: splits)
    }

    func push(_ name: String, _ event: some Encodable) async throws {
        let peer = try XCTUnwrap(peer)
        try await peer.send(ThyraRPC.HerdrEventMsg(connection_id: "local", event: name, data: convert(event)))
    }

    func frame(_ id: String, following: Bool, rows: Int = 28) async throws {
        let peer = try XCTUnwrap(peer)
        let frame = ThyraRPC.ByteFrame(terminal_id: "t-" + id, width: 80, height: rows, full: true,
                                       follow: following, bytes: "")
        try await peer.send(ThyraRPC.FrameMessage(connection_id: "local", terminal: .byteFrame(frame)))
    }

    func close(_ id: String) async throws {
        let peer = try XCTUnwrap(peer)
        try await peer.send(ThyraRPC.ClosedMessage(connection_id: "local",
            terminal_closed: .init(terminal_id: "t-" + id, reason: "terminal_gone", pane_id: id)))
    }

    func serve(_ socket: LoopbackWebSocket) async {
        do {
            let peer = try await socket.accept()
            self.peer = peer
            defer { peer.close() }
            try await peer.send(ThyraRPC.BridgeHello(hello: true, bridge_protocol_version: 2,
                default_connection_id: "local", participant_id: "phone", capabilities: .init(remote_mic_channel: true)))
            while !Task.isCancelled {
                let data = try await peer.bytes()
                if data.first == 0 {
                    let message: String
                    if data == MicChannel.packet(5, .start) { message = #"{"type":"ready","source":"test"}"# }
                    else if data == MicChannel.packet(5, .stop) { message = #"{"type":"transcript","text":"locked"}"# }
                    else { continue }
                    try await peer.send(ThyraRPC.ControlMessage(control: .remoteMicControl(
                        .init(type: "remote_mic", channel: 5, message: message))))
                    continue
                }
                let rpc = try JSONDecoder().decode(ThyraRPC.RpcRequest.self, from: data)
                calls.append(rpc)
                switch ThyraRPC.Method(rawValue: rpc.method) {
                case .workspaceList:
                    try await peer.reply(rpc, result: ThyraRPC.WorkspaceListResult(workspaces: [
                        .init(workspace_id: "w", number: 1, label: "Work", focused: true, pane_count: ids.count,
                              tab_count: 1, active_tab_id: "tab", agent_status: "idle")
                    ]))
                case .tabList:
                    try await peer.reply(rpc, result: ThyraRPC.TabListResult(tabs: [
                        .init(tab_id: "tab", workspace_id: "w", number: 1, label: "Tab", focused: true,
                              pane_count: ids.count, agent_status: "idle")
                    ]))
                case .paneList:
                    try await peer.reply(rpc, result: ThyraRPC.PaneListResult(panes: ids.map {
                        .init(pane_id: $0, terminal_id: "t-" + $0, workspace_id: "w", tab_id: "tab",
                              focused: $0 == focus, agent_status: "idle", revision: 1)
                    }))
                case .agentList: try await peer.reply(rpc, result: ThyraRPC.AgentListResult(agents: []))
                case .paneLayout: try await peer.reply(rpc, result: ThyraRPC.PaneLayoutResult(layout: layout))
                case .terminalAttach:
                    let params = try convert(rpc.params, to: ThyraRPC.TerminalAttachParams.self)
                    try await peer.reply(rpc, result: ThyraRPC.TerminalAttachResult(ok: true, endpoint: nil,
                        controls_display: params.display != nil))
                    try await frame(try XCTUnwrap(params.pane_id), following: false)
                case .collaborationUpdate:
                    try await peer.reply(rpc, result: ThyraRPC.CollaborationUpdateResult(snapshot: .init(
                        participants: [], pane_claims: [], display_owners: [], lease_ttl_ms: 45000)))
                case .terminalDisplay:
                    let params = try convert(rpc.params, to: ThyraRPC.TerminalDisplayParams.self)
                    try await peer.reply(rpc, result: ThyraRPC.TerminalDisplayResult(display_owners: [
                        .init(pane_id: params.pane_id, participant_id: "phone", pinned: false, since_unix_ms: 1)
                    ]))
                case .terminalFocus:
                    try await peer.reply(rpc, result: ThyraRPC.TerminalFocusResult(ok: true, skipped: skipFocus))
                case .terminalRemoteMic: try await peer.reply(rpc, result: ThyraRPC.TerminalRemoteMicResult(channel: 5))
                case .paneSendInput: try await peer.reply(rpc, result: ThyraRPC.PaneSendInputResult(type: "ok"))
                case .collaborationRelease:
                    try await peer.reply(rpc, result: ThyraRPC.CollaborationReleaseResult(released: true))
                case .terminalStream, .terminalKey, .terminalDetach, .terminalResize, .terminalHostTheme:
                    try await peer.reply(rpc, result: ["ok": true])
                default: throw ThyraClient.Failure.unexpectedResponse
                }
            }
        } catch { self.error = error }
    }

    func wait(_ condition: () -> Bool, line: UInt = #line) async throws {
        let deadline = ContinuousClock.now + .seconds(8)
        while !condition() {
            guard error == nil, ContinuousClock.now < deadline else {
                XCTFail("Wire \(calls.map(\.method)), error \(String(describing: error))", line: line)
                throw ThyraClient.Failure.timedOut
            }
            try await Task.sleep(for: .milliseconds(10))
        }
    }
}

final class StageLoopbackTests: XCTestCase {
    @MainActor private func exercise(mode: ThyraVoice.Mode = .dictate,
        _ body: (StageWire, TabStage, OpenTerminal) async throws -> Void) async throws {
        let socket = try LoopbackWebSocket { _ in true }
        defer { socket.stop() }
        let port = try await socket.start()
        let wire = StageWire()
        let serving = Task { await wire.serve(socket) }
        defer { serving.cancel() }
        let file = URL.temporaryDirectory.appending(path: UUID().uuidString + "/settings.json")
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        let settings = SettingsStore(file: file, seed: Data(#"{"servers":[],"voiceInputMode":"liveStream","promptComposer":"off"}"#.utf8))
        let profile = ThyraServerProfile(name: "Stage", origin: URL(string: "http://127.0.0.1:\(port)")!)
        XCTAssertTrue(settings.edit { $0.servers = [profile] })
        let model = AppEnvironment(settings: settings)
        model.layout = .init(width: 390, horizontal: .compact, vertical: .regular, phone: true)
        let tree = model.workspace(profile)
        defer { tree.invalidateConnection() }
        try await wire.wait { tree.state == .connected }
        let pane = try XCTUnwrap(tree.workspaces.first?.tabs.first?.panes.first { $0.paneID == "a" })
        let backend = try model.registry.makeSession(for: .pane(pane, server: profile))
        let recorder = PaneRecorder(settings: settings, testSession: TestMicrophone(), mode: mode)
        let a = OpenTerminal(backend, settings: settings, recorder: recorder, paneID: "a")
        model.tabs = [a]
        model.select(a.id)
        let stage = try XCTUnwrap(a.stage)
        let host = UUID()
        defer { stage.present(false, from: host); model.close(stage.id) }
        stage.measure(.init(width: 390, height: 720), cell: .init(width: 6, height: 12))
        stage.present(true, from: host)
        try await wire.wait {
            !stage.follows && stage.members.values.allSatisfy { $0.remotePaneSize != nil }
                && wire.calls(.terminalStream).count >= 2
        }
        try await body(wire, stage, a)
    }

    @MainActor func testForeignReflowAndConfirmedLeadClosureStayPassive() async throws {
        try await exercise { wire, stage, a in
            wire.ratio = 0.4
            try await wire.push("layout.updated", ThyraRPC.LayoutUpdatedEvent(layout: wire.layout))
            // Supply the layout-only change as StageMeasurement does, with no
            // change to the workspace row or the measured container.
            try await wire.wait { stage.tree?.layout(forTab: "tab")?.splits.first?.ratio == 0.4 }
            stage.update(try XCTUnwrap(stage.tree?.layout(forTab: "tab")))
            XCTAssertEqual(stage.visible["a"]?.height, 0.4)
            wire.ids.append("c")
            try await wire.push("layout.updated", ThyraRPC.LayoutUpdatedEvent(layout: wire.layout))
            try await wire.wait { stage.visible.count == 3 && stage.members["c"]?.remotePaneSize != nil }
            let owner = ThyraRPC.CollaborationDisplayOwner(pane_id: "a", participant_id: "desktop", pinned: true, since_unix_ms: 1)
            try await wire.push("collaboration.display", ThyraRPC.CollaborationDisplayEvent(display_owners: [owner]))
            for id in wire.ids { try await wire.frame(id, following: true) }
            try await wire.wait { stage.follows && stage.members.values.allSatisfy { !$0.controlsPane && $0.frameFollows == true } }
            XCTAssertLessThan(try XCTUnwrap(stage.scale), 1)
            wire.focus = "c"
            wire.ids.removeFirst()
            try await wire.push("layout.updated", ThyraRPC.LayoutUpdatedEvent(layout: wire.layout))
            try await wire.wait { stage.tree?.layout(forTab: "tab")?.focused_pane_id == "c" }
            try await wire.close("a")
            try await wire.wait { a.ended && stage.active == "c" && stage.visible.count == 2 }
            let c = try XCTUnwrap(stage.current?.pane)
            try await wire.wait { wire.calls(.terminalStream).contains {
                $0.params?["terminal_id"] == .string("t-c") && $0.params?["min_frame_interval_ms"] == .number(0)
            } }
            try await c.setMinimumFrameInterval(milliseconds: 0)
            XCTAssertTrue(stage.follows)
            XCTAssertTrue(wire.calls(.terminalDisplay).isEmpty)
            XCTAssertTrue(wire.calls(.terminalFocus).isEmpty)
            XCTAssertTrue(wire.gridResizes.isEmpty)
            XCTAssertEqual(wire.calls(.terminalAttach).dropFirst().map { $0.params?["preserve_size"] }, [.bool(true), .bool(true)])
        }
    }

    @MainActor func testSurvivorKeepsClosureSubscriptionAndExpandedGrid() async throws {
        try await exercise { wire, stage, a in
            let survivor = try XCTUnwrap(stage.members["b"]?.pane)
            var closure: ThyraSession.Closure?
            await survivor.setClosureHandler { closure = $0 }
            try await wire.frame("b", following: false, rows: 58)
            try await wire.wait { stage.members["b"]?.remotePaneSize?.rows == 58 }
            wire.ids = ["b"]
            wire.focus = "b"
            try await wire.close("a")
            try await wire.wait { a.ended && stage.current?.stage == nil && stage.current?.controlsPane == true }
            try await survivor.setMinimumFrameInterval(milliseconds: 0)
            XCTAssertTrue(wire.gridResizes.isEmpty)
            await survivor.resize(.init(columns: 65, rows: 60))
            XCTAssertEqual(wire.gridResizes.map { $0.params?["rows"] }, [.number(60)])
            wire.ids = []
            try await wire.close("b")
            try await wire.wait { closure != nil }
            guard case .paneClosed("b", _) = closure else { return XCTFail("Lost survivor closure") }
        }
    }

    @MainActor func testSkippedFocusIsDistinctFromDisplayTake() async throws {
        try await exercise { wire, stage, _ in
            wire.skipFocus = true
            stage.activate("b")
            try await wire.wait { wire.calls(.terminalStream).count >= 4 }
            let activity = await stage.current?.pane?.displayActivity()
            XCTAssertEqual(activity?.takes, 1)
            XCTAssertEqual(activity?.focuses, 0)
            XCTAssertEqual(activity?.controls, false)
            XCTAssertEqual(wire.calls(.terminalFocus).count, 1)
        }
    }

    @MainActor func testShortcutLocksDictationAndVoiceKeyToOriginalSession() async throws {
        for mode in [ThyraVoice.Mode.dictate, .microphone] {
            try await exercise(mode: mode) { wire, stage, a in
                let controller = TerminalViewController(session: a.session)
                a.receive(.status(nil))
                a.bindMicrophoneShortcut(to: controller)
                try XCTUnwrap(controller.toggleMicrophone)()
                try await wire.wait { a.recorder.phase == .recording }
                if mode == .microphone { try await wire.wait { !wire.calls(.terminalKey).isEmpty } }
                stage.activate("b")
                let b = try XCTUnwrap(stage.current)
                b.bindMicrophoneShortcut(to: controller)
                try await wire.wait { b.controlsPane }
                XCTAssertTrue(b.voiceTarget === a)
                let activity = await b.pane?.displayActivity()
                XCTAssertEqual(activity?.focuses, 1)
                try XCTUnwrap(controller.toggleMicrophone)()
                try await wire.wait { a.recorder.phase == .idle }
                XCTAssertNil(a.recorder.error)
                XCTAssertTrue(b.voiceTarget === b)
                XCTAssertEqual(wire.calls(.terminalRemoteMic).map { $0.params?["terminal_id"] }, [.string("t-a")])
                if mode == .dictate {
                    XCTAssertEqual(wire.calls(.paneSendInput).map { $0.params?["pane_id"] }, [.string("a")])
                    XCTAssertEqual(wire.calls(.paneSendInput).first?.params?["text"], .string("locked"))
                } else {
                    let keys = wire.calls(.terminalKey)
                    XCTAssertTrue(keys.allSatisfy { $0.params?["terminal_id"] == .string("t-a") })
                    let key = try convert(try XCTUnwrap(keys.first).params, to: ThyraRPC.TerminalKeyParams.self)
                    XCTAssertEqual(key.keys.first?.fn, 12)
                }
                XCTAssertEqual(wire.calls(.terminalFocus).map { $0.params?["terminal_id"] }, [.string("t-b")])
                XCTAssertTrue(wire.gridResizes.isEmpty)
            }
        }
    }
}
#endif
