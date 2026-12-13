import Foundation
import Testing

@Test func compareBuildNumbers() throws {
    #expect(try #require(UpdateBuild("9")) < #require(UpdateBuild("10")))
    #expect(try #require(UpdateBuild("1.2.99")) < #require(UpdateBuild("1.10")))
    #expect(try #require(UpdateBuild("1.0.1")) > #require(UpdateBuild("1")))
    #expect(try #require(UpdateBuild("010.0.0")) == #require(UpdateBuild("10")))
    for invalid in ["", "1.", ".1", "1..1", "2.3.4.5", "+3", "-1", " 2", "1beta", "18446744073709551616"] {
        #expect(UpdateBuild(invalid) == nil)
    }
}

@Test func decodeBuildMetadata() throws {
    func build(_ json: String) throws -> String {
        try JSONDecoder().decode(UpdateInfo.self, from: Data(json.utf8)).build.description
    }
    #expect(try build(#"{"bundle_id":"fun.yubo.thyra","build":"81","version":"0.1.0"}"#) == "81")
    #expect(try build(#"{"bundle_id":"a","build":72}"#) == "72")
    for invalid in [#"{"build":1}"#, #"{"bundle_id":"a","build":".."}"#, #"{"bundle_id":"a","build":-7}"#] {
        #expect(throws: (any Error).self) { try build(invalid) }
    }
}

private actor Builds {
    var requests = 0
    func next() -> Data {
        requests += 1
        let value = [11, 12, 11][requests - 1]
        return Data(#"{"bundle_id":"app","build":\#(value)}"#.utf8)
    }
}

@MainActor @Test func throttleAndPersistNoticesAcrossScenesAndLaunches() async throws {
    let suite = UUID().uuidString
    let defaults = try #require(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let builds = Builds()
    let checker = UpdateCheck(defaults: defaults) { await builds.next() }
    let tick = ContinuousClock.now
    let now = Date.now
    defaults.set(false, forKey: UpdateCheck.preference)
    await checker.refresh(running: "10", bundleID: "app", tick: tick)
    #expect(await builds.requests == 0)
    defaults.set(true, forKey: UpdateCheck.preference)
    await checker.refresh(running: "10", bundleID: "app", tick: tick)
    #expect(checker.takeNotice(now: now) == "11")
    #expect(checker.takeNotice(now: now) == nil)
    await checker.refresh(running: "10", bundleID: "app", tick: tick + .seconds(899))
    #expect(await builds.requests == 1)
    await checker.refresh(running: "10", bundleID: "app", tick: tick + .seconds(900))
    #expect(checker.takeNotice(now: now) == "12")
    let relaunched = UpdateCheck(defaults: defaults) { await builds.next() }
    await relaunched.refresh(running: "10", bundleID: "app")
    #expect(relaunched.takeNotice(now: now + 86399) == nil)
    #expect(relaunched.takeNotice(now: now + 86400) == "11")
}

@MainActor @Test func ignoreOtherAppsAndOlderOrEqualBuilds() async throws {
    let suite = UUID().uuidString
    let defaults = try #require(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    for (running, bundle) in [("12", "app"), ("11", "app"), ("1", "other"), ("?", "app")] {
        let checker = UpdateCheck(defaults: defaults) { Data(#"{"bundle_id":"app","build":"11"}"#.utf8) }
        await checker.refresh(running: running, bundleID: bundle)
        #expect(checker.takeNotice() == nil)
    }
}
