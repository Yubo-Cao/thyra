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

@MainActor @Test func unifiedComposerTracksTheBoxAcrossAliases() async throws {
    await TerminalCore.warmUp()
    let tab = OpenTerminal(FakeSession(.localShell))
    let rows = ["╭──────────────────╮", "│ ❯ Build anything │", "╰──── Grok · Ask ──╯"]
    let box = try #require(PromptBoxDetector.detect(rows: rows, cursorRow: 1, cursorCol: 4))
    let transcript = try #require(PromptBoxDetector.detect(
        rows: rows + ["Space:prompt  │  Enter:open"], cursorRow: 1, cursorCol: 4))
    for name in ["grok", "Grok-Build", "grok-agent", "cursor", "Cursor-Agent"] {
        tab.voiceAgent = name
        tab.prompt = PromptScan()
        #expect(tab.promptDecision.placement == .hidden)
        tab.prompt = PromptScan(seen: true, box: box)
        #expect(tab.promptDecision.placement == .overlay)
        tab.prompt.box = transcript
        #expect(tab.promptDecision.placement == .hidden)
        tab.prompt = PromptScan(seen: true, menu: true)
        #expect(tab.promptDecision.placement == .hidden && tab.promptDecision.selection)
    }
}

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

@MainActor @Test func screenPreloaderSelectDuePreventsStarvationAcrossLargeWorkspaces() {
    let server = UUID()
    let keys = (0..<67).map { ScreenPreloader.Key(server: server, pane: "p\($0)") }
    let candidates = keys.map { (key: $0, item: $0.pane) }
    var reads: [ScreenPreloader.Key: Date] = [:]
    var attempts: [ScreenPreloader.Key: Date] = [:]
    var firstEligible: [ScreenPreloader.Key: Date] = [:]
    var failures: [ScreenPreloader.Key: Int] = [:]
    var refreshCounts: [String: Int] = [:]
    let start = Date(timeIntervalSince1970: 1_000_000)
    for key in keys { firstEligible[key] = start }

    // Mark pane 0 as persistently failing to verify failure demotion too.
    let failingKey = keys[0]
    for pass in 0..<720 {
        let now = start.addingTimeInterval(Double(pass) * 30.0)
        let due = ScreenPreloader.selectDue(
            candidates: candidates,
            reads: reads,
            attempts: attempts,
            firstEligible: firstEligible,
            failures: failures,
            now: now,
            limit: ScreenPreloader.ahead
        )
        #expect(due.count == ScreenPreloader.ahead)
        for pane in due {
            let key = ScreenPreloader.Key(server: server, pane: pane)
            attempts[key] = now
            if key == failingKey {
                failures[key, default: 0] += 1
            } else {
                reads[key] = now
                failures[key] = 0
                refreshCounts[pane, default: 0] += 1
            }
        }
    }
    // Every healthy pane (including the farthest pane p66) must refresh repeatedly.
    for index in 1..<67 {
        #expect((refreshCounts["p\(index)"] ?? 0) >= 50)
    }
}

