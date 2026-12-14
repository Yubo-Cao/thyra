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
    #expect(settings.predictiveEcho == .automatic)
    #expect(settings.voiceInputMode == .automatic)
    #expect(!settings.lowBandwidthMode)
}

@Test func networkAndInputPreferencesRoundTrip() throws {
    let json = Data(#"{"promptComposer":"manual","predictiveEcho":"always","voiceInputMode":"fastUpload","lowBandwidthMode":true}"#.utf8)
    var settings = try JSONDecoder().decode(AppSettings.self, from: json)
    #expect(settings.promptComposer == .manual)
    #expect(settings.predictiveEcho == .always)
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
