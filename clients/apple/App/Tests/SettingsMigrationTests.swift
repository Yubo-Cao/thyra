import Foundation
import TerminalKit
import Testing
@testable import Thyra

@Test func legacySettingsDefaultNetworkAndInputPreferences() throws {
    let legacy = Data(#"{"servers":[],"softKeys":["Tab"],"keepAwake":false,"useHeadsetMicrophone":false}"#.utf8)
    let settings = try JSONDecoder().decode(AppSettings.self, from: legacy)
    #expect(settings.servers.isEmpty)
    #expect(settings.softKeys == ["Tab"])
    #expect(!settings.keepAwake)
    #expect(settings.microphone == .builtIn)
    #expect(settings.promptComposer == .automatic)
    #expect(settings.predictiveEcho == .always)
    #expect(settings.voiceInputMode == .automatic)
    #expect(!settings.lowBandwidthMode)
}

@Test func echoIsOnUnlessItWasTurnedOff() throws {
    for (stored, expected) in [("automatic", PredictiveEchoMode.always), ("always", .always), ("off", .off)] {
        let json = Data(#"{"predictiveEcho":"\#(stored)"}"#.utf8)
        #expect(try JSONDecoder().decode(AppSettings.self, from: json).predictiveEcho == expected)
    }
}

@Test func networkAndInputPreferencesRoundTrip() throws {
    let json = Data(#"{"promptComposer":"manual","localEcho":"automatic","voiceInputMode":"fastUpload","lowBandwidthMode":true}"#.utf8)
    var settings = try JSONDecoder().decode(AppSettings.self, from: json)
    #expect(settings.promptComposer == .manual)
    #expect(settings.predictiveEcho == .automatic)
    #expect(settings.voiceInputMode == .fastUpload)
    #expect(settings.lowBandwidthMode)
    let data = try JSONEncoder().encode(settings)
    #expect(try JSONDecoder().decode(AppSettings.self, from: data) == settings)

    settings.promptComposer = .off
    settings.predictiveEcho = .off
    settings.voiceInputMode = .liveStream
    settings.lowBandwidthMode = false
    let updated = try JSONEncoder().encode(settings)
    #expect(try JSONDecoder().decode(AppSettings.self, from: updated) == settings)
}

@Test func migrateOnlyThePreviousStandardSoftKeys() throws {
    let old = ["Escape", "Control", "Option", "Tab", "ArrowLeft", "ArrowDown", "ArrowUp", "ArrowRight", "|", "~", "/", "-"]
    func legacy(_ keys: [String]) throws -> AppSettings {
        let data = try JSONEncoder().encode(["softKeys": keys])
        return try JSONDecoder().decode(AppSettings.self, from: data)
    }
    var settings = try legacy(old)
    #expect(settings.softKeys == AppSettings.standardKeys)
    #expect(settings.accessoryKeys == AccessoryKey.defaults)
    #expect(settings.accessoryKeys[3] == .shift)
    #expect(try legacy(Array(old.reversed())).softKeys == Array(old.reversed()))
    #expect(try legacy(old + ["Enter"]).softKeys == old + ["Enter"])
    #expect(try legacy([]).softKeys.isEmpty)
    #expect(try legacy(["Shift", "Option"]).accessoryKeys == [.shift, .alt])

    settings.softKeys = old
    let saved = try JSONEncoder().encode(settings)
    #expect(try JSONDecoder().decode(AppSettings.self, from: saved).softKeys == old)
}
