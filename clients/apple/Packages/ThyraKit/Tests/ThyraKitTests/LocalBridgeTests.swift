import Foundation
import SessionKit
import Testing
@testable import ThyraKit

/// Set THYRAKIT_ISOLATED_PORT to a disposable bridge listening on loopback.
// Workspace creation changes the focused Herdr surface on this shared fixture.
@Suite(.serialized) struct LocalBridgeTests {
    @Test(.enabled(if: ProcessInfo.processInfo.environment["THYRAKIT_ISOLATED_PORT"] != nil))
    @MainActor func workspaceAndTerminalRoundTrip() async throws {
        let port = try #require(ProcessInfo.processInfo.environment["THYRAKIT_ISOLATED_PORT"].flatMap(UInt16.init))
        let origin = try #require(URL(string: "http://127.0.0.1:\(port)"))
        let source = TestServerSource(profile: .init(name: "Loopback", origin: origin))
        let provider = ThyraSessionProvider(source: source)
        let serverID = source.profile.id
        let model = ThyraWorkspaceModel(serverID: serverID, source: source)
        await model.connect()
        defer { model.disconnect() }
        try #require(model.state == .connected)
        let name = "ThyraKit-\(UUID())"
        try await model.createWorkspace(title: name)
        let workspace = try #require(model.workspaces.first(where: { $0.title == name }))
        do {
            try await model.createTab(workspaceID: workspace.id)
            let tab = try #require(model.workspaces.first(where: { $0.id == workspace.id })?.tabs.last)
            let initial = try #require(tab.panes.first)
            try await model.splitPane(initial.id, vertical: true)
            try await model.renamePane(initial.id, title: "Keyboard test")
            // A mutation outside the model must reach the sidebar through push invalidation.
            let connection = provider.connection(for: serverID)
            let scope = try await connection.context()
            _ = try await connection.call(.workspaceRename, ThyraRPC.WorkspaceRenameParams(workspace_id: workspace.id, label: "Pushed title"),
                                          as: ThyraRPC.WorkspaceRenameResult.self, in: scope)
            let deadline = ContinuousClock.now + .seconds(6)
            while !model.workspaces.contains(where: { $0.id == workspace.id && $0.title == "Pushed title" }) {
                if ContinuousClock.now >= deadline { throw ThyraClient.Failure.timedOut }
                try await Task.sleep(for: .milliseconds(30))
            }
            try await model.zoomPane(initial.id)
            try await model.focusPane(initial.id)
            let session = try provider.makeSession(for: .init(kind: .thyra, profileID: serverID, target: initial.id, title: name))
            do {
                try await session.start(size: .init(columns: 80, rows: 24))
                let second = try provider.makeSession(for: session.descriptor)
                try await second.start(size: .default)
                let status = try await provider.connection(for: serverID).call(.bridgeStatus, ThyraRPC.BridgeStatusParams(),
                                                                               as: ThyraRPC.BridgeStatusResult.self)
                #expect(status.terminals.first { $0.terminal_id == initial.id }?.viewers == 1)
                await second.close()
                // The marker is absent from the typed command. Only shell execution produces it.
                await session.send(Data("printf '%s%s\\n' THYRAKIT_ VERIFIED".utf8))
                await session.send(key: .init(key: "Enter"))
                try await withThrowingTaskGroup(of: Void.self) { group in
                    group.addTask {
                        for await event in session.events {
                            if case .output(let data) = event, String(decoding: data, as: UTF8.self).contains("THYRAKIT_VERIFIED") { return }
                        }
                        throw ThyraClient.Failure.disconnected
                    }
                    group.addTask {
                        try await Task.sleep(for: .seconds(12))
                        throw ThyraClient.Failure.timedOut
                    }
                    defer { group.cancelAll() }
                    try await group.next()
                }
                await session.close()
            } catch { await session.close(); throw error }
            try await model.closePane(initial.id)
            try await model.renameWorkspace(workspace.id, title: name + "-done")
        } catch {
            try? await model.closeWorkspace(workspace.id)
            throw error
        }
        try await model.closeWorkspace(workspace.id)
        #expect(!model.workspaces.contains { $0.id == workspace.id })
    }
}

