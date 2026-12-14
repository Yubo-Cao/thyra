import SessionKit
import SwiftUI
import XCTest
import TerminalKit
@testable import Thyra
@testable import ThyraKit

final class WindowGridTests: XCTestCase {
    @MainActor func testSceneKeepsDisplayUntilView() async throws {
        guard let port = ProcessInfo.processInfo.environment["THYRAKIT_ISOLATED_PORT"].flatMap(UInt16.init)
        else { throw XCTSkip("Requires a disposable loopback Thyra and herdr") }
        let file = URL.temporaryDirectory.appending(path: UUID().uuidString + "/settings.json")
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        let server = ThyraServerProfile(name: "Isolated", origin: URL(string: "http://127.0.0.1:\(port)")!)
        let store = SettingsStore(file: file, seed: Data(#"{"servers":[]}"#.utf8))
        XCTAssertTrue(store.edit { $0.servers = [server] })
        let model = AppEnvironment(settings: store)
        let tree = model.workspace(server)
        await tree.connect()
        let name = "Window-\(UUID())"
        try await tree.createWorkspace(title: name)
        let workspace = try XCTUnwrap(tree.workspaces.first { $0.title == name })
        let pane = try XCTUnwrap(workspace.tabs.first?.panes.first)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        XCTAssertEqual(scene.editingInteractionConfiguration, .none)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: NavigationStack {
            TerminalDetail(model: model, compact: false)
        })
        let connection = ThyraSessionProvider(source: model.credentials).connection(for: server.id)
        func waitForOwnership(_ expected: Bool, line: UInt = #line) async throws {
            // Include the first Metal pipeline build on a cold simulator.
            let deadline = ContinuousClock.now + .seconds(20)
            while ContinuousClock.now < deadline {
                let presence = try await connection.call(.collaborationList, ThyraRPC.CollaborationListParams(),
                    as: ThyraRPC.CollaborationListResult.self, in: connection.context())
                if (presence.snapshot.display_owners ?? []).contains(where: { $0.pane_id == pane.paneID }) == expected { return }
                try await Task.sleep(for: .milliseconds(50))
            }
            XCTFail("Timed out waiting for display ownership to become \(expected)", line: line)
            throw ThyraClient.Failure.timedOut
        }
        let observer = UUID()
        let updates = await connection.subscribe(observer, frames: true, terminal: pane.id)
        defer { Task { await connection.unsubscribe(observer) } }
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        do {
            model.open(.pane(pane, server: server))
            let tab = try XCTUnwrap(model.current)
            model.foreground(true)
            try await waitForOwnership(true)
            let initial = try await Self.waitForWidth(updates)
            model.perform("larger")
            let enlarged = try await Self.waitForWidth(updates, below: initial)
            XCTAssertLessThan(enlarged, initial)
            tab.chooseMode(.view)
            try await waitForOwnership(false)
            model.foreground(false)
            model.foreground(true)
            model.perform("smaller")
            await tab.session.send(key: .init(key: "c", modifiers: .control))
            try await waitForOwnership(false)
            tab.chooseMode(.control)
            try await waitForOwnership(true)
            model.foreground(false)
            try await waitForOwnership(true)
            model.foreground(true)
            try await waitForOwnership(true)
            model.open(.localShell)
            try await waitForOwnership(true)
            model.select(tab.id)
            try await waitForOwnership(true)
            let screen = try XCTUnwrap(tab.controller as? TerminalViewController)
            screen.focusKeyboard()
            XCTAssertTrue(screen.hasKeyboardFocus)
            let host = try XCTUnwrap(screen.parent)
            let gestures = (host.view.gestureRecognizers ?? []).compactMap { $0 as? NavigationGesture }
            XCTAssertEqual(gestures.count, 1)
            XCTAssertTrue(gestures.first?.driver === model.navigation)
            for id in ["workspacePrevious", "workspaceNext", "overview", "inspector", "home"] {
                let command = try XCTUnwrap(host.keyCommands?.first { $0.propertyList as? String == id })
                XCTAssertFalse(command.discoverabilityTitle?.isEmpty ?? true)
            }
            func firstResponder(_ view: UIView) -> UIView? {
                if view.isFirstResponder { return view }
                for child in view.subviews {
                    if let active = firstResponder(child) { return active }
                }
                return nil
            }
            let input = try XCTUnwrap(firstResponder(screen.view))
            XCTAssertEqual(input.editingInteractionConfiguration, .none)
            model.overview = true
            let deadline = ContinuousClock.now + .seconds(3)
            while !screen.inputSuspended && ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(10))
            }
            let escape = try XCTUnwrap(screen.keyCommands?.first {
                $0.input == UIKeyCommand.inputEscape && $0.modifierFlags.isEmpty
            })
            XCTAssertTrue(UIApplication.shared.sendAction(try XCTUnwrap(escape.action), to: nil, from: escape, for: nil))
            while model.overview && ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(10))
            }
            XCTAssertFalse(model.overview)
            XCTAssertTrue(input.isFirstResponder)
            try await tree.createTab(workspaceID: workspace.id)
            let other = try XCTUnwrap(tree.workspaces.first { $0.id == workspace.id }?.tabs.last?.panes.first)
            XCTAssertNotEqual(other.id, pane.id)
            // A glance, including a cancelled card expansion, cannot borrow
            // the real grid, start a viewer or take the neighboring pane.
            let subset = ThyraWorkspaceModel.Workspace(id: workspace.id, title: name, tabs: [
                .init(id: "preview", title: other.title, panes: [other])
            ])
            let destination = WorkspaceDestination(server: server, workspace: subset)
            let before = model.tabs.map(\.id)
            _ = try await tree.thumbnail(other)
            model.overview = true
            model.navigation.zoom(destination)
            XCTAssertTrue(model.switching)
            model.navigation.abort()
            model.overview = false
            XCTAssertEqual(model.tabs.map(\.id), before)
            XCTAssertTrue(model.current === tab)
            XCTAssertTrue(tab.controller === screen)
            let presence = try await connection.call(.collaborationList, ThyraRPC.CollaborationListParams(),
                as: ThyraRPC.CollaborationListResult.self, in: connection.context())
            XCTAssertFalse((presence.snapshot.display_owners ?? []).contains { $0.pane_id == other.paneID })
            model.showPane(other, on: server)
            let transient = try XCTUnwrap(model.current)
            let start = ContinuousClock.now
            while transient.controller == nil && start.duration(to: .now) < .seconds(2) {
                try await Task.sleep(for: .milliseconds(10))
            }
            XCTAssertTrue(transient.controller === screen)
            XCTAssertTrue(screen.hasKeyboardFocus)
            model.select(tab.id)
            try await Task.sleep(for: .milliseconds(450))
            XCTAssertTrue(tab.controller === screen)
            XCTAssertTrue(screen.hasKeyboardFocus)
            XCTAssertTrue(input.isFirstResponder)
            XCTAssertTrue(tab.controlsPane)
            XCTAssertFalse(transient.controlsPane)
            XCTAssertFalse(transient.awaitingControl)
            try await waitForOwnership(true)
            screen.view.endEditing(true)
            model.close(transient.id)
            model.close(tab.id)
            try await waitForOwnership(true)
        } catch {
            try? await tree.closeWorkspace(workspace.id)
            XCTFail("Window handoff failed with \(error)")
            return
        }
        try await tree.closeWorkspace(workspace.id)
    }

    private static func waitForWidth(_ updates: AsyncStream<ThyraConnection.Update>, below limit: Int = .max) async throws -> Int {
        try await withThrowingTaskGroup(of: Int.self) { group in
            group.addTask {
                for await update in updates {
                    if case .push(.frameMessage(let frame)) = update, frame.terminal.follow != true,
                       frame.terminal.width < limit { return frame.terminal.width }
                }
                throw ThyraClient.Failure.disconnected
            }
            group.addTask {
                try await Task.sleep(for: .seconds(5))
                throw ThyraClient.Failure.timedOut
            }
            defer { group.cancelAll() }
            guard let width = try await group.next() else { throw ThyraClient.Failure.disconnected }
            return width
        }
    }
}
