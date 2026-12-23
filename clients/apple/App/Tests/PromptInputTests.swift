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

@MainActor @Test func promptRulesAndResponderExclusion() async throws {
    let tab = OpenTerminal(FakeSession(.localShell))
    await TerminalCore.warmUp()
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

#if DEBUG
@MainActor @Test func manualComposeAfterAgentExitsOrSSHBoxDisappears() async throws {
    let file = URL.temporaryDirectory.appending(path: UUID().uuidString + "/settings.json")
    defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    let store = SettingsStore(file: file, seed: Data(#"{"servers":[],"promptComposer":"manual"}"#.utf8))
    let tab = OpenTerminal(FakeSession(.localShell), settings: store)
    tab.voiceAgent = "codex"
    tab.prompt = PromptScan(seen: true)
    #expect(!tab.canCompose)
    tab.voiceAgent = nil
    #expect(!tab.prompt.seen && tab.canCompose)
    tab.compose()
    #expect(tab.isComposerVisible && tab.promptDecision.placement == .dock)
    await TerminalCore.warmUp()
    let box = try #require(PromptBoxDetector.detect(rows: ["", "›", "", "  model"], cursorRow: 1, cursorCol: 2))
    tab.prompt = PromptScan(seen: true, box: box, occupied: true)
    tab.screenSummary = nil
    #expect(!tab.isComposerVisible && tab.canCompose)
    tab.compose()
    #expect(tab.isComposerVisible)
    tab.prompt.menu = true
    #expect(!tab.canCompose)
}

@MainActor @Test func promptKeyboardUsesFieldToolsAndHardwareReturn() throws {
    let tab = OpenTerminal(FakeSession(.localShell))
    let field = PromptTextView()
    field.tab = tab
    field.textViewDidBeginEditing(field)
    #expect(tab.composerEditing && !tab.composerHasTools)
    field.textViewDidEndEditing(field)
    field.inputAccessoryView = UIView()
    field.textViewDidBeginEditing(field)
    #expect(tab.composerHasTools)
    field.text = "first"
    field.selectedRange = NSRange(location: 5, length: 0)
    field.textViewDidChange(field)
    #expect(field.promptCommands(hardware: false)?.contains { $0.input == "\r" && $0.modifierFlags.isEmpty } == false)
    #expect(field.textView(field, shouldChangeTextIn: field.selectedRange, replacementText: "\n"))
    func press(_ flags: UIKeyModifierFlags) throws {
        let command = try #require(field.promptCommands(hardware: true)?.first { $0.input == "\r" && $0.modifierFlags == flags })
        let selector = try #require(command.action)
        try #require(UIApplication.shared.sendAction(selector, to: field, from: command, for: nil))
    }
    try press(.shift)
    #expect(tab.composerDraft == "first\n")
    #expect(tab.outbox.pendingCount == 0)
    try press([])
    #expect(tab.outbox.entries.map(\.text) == ["first\n"])
    #expect(tab.composerDraft.isEmpty)
}
#endif

#if DEBUG
@MainActor @Test func recorderLocksTheRouteAtMicDownAndRestoresAnEmptyPrompt() async throws {
    let tab = OpenTerminal(FakeSession(.localShell))
    tab.voiceAgent = "claude"
    await TerminalCore.warmUp()
    let box = try #require(PromptBoxDetector.detect(rows: ["", "›", "", "  model"], cursorRow: 1, cursorCol: 2))
    tab.prompt = PromptScan(seen: true, box: box)
    let recorder = tab.recorder
    let pane = recorder.beginTake(tab)
    #expect(!pane.forDraft && pane.agent == "claude")
    #expect(tab.dictatingToPane && !tab.isComposerVisible)
    let start = ContinuousClock.now
    await recorder.restorePromptAfterDictation(tab)
    #expect(start.duration(to: .now) >= .milliseconds(500))
    #expect(!tab.dictatingToPane && tab.isComposerVisible)
    tab.composerDraft = "ab"
    tab.draftSelection = NSRange(location: 1, length: 0)
    let draft = recorder.beginTake(tab)
    #expect(draft.forDraft && draft.agent == nil)
    tab.gridFocusChanged(true)
    try await tab.insertTranscript("voice", forDraft: draft.forDraft)
    #expect(tab.composerDraft == "avoiceb")
    #expect(!recorder.beginTake(tab).forDraft)
}

@MainActor @Test func uploadRecoveryReusesRecognizedTextAndNeverReplaysAnUncertainPaste() async throws {
    var uploads = 0
    var inserted: [String] = []
    let recorder = PaneRecorder(transcribe: { _, _ in
        uploads += 1
        if uploads == 1 { throw ThyraClient.Failure.timedOut }
        return " voice\nfixture "
    }, insert: { _, text, draft in
        #expect(!draft)
        inserted.append(text)
        if inserted.count == 1 { throw ThyraClient.Failure.disconnected }
        throw ThyraClient.Failure.timedOut
    })
    let tab = OpenTerminal(FakeSession(.localShell), recorder: recorder)
    let take = recorder.beginTake(tab)
    recorder.enqueueUpload(Data([1, 2]), forDraft: take.forDraft, tab: tab)
    tab.composerDraft = "later"
    func waitUntil(_ ready: () -> Bool) async throws {
        let end = ContinuousClock.now + .seconds(5)
        while !ready() {
            guard ContinuousClock.now < end else { throw ThyraClient.Failure.timedOut }
            try await Task.sleep(for: .milliseconds(5))
        }
    }
    for attempt in 1...2 {
        try await waitUntil {
            if case .retrying = recorder.pendingUploads.first?.state { return true }
            return false
        }
        #expect(uploads == attempt)
        #expect(!recorder.canRestorePrompt(tab))
        recorder.connectionRecovered(tab: tab)
    }
    try await waitUntil {
        if case .uncertain = recorder.pendingUploads.first?.state { return true }
        return false
    }
    let item = try #require(recorder.pendingUploads.first)
    #expect(item.transcript == "voice fixture")
    recorder.connectionRecovered(tab: tab)
    recorder.retryUpload(item.id, tab: tab)
    guard case .uncertain = recorder.pendingUploads.first?.state else {
        Issue.record("A timed-out paste was requeued")
        return
    }
    #expect(uploads == 2 && inserted == ["voice fixture", "voice fixture"])
    recorder.discardUpload(item.id, tab: tab)
    #expect(recorder.pendingUploads.isEmpty && recorder.canRestorePrompt(tab))
}
#endif
