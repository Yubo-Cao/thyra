import Network
import SessionKit
import SwiftUI
import XCTest
@testable import Thyra
@testable import ThyraKit

/// Relay the actual wire, preserving binary frames (and client binary ACKs).
/// Only method names and sizing/ownership parameters are observed.
final class StageBridgeTests: XCTestCase {
    private struct Call: Decodable {
        let method: String
        let params: [String: ThyraProtocol.Value]?
    }

    @MainActor func testOpensWithoutResizeAndDesktopHandoff() async throws {
        guard let port = ProcessInfo.processInfo.environment["THYRAKIT_ISOLATED_PORT"].flatMap(UInt16.init),
              ![0, 8787, 8788].contains(port) else { throw XCTSkip("Requires isolated Thyra and Herdr") }
        let origin = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)"))
        let server = try LoopbackWebSocket { _ in true }
        let local = try await server.start()
        defer { server.stop() }
        var request = try ThyraConnection.upgrade(origin: origin, cookie: nil, nonce: UUID().uuidString)
        // An uncompressed hello, so the relay can edit it below.
        var address = try XCTUnwrap(request.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) })
        address.queryItems?.removeAll { $0.name == "enc" }
        request.url = address.url
        let socket = URLSession.shared.webSocketTask(with: request)
        socket.resume()
        defer { socket.cancel() }
        var calls: [Call] = []
        let relay = Task { @MainActor in
            let peer = try await server.accept()
            defer { peer.close() }
            let incoming = Task {
                while !Task.isCancelled {
                    let data: Data
                    let opcode: NWProtocolWebSocket.Opcode
                    switch try await socket.receive() {
                    // Keep every request readable here.
                    case .string(let text):
                        data = Data(text.replacing("\"compressed_envelope\":true", with: "\"compressed_envelope\":false").utf8)
                        opcode = .text
                    case .data(let value): data = value; opcode = .binary
                    @unknown default: throw ThyraClient.Failure.unexpectedResponse
                    }
                    let message = NWConnection.ContentContext(identifier: "relay", metadata: [NWProtocolWebSocket.Metadata(opcode: opcode)])
                    peer.connection.send(content: data, contentContext: message, isComplete: true, completion: .idempotent)
                }
            }
            defer { incoming.cancel() }
            while !Task.isCancelled {
                let bytes = try await peer.bytes()
                if let call = try? JSONDecoder().decode(Call.self, from: bytes) {
                    calls.append(call)
                    try await socket.send(.string(String(decoding: bytes, as: UTF8.self)))
                } else { try await socket.send(.data(bytes)) }
            }
        }
        defer { relay.cancel() }
        let profile = ThyraServerProfile(name: "Stage", origin: URL(string: "http://127.0.0.1:\(local)")!)
        let file = URL.temporaryDirectory.appending(path: UUID().uuidString + "/settings.json")
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        let settings = SettingsStore(file: file, seed: Data(#"{"servers":[]}"#.utf8))
        XCTAssertTrue(settings.edit { $0.servers = [profile] })
        let model = AppEnvironment(settings: settings)
        model.layout = WindowLayout(width: 390, horizontal: .compact, vertical: .regular, phone: true)
        let tree = model.workspace(profile)
        await tree.connect()
        defer { tree.disconnect() }
        let title = "Split-\(UUID())"
        try await tree.createWorkspace(title: title)
        let workspace = try XCTUnwrap(tree.workspaces.first { $0.title == title })
        func wait(_ label: String, until predicate: () -> Bool) async throws {
            let deadline = ContinuousClock.now + .seconds(45)
            while !predicate() {
                if ContinuousClock.now > deadline {
                    XCTFail("Timeout: \(label), calls \(calls.map(\.method))")
                    throw ThyraClient.Failure.timedOut
                }
                try await Task.sleep(for: .milliseconds(20))
            }
        }
        do {
            let a = try XCTUnwrap(workspace.tabs.first?.panes.first)
            try await tree.splitPane(a.paneID, vertical: false)
            let b = try XCTUnwrap(tree.workspaces.first { $0.id == workspace.id }?.tabs.first?.panes.first { $0.paneID != a.paneID })
            // Mount the actual swipe neighbor before committing selection.
            let destination = try XCTUnwrap(model.destinations.first { $0.workspace.id == workspace.id })
            let preview = SessionPreview(destination, model: model)
            XCTAssertNotNil(preview.split(in: model))
            model.sceneActive = true
            let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
            let window = UIWindow(windowScene: scene)
            defer { window.isHidden = true }
            window.rootViewController = UIHostingController(rootView: NeighborPreview(model: model, preview: preview))
            window.makeKeyAndVisible()
            try await wait("two passive preview reads") {
                Set(calls.filter { $0.method == "terminal.preview_text" }.compactMap { call -> String? in
                    if case .string(let pane) = call.params?["pane_id"] { return pane }
                    return nil
                }) == [a.paneID, b.paneID]
            }
            XCTAssertTrue(model.stages.isEmpty && model.tabs.isEmpty)
            XCTAssertFalse(calls.contains { ["terminal.attach", "terminal.display", "terminal.resize"].contains($0.method) })
            window.isHidden = true
            model.showPane(a, on: profile)
            let stage = try XCTUnwrap(model.current?.stage)
            let host = UUID()
            defer { stage.present(false, from: host) }
            stage.measure(CGSize(width: 390, height: 720), cell: CGSize(width: 6, height: 12))
            stage.present(true, from: host)
            try await wait("both crops") {
                stage.members.values.allSatisfy { $0.remotePaneSize != nil }
                    && calls.contains { $0.params?["min_frame_interval_ms"] == .number(100) }
            }
            // Opening a split controls it at the grid sent with the attach.
            XCTAssertFalse(stage.follows)
            let attaches = calls.filter { $0.method == "terminal.attach" }
            XCTAssertEqual(attaches.count, 2)
            XCTAssertEqual(attaches.first?.params?["surface_cols"], .number(65))
            XCTAssertEqual(attaches.first?.params?["surface_rows"], .number(60))
            XCTAssertEqual(attaches.first?.params?["display"], .string("take"))
            XCTAssertEqual(attaches.last?.params?["preserve_size"], .bool(true))
            XCTAssertNil(attaches.last?.params?["display"])
            XCTAssertFalse(calls.contains { $0.method == "terminal.resize" })
            // Activating a sibling keeps it.
            let fitted = calls.count
            let before = stage.members.mapValues(\.remotePaneSize)
            stage.activate(b.paneID)
            try await wait("second leads") {
                !stage.follows && calls.dropFirst(fitted).contains {
                    $0.method == "terminal.focus" && $0.params?["terminal_id"] == .string(b.id)
                }
            }
            XCTAssertEqual(calls.dropFirst(fitted).filter {
                $0.method == "terminal.display" && $0.params?["action"] == .string("take")
            }.count, 1)
            XCTAssertEqual(stage.members.mapValues(\.remotePaneSize), before)
            let peer = try ThyraConnection(origin: origin)
            let desktop = try ThyraSession(descriptor: .pane(b, server: profile), connection: peer)
            await desktop.preparePresentation(active: true, mode: .control)
            try await desktop.start(size: .init(columns: 115, rows: 32))
            try await wait("whole stage follows a claim on its lead") { stage.follows }
            // An overview round trip retains local focus. The desktop only has
            // the tab open, so returning controls it again.
            stage.present(false, from: host)
            try await wait("parked") { calls.filter { $0.method == "terminal.detach" }.count >= 2 }
            let offset = calls.count
            stage.present(true, from: host)
            try await wait("rejoined") {
                calls.dropFirst(offset).filter { $0.method == "terminal.attach" }.count == 2
            }
            let returning = calls.dropFirst(offset).filter { $0.method == "terminal.attach" }
            XCTAssertEqual(returning.first?.params?["display"], .string("take"))
            XCTAssertEqual(returning.last?.params?["preserve_size"], .bool(true))
            XCTAssertEqual(stage.active, b.paneID)
            try await wait("controls on return") { !stage.follows }
            await desktop.close()
            let closing = try XCTUnwrap(stage.current)
            let closeOffset = calls.count
            try await tree.closePane(b.paneID)
            try await wait("confirmed member loss") { closing.ended }
            XCTAssertEqual(stage.members.count, 1)
            XCTAssertNil(model.current?.stage)
            XCTAssertEqual(model.current?.paneID, a.paneID)
            XCTAssertTrue(model.current?.presented == true)
            try await wait("surviving lead (last follow = \(String(describing: closing.frameFollows)))") {
                model.stages.isEmpty && model.current?.paneID == a.paneID && model.current?.controlsPane == true
            }
            let role = await model.current?.pane?.role
            XCTAssertEqual(role, .lead)
            // Emulate the settled single-pane measurement. The first take
            // must not issue an intermediate resize to the old half-grid.
            let survivor = try XCTUnwrap(model.current)
            let full = TerminalSize(columns: 65, rows: 60)
            await survivor.session.resize(full)
            // A take first hands the bridge its viewport, which moves nothing.
            let sizing = calls.dropFirst(closeOffset).filter { ["terminal.resize", "terminal.display"].contains($0.method) }
            let resizes = zip(sizing, sizing.dropFirst().map(\.method) + [""]).filter {
                $0.method == "terminal.resize" && $1 != "terminal.display"
            }.map(\.0)
            XCTAssertLessThanOrEqual(resizes.count, 1)
            for resize in resizes {
                XCTAssertEqual(resize.params?["cols"], .number(65))
                XCTAssertEqual(resize.params?["rows"], .number(60))
            }
            print("Stage closure: \(resizes.count) resize(s) to the single-pane grid")

            // Split the already running pane, then park and rejoin while
            // still controlling the tab. A fresh start cannot mask a stale request.
            let splitOffset = calls.count
            try await tree.splitPane(a.paneID, vertical: false)
            try await wait("split on a running session") { survivor.stage?.layout != nil }
            let next = try XCTUnwrap(survivor.stage)
            defer { next.present(false, from: host) }
            next.measure(CGSize(width: 390, height: 720), cell: CGSize(width: 6, height: 12))
            next.present(true, from: host)
            try await wait("new sibling streams") {
                calls.dropFirst(splitOffset).contains { $0.params?["min_frame_interval_ms"] == .number(100) }
            }
            next.present(false, from: host)
            try await wait("both tiles parked") {
                calls.dropFirst(splitOffset).filter { $0.method == "terminal.detach" }.count == 2
            }
            let joinOffset = calls.count
            next.present(true, from: host)
            try await wait("controlling join and follower ready") {
                !next.follows && calls.dropFirst(joinOffset).contains { $0.params?["min_frame_interval_ms"] == .number(100) }
            }
            let join = try XCTUnwrap(calls.dropFirst(joinOffset).first { $0.method == "terminal.attach" })
            let tile = try XCTUnwrap(next.projection?.requests[a.paneID])
            XCTAssertEqual(join.params?["display"], .string("take"))
            XCTAssertEqual(join.params?["rows"], .number(Double(tile.rows)))
            XCTAssertEqual(join.params?["cols"], .number(Double(tile.columns)))
            XCTAssertLessThan(tile.rows, full.rows)
            XCTAssertFalse(calls.dropFirst(splitOffset).contains { $0.method == "terminal.resize" })
            print("Running pane split and rejoined at \(tile.columns)x\(tile.rows) with no resize")
            model.close(stage.id)
        } catch {
            try? await tree.closeWorkspace(workspace.id)
            throw error
        }
        try await tree.closeWorkspace(workspace.id)
    }
}
