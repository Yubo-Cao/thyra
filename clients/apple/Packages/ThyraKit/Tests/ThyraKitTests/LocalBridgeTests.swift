import Foundation
import SessionKit
import Testing
@testable import ThyraKit

/// Set THYRAKIT_ISOLATED_PORT to a disposable bridge listening on loopback.
struct LocalBridgeTests {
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
