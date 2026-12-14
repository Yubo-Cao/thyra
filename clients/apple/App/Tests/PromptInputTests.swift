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

#if DEBUG
import TerminalKit
import UIKit

@MainActor @Test func promptRulesAndResponderExclusion() throws {
    let tab = OpenTerminal(FakeSession(.localShell))
    let box = try #require(PromptBoxDetector.detect(rows: ["", "›", "", "  model"], cursorRow: 1, cursorCol: 2))
    tab.voiceAgent = "codex"
    tab.compose()
    #expect(!tab.isComposerVisible)
    tab.prompt = PromptScan(seen: true, box: box)
    #expect(tab.isComposerVisible)
    tab.agent = "blocked"
    #expect(!tab.promptDecision.selection)
    tab.prompt.menu = true
    #expect(tab.promptDecision.selection)
    tab.agent = "idle"
    #expect(!tab.promptDecision.selection)
    tab.composerDraft = "kept"
    tab.gridFocusChanged(true)
    #expect(!tab.isComposerVisible)
    tab.prompt.menu = false
    #expect(!tab.isComposerVisible)
    tab.gridFocusChanged(false)
    #expect(tab.isComposerVisible)
    tab.composerEditing = true
    tab.prompt.occupied = true
    #expect(!tab.isComposerVisible)
    tab.prompt = PromptScan(seen: true)
    tab.compose()
    #expect(!tab.isComposerVisible)
    #expect(tab.composerDraft == "kept")
    #expect(tab.promptDecision.selection)
    tab.voiceAgent = "shell"
    #expect(tab.promptDecision.placement == .dock)
    tab.prompt = PromptScan()
    tab.voiceAgent = nil
    #expect(tab.promptDecision.placement == .dock)
    tab.agent = "blocked"
    #expect(tab.promptDecision.placement == .hidden)
}

@MainActor @Test func voiceAndImageReplaceUnicodeSelectionInOriginalDraft() throws {
    let tab = OpenTerminal(FakeSession(.localShell))
    tab.composerOpen = true
    #expect(!tab.beginDictation())
    #expect(!tab.isComposerVisible)
    tab.compose()
    tab.composerDraft = "\u{1f600}replace!"
    tab.draftSelection = NSRange(location: 2, length: 7)
    #expect(tab.beginDictation())
    tab.insertDraft("voice")
    #expect(tab.composerDraft == "\u{1f600}voice!")
    let path = PaneImage.quote("/tmp/a b.png")
    tab.insertDraft(path, separate: true)
    tab.thumbnails = [PromptImage(path: path, image: UIImage())]
    #expect(tab.composerDraft == "\u{1f600}voice '/tmp/a b.png' !")
    tab.composerDraft = ""
    #expect(tab.thumbnails.isEmpty)
    #expect(tab.outbox.pendingCount == 0)
}
#endif