@MainActor @Test func manualKeyboardCommandHooksUpTerminalEvenWhenNothingIsInputable() async throws {
    let commands = AppCommand.all
    let keyboardCmd = commands.first { $0.id == "keyboard" }
    #expect(keyboardCmd?.title == "Terminal Keyboard")
    #expect(keyboardCmd?.chord == "prefix+k")
    let chords = commands.map(\.chord)
    #expect(Set(chords).count == chords.count)

    // Simulate Claude Code `/status` view: supported agent with no prompt box
    // (`canCompose == false`, nothing inputable on screen).
    let tab = OpenTerminal(FakeSession(.localShell))
    tab.voiceAgent = "claude"
    tab.prompt = PromptScan(seen: true, box: nil)
    #expect(!tab.canCompose)
    #expect(!tab.isComposerVisible)

    let controller = TerminalViewController(session: tab.session)
    controller.loadViewIfNeeded()
    tab.controller = controller
    let settingsFile = FileManager.default.temporaryDirectory.appendingPathComponent("keyboard-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: settingsFile) }
    let env = AppEnvironment(settings: SettingsStore(file: settingsFile), fake: true)
    env.tabs = [tab]
    env.selected = tab.id
    env.showTerminal = true
    env.overview = false

    // Finding 20: an unattached view controller cannot acquire first responder
    // and must roll back `manualAccessory` instead of leaving stale state.
    #expect(controller.focusKeyboard(showAccessory: true) == false)
    #expect(!controller.hasManualAccessory)

    // Attach to a real key UIWindow so `becomeFirstResponder()` and the
    // accessory lifecycle run end-to-end.
    let windowScene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
    let window = UIWindow(windowScene: windowScene)
    window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
    window.rootViewController = controller
    window.makeKeyAndVisible()
    defer {
        controller.resignKeyboard()
        window.isHidden = true
        window.rootViewController = nil
    }

    // Manual keyboard hookup works when !canCompose and preserves automatic
    // composer mode (`composerOpen == nil`) for when the prompt box returns.
    env.focusTerminalKeyboard(showAccessory: true)
    #expect(controller.hasKeyboardFocus)
    #expect(controller.hasManualAccessory)
    #expect(tab.composerOpen == nil)

    // Finding 13: invoking manual keyboard while a prompt box IS visible must
    // NOT permanently set `composerOpen = false`!
    await TerminalCore.warmUp()
    let box = try #require(PromptBoxDetector.detect(rows: ["", "›", "", "  model"], cursorRow: 1, cursorCol: 2))
    tab.prompt = PromptScan(seen: true, box: box)
    env.focusTerminalKeyboard(showAccessory: true)
    #expect(tab.composerOpen == nil)

    // Finding 12: transferring focus across split panes via showStage preserves
    // manual accessory on the newly focused pane.
    let tab2 = OpenTerminal(FakeSession(.localShell))
    let b1 = PaneBinding(session: tab.session, onEvent: { _ in }, requestRepaint: {})
    let b2 = PaneBinding(session: tab2.session, onEvent: { _ in }, requestRepaint: {})
    controller.showStage(
        active: "p1",
        frames: [
            "p1": CGRect(x: 0, y: 0, width: 0.5, height: 1),
            "p2": CGRect(x: 0.5, y: 0, width: 0.5, height: 1),
        ],
        bindings: ["p1": b1, "p2": b2],
        scale: nil
    ) { _, _ in }
    controller.view.layoutIfNeeded()
    #expect(controller.focusKeyboard(showAccessory: true))
    #expect(controller.hasManualAccessory)
    controller.showStage(
        active: "p2",
        frames: [
            "p1": CGRect(x: 0, y: 0, width: 0.5, height: 1),
            "p2": CGRect(x: 0.5, y: 0, width: 0.5, height: 1),
        ],
        bindings: ["p1": b1, "p2": b2],
        scale: nil
    ) { _, _ in }
    #expect(controller.hasManualAccessory)

    // Real dismissal clears manualAccessory and honors `keyboardDismissed`.
    controller.resignKeyboard()
    #expect(!controller.hasManualAccessory)
    tab.keyboardDismissed = true
    tab.gridFocusChanged(false)
    #expect(tab.keyboardDismissed)

    // Round 6 P2 #6: automatic PromptTextView.takeTyping() must honor
    // `keyboardDismissed` and never reclaim focus after explicit dismissal.
    tab.composerOpen = true
    #expect(tab.isComposerVisible)
    #expect(tab.composerTakesTyping)
    let prompt = PromptTextView()
    prompt.tab = tab
    prompt.frame = CGRect(x: 0, y: 0, width: 320, height: 40)
    window.addSubview(prompt)
    prompt.configure(tab, lineHeight: 20)
    prompt.layoutIfNeeded()
    prompt.takeTyping()
    try? await Task.sleep(for: .milliseconds(50))
    #expect(!prompt.isFirstResponder)
    prompt.removeFromSuperview()
    tab.composerOpen = nil
    tab.keyboardDismissed = false

    // Round 6 P3: failed focus during a split-pane transfer never leaves the
    // destination tile marked `manualAccessory == true`.
    #expect(controller.focusKeyboard(showAccessory: true))
    #expect(controller.hasManualAccessory)
    window.rootViewController = nil
    controller.showStage(
        active: "p1",
        frames: [
            "p1": CGRect(x: 0, y: 0, width: 0.5, height: 1),
            "p2": CGRect(x: 0.5, y: 0, width: 0.5, height: 1),
        ],
        bindings: ["p1": b1, "p2": b2],
        scale: nil
    ) { _, _ in }
    #expect(!controller.hasManualAccessory)
}

@MainActor @Test func screenPreloaderTrimPreservesMetadataAndPrunesClosedPanes() {
    let preloader = ScreenPreloader()
    let server = UUID()
    let keys = (0..<15).map { ScreenPreloader.Key(server: server, pane: "p\($0)") }
    let t0 = Date(timeIntervalSince1970: 2_000_000)

    // Fail p0 three times (exponential backoff = 15 * 2^2 = 60s), then fill
    // the session cache beyond `ScreenPreloader.kept` (12) so p0 is evicted.
    let failing = keys[0]
    let failSession = WindowSession(FakeSession(.localShell), paneID: failing.pane)
    preloader.recordOutcomeForTest(key: failing, session: failSession, succeeded: false, at: t0)
    preloader.recordOutcomeForTest(key: failing, session: failSession, succeeded: false, at: t0.addingTimeInterval(1))
    preloader.recordOutcomeForTest(key: failing, session: failSession, succeeded: false, at: t0.addingTimeInterval(2))

    for index in 1..<15 {
        let key = keys[index]
        let session = WindowSession(FakeSession(.localShell), paneID: key.pane)
        preloader.recordOutcomeForTest(key: key, session: session, succeeded: true, at: t0.addingTimeInterval(Double(index + 2)))
    }

    // Session cache stays bounded at `kept` and p0's session was evicted,
    // YET p0 retains its failure count, attempt time, and backoff eligibility.
    #expect(preloader.waiting.count == ScreenPreloader.kept)
    #expect(!preloader.waiting.contains(where: { $0.key == failing }))
    #expect(preloader.failures[failing] == 3)
    #expect(preloader.attempts[failing] != nil)
    #expect(!preloader.isKeyEligible(failing, lastActivity: nil, now: t0.addingTimeInterval(30)))
    #expect(preloader.isKeyEligible(failing, lastActivity: nil, now: t0.addingTimeInterval(70)))

    // Healthy evicted panes also retain their read timestamp cooldown.
    let evictedHealthy = keys[1]
    #expect(!preloader.waiting.contains(where: { $0.key == evictedHealthy }))
    #expect(preloader.reads[evictedHealthy] != nil)
    #expect(!preloader.isKeyEligible(evictedHealthy, lastActivity: nil, now: t0.addingTimeInterval(10)))

    // Pruning against live workspace inventory drops metadata for closed panes only.
    preloader.pruneMetadata(liveKeys: Set(keys.dropFirst()))
    #expect(preloader.failures[failing] == nil)
    #expect(preloader.attempts[failing] == nil)
    #expect(preloader.reads[evictedHealthy] != nil)
    preloader.close()
}

@MainActor @Test func promptOverlayDropsImmediatelyWhenSessionExits() async throws {
    await TerminalCore.warmUp()
    let rows = ["", "› ", "", "  model · ~/proj"]
    let box = try #require(PromptBoxDetector.detect(rows: rows, cursorRow: 1, cursorCol: 2))

    // Visible cursor below a stale box rejects it, while hidden parked cursor keeps it.
    let exitedRows = ["", "› ", "", "  model · ~/proj", "user@host:~$ "]
    #expect(PromptBoxDetector.detect(rows: exitedRows, cursorRow: 4, cursorCol: 13, cursorVisible: true) == nil)
    #expect(PromptBoxDetector.detect(rows: exitedRows, cursorRow: 4, cursorCol: 0, cursorVisible: false) != nil)

    // Leaving alternate buffer after sending `/exit` hides the overlay immediately (no 1500ms settle).
    let tab = OpenTerminal(FakeSession(.localShell))
    tab.voiceAgent = "grok"
    tab.screenSummary = TerminalScreenSummary(
        rows: rows, cursorRow: 1, cursorCol: 2, cursorVisible: true,
        isAlternateBuffer: true, promptBox: box, promptBoxFrame: CGRect(x: 0, y: 100, width: 320, height: 24)
    )
    #expect(tab.isComposerVisible)
    tab.outbox.enqueue("/exit\n")
    tab.screenSummary = TerminalScreenSummary(
        rows: ["user@host:~$ "], cursorRow: 0, cursorCol: 13, cursorVisible: true,
        isAlternateBuffer: false, promptBox: nil, promptBoxFrame: nil
    )
    #expect(tab.prompt.box == nil)
    #expect(!tab.isComposerVisible)
    #expect(tab.promptSettle == nil)

    // Releasing voiceAgent while composerOpen == true clears composerOpen so it never docks on bash.
    let tab2 = OpenTerminal(FakeSession(.localShell))
    tab2.voiceAgent = "grok"
    tab2.screenSummary = TerminalScreenSummary(
        rows: rows, cursorRow: 1, cursorCol: 2, cursorVisible: true,
        isAlternateBuffer: true, promptBox: box, promptBoxFrame: CGRect(x: 0, y: 100, width: 320, height: 24)
    )
    tab2.compose()
    #expect(tab2.isComposerVisible)
    tab2.screenSummary = TerminalScreenSummary(
        rows: ["user@host:~$ "], cursorRow: 0, cursorCol: 13, cursorVisible: true,
        isAlternateBuffer: false, promptBox: nil, promptBoxFrame: nil
    )
    tab2.voiceAgent = nil
    #expect(tab2.composerOpen == nil)
    #expect(!tab2.isComposerVisible)
}
#endif
