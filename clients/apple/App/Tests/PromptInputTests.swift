import Foundation
import SessionKit
import Testing
import ThyraKit
@testable import Thyra

@Test func fastVoicePCMClipsAndPreservesSampleOrder() async throws {
    let (samples, sink) = ThyraVoice.Samples.makeStream()
    sink.yield([-2, -0.5, .nan])
    sink.yield([0, 0.5, 2])
    sink.finish()
    let audio = try await FastVoicePCM.collect(samples)
    #expect(audio == Data([0, 128, 0, 192, 0, 0, 0, 0, 0, 64, 255, 127]))
}

#if DEBUG
@MainActor @Test func composerKeepsDraftOnPaneSwitchAndQueuesBeforeDelivery() throws {
    let file = URL.temporaryDirectory.appending(path: UUID().uuidString + "/settings.json")
    defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    let store = SettingsStore(file: file, seed: Data(#"{"servers":[],"promptComposer":"manual"}"#.utf8))
    let app = AppEnvironment(settings: store, fake: true)
    app.open(.localShell)
    let first = try #require(app.current)
    #expect(!first.isComposerVisible)
    first.composerOpen = true
    first.composerDraft = "first\nsecond"
    app.open(.localShell)
    let other = try #require(app.current)
    #expect(other.composerDraft.isEmpty)
    app.select(first.id)
    #expect(app.current?.composerDraft == "first\nsecond")
    #expect(first.isComposerVisible)
    first.submitDraft()
    #expect(first.composerDraft.isEmpty)
    first.composerDraft = "again"
    first.submitDraft()
    #expect(first.outbox.pendingCount == 2)
    #expect(first.outbox.entries.map(\.kind) == [.paste, .textLine])
    #expect(first.outbox.entries.map(\.text) == ["first\nsecond", "again"])
    #expect(other.outbox.pendingCount == 0)
    first.composerDraft = " \n "
    first.submitDraft()
    #expect(first.outbox.pendingCount == 2)
    #expect(store.edit { $0.promptComposer = .off })
    #expect(!first.isComposerVisible)
}
#endif