extension LocalBridgeTests {
    @Test(.enabled(if: ProcessInfo.processInfo.environment["THYRAKIT_ISOLATED_PORT"] != nil))
    @MainActor func keepsGridUntilDesktopActivity() async throws {
        let port = try #require(ProcessInfo.processInfo.environment["THYRAKIT_ISOLATED_PORT"].flatMap(UInt16.init))
        let origin = try #require(URL(string: "http://127.0.0.1:\(port)"))
        let source = TestServerSource(profile: .init(name: "Loopback", origin: origin))
        let model = ThyraWorkspaceModel(serverID: source.profile.id, source: source)
        await model.connect()
        defer { model.disconnect() }
        let name = "Grid-\(UUID())"
        try await model.createWorkspace(title: name)
        let workspace = try #require(model.workspaces.first { $0.title == name })
        let desktop = try ThyraConnection(origin: origin)
        do {
            let pane = try #require(workspace.tabs.first?.panes.first)
            try await desktop.connect()
            let scope = try await desktop.context()
            let frames = await desktop.subscribe(UUID(), frames: true, terminal: pane.id)
            _ = try await desktop.call(.terminalAttach, ThyraRPC.TerminalAttachParams(
                terminal_id: pane.id, pane_id: pane.paneID, cols: 240, rows: 62),
                as: ThyraRPC.TerminalAttachResult.self, in: scope)
            let tablet = ThyraSessionProvider(source: source).connection(for: source.profile.id)
            let session = try ThyraSession(descriptor: .init(kind: .thyra, target: pane.id, title: name), connection: tablet)
            try await session.start(size: .default)
            await session.resize(.init(columns: 96, rows: 36))
            await session.setActive(true)
            try await Self.waitForFrame(frames, width: 96, following: true)
            await session.resize(.init(columns: 73, rows: 26))
            try await Self.waitForFrame(frames, width: 73, following: true)
            // The second scene shares the socket. Closing it must leave the
            // grid alone until the first scene is actively used again.
            let second = try ThyraSession(descriptor: session.descriptor, connection: tablet)
            await second.setActive(true)
            try await second.start(size: .init(columns: 88, rows: 32))
            try await Self.waitForFrame(frames, width: 88, following: true)
            await session.resize(.init(columns: 74, rows: 28))
            await second.close()
            #expect(await tablet.lastDisplayWidth(pane.id) == 88)
            await session.focus()
            try await Self.waitForFrame(frames, width: 74, following: true)
            await session.send(Data(" ".utf8))
            await session.setActive(false)
            let reply = try await desktop.call(.terminalResize, ThyraRPC.TerminalResizeParams(
                cols: 240, rows: 62, terminal_id: pane.id), as: ThyraRPC.TerminalResizeResult.self, in: scope)
            #expect(reply.skipped == true)
            // Run the desktop viewport through the same client state machine
            // so it has to refit on handoff without a manual focus or resize.
            let other = try ThyraSession(descriptor: session.descriptor, connection: desktop)
            await other.setActive(true)
            try await other.start(size: .init(columns: 240, rows: 62))
            try await Self.waitForFrame(frames, width: 240, following: false)
            let snapshot = try await desktop.call(.collaborationList, ThyraRPC.CollaborationListParams(),
                as: ThyraRPC.CollaborationListResult.self, in: scope)
            let owner = try #require(snapshot.snapshot.display_owners?.first { $0.pane_id == pane.paneID })
            await session.setActive(true, mode: .view)
            await session.resize(.init(columns: 52, rows: 19))
            await session.focus()
            await session.send(Data(" ".utf8))
            await session.send(key: .init(key: "c", modifiers: .control))
            let presence = try await desktop.call(.collaborationList, ThyraRPC.CollaborationListParams(),
                as: ThyraRPC.CollaborationListResult.self, in: scope)
            #expect(presence.snapshot.display_owners?.first { $0.pane_id == pane.paneID }?.participant_id == owner.participant_id)
            try await Self.waitForFrame(frames, width: 240, following: false)
            await session.setActive(true, mode: .control)
            try await Self.waitForFrame(frames, width: 52, following: true)
            await session.setActive(true, mode: .view)
            try await Self.waitForFrame(frames, width: 240, following: false)
            await other.close()
            await session.close()
        } catch {
            await desktop.close()
            try? await model.closeWorkspace(workspace.id)
            throw error
        }
        await desktop.close()
        try await model.closeWorkspace(workspace.id)
    }

