import Foundation
import SessionKit
import Testing
@testable import ThyraKit

struct LiveProbeTests {
    // Viewer only. The session preserves the current grid. Disable focus before subscribing.
    @Test(.enabled(if: ProcessInfo.processInfo.environment["THYRA_PROBE_ORIGIN"] != nil))
    @MainActor func liveProbe() async throws {
        let origin = try #require(ProcessInfo.processInfo.environment["THYRA_PROBE_ORIGIN"].flatMap(URL.init(string:)))
        let source = TestServerSource(profile: .init(name: "Probe", origin: origin))
        let model = ThyraWorkspaceModel(serverID: source.profile.id, source: source)
        let start = ContinuousClock.now
        await model.connect()
        defer { model.disconnect() }
        print("Workspace model: \(model.state), \(model.workspaces.count) workspaces in \(start.duration(to: .now))")
        try #require(model.state == .connected)
        let pane = try #require(model.workspaces.lazy.flatMap(\.tabs).flatMap(\.panes).first)
        let tap = ContinuousClock.now
        let session = try #require(try ThyraSessionProvider(source: source).makeSession(for:
            .init(kind: .thyra, profileID: source.profile.id, target: pane.id, title: "Viewer")) as? ThyraSession)
        await session.setActive(false)
        do {
            try await withThrowingTaskGroup(of: Void.self) { group in
                group.addTask { try await session.start(size: .default) }
                group.addTask {
                    for await event in session.events {
                        if case .output(let data) = event, !data.isEmpty {
                            print("First paint bytes: tap \(tap.duration(to: .now)), cold \(start.duration(to: .now))")
                            return
                        }
                    }
                    throw ThyraClient.Failure.disconnected
                }
                group.addTask {
                    try await Task.sleep(for: .seconds(15))
                    throw ThyraClient.Failure.timedOut
                }
                defer { group.cancelAll() }
                try await group.next()
                try await group.next()
            }
        } catch {
            await session.close()
            throw error
        }
        await session.close()
    }
}
