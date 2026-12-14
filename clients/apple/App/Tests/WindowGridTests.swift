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
        let glanceName = "Glance-\(UUID())"
        try await tree.createWorkspace(title: glanceName)
        let glance = try XCTUnwrap(tree.workspaces.first { $0.title == glanceName })
        let glancedPane = try XCTUnwrap(glance.tabs.first?.panes.first)
        try await tree.createWorkspace(title: name)
        let workspace = try XCTUnwrap(tree.workspaces.first { $0.title == name })
        let pane = try XCTUnwrap(workspace.tabs.first?.panes.first)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        XCTAssertEqual(scene.editingInteractionConfiguration, .none)
        let window = UIWindow(windowScene: scene)
        let regular = scene.traitCollection.horizontalSizeClass == .regular
        // Exercise a dockable landscape window even when the simulator
        // starts in portrait. The live terminal measures this same host.
        let width: CGFloat = regular ? max(1210, window.bounds.width) : window.bounds.width
        model.layout = WindowLayout(width: width, horizontal: regular ? .regular : .compact,
                                    vertical: scene.traitCollection.verticalSizeClass == .regular ? .regular : .compact,
                                    phone: scene.traitCollection.userInterfaceIdiom == .phone)
        model.sceneActive = true
        window.rootViewController = UIHostingController(rootView: TerminalLayers(model: model)
            .environment(\.windowLayout, model.layout).frame(width: width))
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
        // A previous client may still own its pane. A glance must neither
        // replace that owner nor acquire the freshly created neighbor.
        func otherOwners() async throws -> [String: String] {
            let presence = try await connection.call(.collaborationList, ThyraRPC.CollaborationListParams(),
                as: ThyraRPC.CollaborationListResult.self, in: connection.context())
            let others = (presence.snapshot.display_owners ?? []).filter { $0.pane_id != pane.paneID }
            return Dictionary(uniqueKeysWithValues: others.map { ($0.pane_id, $0.participant_id) })
        }
        let beforeGlance = try await otherOwners()
        XCTAssertNil(beforeGlance[glancedPane.paneID])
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
            let watch = UUID()
            let changes = await connection.subscribe(watch, frames: true, terminal: pane.id)
            var widths = [initial]
            let monitoring = Task { @MainActor in
                for await update in changes {
                    if case .push(.frameMessage(let frame)) = update, frame.terminal.follow != true,
                       widths.last != frame.terminal.width { widths.append(frame.terminal.width) }
                }
            }
            defer { monitoring.cancel(); Task { await connection.unsubscribe(watch) } }

            func settle() async throws {
                let deadline = ContinuousClock.now + .seconds(6)
                while model.switching, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
                XCTAssertFalse(model.switching)
                try await Task.sleep(for: .milliseconds(150))
            }
            try await settle()
            let frame = try XCTUnwrap(model.navigation.surface?.bounds)
            XCTAssertEqual(frame.width, width, accuracy: 0.5)
            if regular {
                for _ in 0..<3 {
                    model.perform("sidebar")
                    try await settle()
                    XCTAssertTrue(model.sidebarOverlay)
                    XCTAssertEqual(model.navigation.surface?.bounds, frame)
                    model.cancelSuspension()
                    try await settle()
                }
            }
            model.perform("overview")
            try await settle()
            XCTAssertTrue(model.overview)
            model.cancelSuspension()
            try await settle()
            model.perform("home")
            try await settle()
            XCTAssertFalse(model.showTerminal)
            XCTAssertEqual(model.navigation.placeholder?.bounds, frame)
            XCTAssertEqual(model.tabs.count, 1)
            try await waitForOwnership(true)
            let afterGlance = try await otherOwners()
            XCTAssertNil(afterGlance[glancedPane.paneID])
            XCTAssertEqual(afterGlance, beforeGlance)
            model.navigation.zoom(.init(server: server, workspace: workspace))
            try await settle()
            XCTAssertTrue(model.showTerminal)
            XCTAssertEqual(model.navigation.surface?.bounds, frame)
            try await waitForOwnership(true)
            XCTAssertEqual(widths, [initial])
            if model.layout.canPinSidebar {
                model.perform("sidebar")
                model.sidebarPinned = true
                try await settle()
                let docked = try await Self.waitForWidth(updates, below: initial)
                try await settle()
                XCTAssertEqual(widths, [initial, docked])
                model.sidebarShown = false
                model.sidebarPinned = false
                try await settle()
            }
            monitoring.cancel()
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
            for id in ["workspacePrevious", "workspaceNext", "overview", "inspector", "home", "sidebar"] {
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
            for action in regular ? ["sidebar", "overview"] : ["overview"] {
                let command = try XCTUnwrap(host.keyCommands?.first { $0.propertyList as? String == action })
                if action == "sidebar" {
                    XCTAssertEqual(command.input, "s")
                    XCTAssertEqual(command.modifierFlags, [.control, .command])
                }
                XCTAssertTrue(UIApplication.shared.sendAction(try XCTUnwrap(command.action), to: nil, from: command, for: nil))
                try await settle()
                XCTAssertTrue(screen.inputSuspended)
                let escape = try XCTUnwrap(screen.keyCommands?.first {
                    $0.input == UIKeyCommand.inputEscape && $0.modifierFlags.isEmpty
                })
                XCTAssertTrue(UIApplication.shared.sendAction(try XCTUnwrap(escape.action), to: nil, from: escape, for: nil))
                try await settle()
                XCTAssertFalse(model.inputSuspended)
                XCTAssertFalse(screen.inputSuspended)
                XCTAssertTrue(input.isFirstResponder)
            }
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
            try? await tree.closeWorkspace(glance.id)
            XCTFail("Window handoff failed with \(error)")
            return
        }
        try await tree.closeWorkspace(workspace.id)
        try await tree.closeWorkspace(glance.id)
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
