import Foundation
import Testing
@testable import Thyra

@MainActor @Test func aNewerBuildStaysOfferedUntilItIsInstalled() async throws {
    let name = "update-tests-" + UUID().uuidString
    let defaults = try #require(UserDefaults(suiteName: name))
    defer { defaults.removePersistentDomain(forName: name) }
    final class Server: @unchecked Sendable { var build = "12", fails = false }
    let server = Server()
    let check = UpdateCheck(defaults: defaults) {
        if server.fails { throw URLError(.timedOut) }
        return Data(#"{"bundle_id":"app","build":"\#(server.build)"}"#.utf8)
    }
    await check.refresh(running: "12", bundleID: "app")
    #expect(check.available == nil)
    // Within a quarter of an hour only a check by hand asks again.
    server.build = "13"
    await check.refresh(running: "12", bundleID: "app")
    #expect(check.available == nil)
    await check.refresh(running: "12", bundleID: "app", asked: true)
    #expect(check.available?.description == "13")
    #expect(check.takeNotice() == "13" && check.takeNotice() == nil)
    // Settings still offers it after the notice, and when the network fails.
    server.fails = true
    await check.refresh(running: "12", bundleID: "app", asked: true)
    #expect(check.available?.description == "13" && check.failure != nil)
}