    /// Reading a pane ahead of its opening must not size it, even once.
    @Test(.enabled(if: ProcessInfo.processInfo.environment["THYRAKIT_ISOLATED_PORT"] != nil))
    @MainActor func preloadLeavesTheGridAlone() async throws {
        let port = try #require(ProcessInfo.processInfo.environment["THYRAKIT_ISOLATED_PORT"].flatMap(UInt16.init))
        let origin = try #require(URL(string: "http://127.0.0.1:\(port)"))
        let source = TestServerSource(profile: .init(name: "Loopback", origin: origin))
        let model = ThyraWorkspaceModel(serverID: source.profile.id, source: source)
        await model.connect()
        defer { model.disconnect() }
        let name = "Preload-\(UUID())"
        try await model.createWorkspace(title: name)
        let workspace = try #require(model.workspaces.first { $0.title == name })
        let desktop = try ThyraConnection(origin: origin), phone = try ThyraConnection(origin: origin)
        do {
            let pane = try #require(workspace.tabs.first?.panes.first)
            try await desktop.connect()
            let scope = try await desktop.context()
            let frames = await desktop.subscribe(UUID(), frames: true, terminal: pane.id)
            _ = try await desktop.call(.terminalAttach, ThyraRPC.TerminalAttachParams(
                terminal_id: pane.id, pane_id: pane.paneID, cols: 120, rows: 40),
                as: ThyraRPC.TerminalAttachResult.self, in: scope)
            try await Self.waitForFrame(frames, width: 120, following: false)
            _ = try await desktop.call(.terminalInput, ThyraRPC.TerminalInputParams(
                data: Data("printf '%s%s\\n' PRE LOADED\r".utf8).base64EncodedString(), terminal_id: pane.id),
                as: ThyraRPC.TerminalInputResult.self, in: scope)
            try await Task.sleep(for: .seconds(1))
            let session = try ThyraSession(descriptor: .init(kind: .thyra, target: pane.id, title: name), connection: phone)
            await session.preparePresentation(active: false, mode: .control, paneID: pane.paneID)
            try await session.start(size: .init(columns: 66, rows: 53))
            for _ in 0..<2 {
                #expect(await session.preload())
                #expect(await session.frameSize == TerminalSize(columns: 120, rows: 40))
            }
            await session.adoptRequest(size: .init(columns: 66, rows: 53))
            await session.requestRepaint()
            for await event in session.events {
                guard case .output(let data) = event else { continue }
                #expect(String(decoding: data, as: UTF8.self).contains("PRELOADED"))
                break
            }
            let presence = try await desktop.call(.collaborationList, ThyraRPC.CollaborationListParams(),
                as: ThyraRPC.CollaborationListResult.self, in: scope)
            #expect(presence.snapshot.display_owners?.contains { $0.pane_id == pane.paneID } != true)
            await session.setActive(true)
            try await Self.waitForFrame(frames, width: 66, following: true)
            await session.close()
        } catch {
            await desktop.close()
            await phone.close()
            try? await model.closeWorkspace(workspace.id)
            throw error
        }
        await desktop.close()
        await phone.close()
        try await model.closeWorkspace(workspace.id)
    }

    private static func waitForFrame(_ frames: AsyncStream<ThyraConnection.Update>, width: Int, following: Bool) async throws {
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                for await update in frames {
                    if case .push(.frameMessage(let message)) = update,
                       message.terminal.width == width, (message.terminal.follow == true) == following { return }
                    if case .binary(_, let frame) = update,
                       frame.width == width, frame.follow == following { return }
                }
                throw ThyraClient.Failure.disconnected
            }
            group.addTask {
                try await Task.sleep(for: .seconds(6))
                throw ThyraClient.Failure.timedOut
            }
            defer { group.cancelAll() }
            try await group.next()
        }
    }
}


private extension ThyraConnection {
    func lastDisplayWidth(_ terminal: String) -> Int? {
        attachments[terminal]?.display.lastSize?.columns
    }
}

extension LocalBridgeTests {
    /// Leave a pane with the keyboard up, come back with it closed, then find a desktop page open on it.
    @Test(.enabled(if: ProcessInfo.processInfo.environment["THYRAKIT_ISOLATED_PORT"] != nil))
    @MainActor func returningToAPaneControlsItAgain() async throws {
        let port = try #require(ProcessInfo.processInfo.environment["THYRAKIT_ISOLATED_PORT"].flatMap(UInt16.init))
        let origin = try #require(URL(string: "http://127.0.0.1:\(port)"))
        let source = TestServerSource(profile: .init(name: "Loopback", origin: origin))
        let model = ThyraWorkspaceModel(serverID: source.profile.id, source: source)
        await model.connect()
        defer { model.disconnect() }
        let name = "Return-\(UUID())"
        try await model.createWorkspace(title: name)
        let workspace = try #require(model.workspaces.first { $0.title == name })
        do {
            let pane = try #require(workspace.tabs.first?.panes.first)
            let session = try ThyraSession(descriptor: .init(kind: .thyra, target: pane.id, title: name),
                                           connection: ThyraConnection(origin: origin))
            func open(_ size: TerminalSize) async throws {
                await session.resize(size)
                await session.setActive(true)
                #expect(await session.displayActivity().controls)
            }
            await session.preparePresentation(active: true, mode: .control)
            try await session.start(size: .init(columns: 82, rows: 67))
            await session.send(Data(" ".utf8))
            await session.resize(.init(columns: 82, rows: 36))
            await session.setActive(false)
            try await open(.init(columns: 82, rows: 67))
            await session.setActive(false)

            let page = try ThyraConnection(origin: origin)
            try await page.connect()
            let scope = try await page.context()
            _ = try await page.call(.terminalAttach, ThyraRPC.TerminalAttachParams(
                terminal_id: pane.id, pane_id: pane.paneID, cols: 200, rows: 50, display: .join),
                as: ThyraRPC.TerminalAttachResult.self, in: scope)
            let taken = try await page.call(.terminalDisplay, ThyraRPC.TerminalDisplayParams(action: .take, pane_id: pane.paneID),
                                            as: ThyraRPC.TerminalDisplayResult.self, in: scope)
            #expect(taken.display_owners.contains { $0.pane_id == pane.paneID })
            try await open(.init(columns: 82, rows: 36))
            await session.close()
        } catch {
            try? await model.closeWorkspace(workspace.id)
            throw error
        }
        try await model.closeWorkspace(workspace.id)
    }
}
