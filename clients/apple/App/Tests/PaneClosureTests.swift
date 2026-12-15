import TerminalKit
import Testing
import ThyraKit
import UIKit
@testable import Thyra

@MainActor
struct PaneClosureTests {
    private func fixture(_ options: String...) throws -> AppEnvironment {
        let model = layoutFixture()
        model.sceneActive = true
        let server = try #require(model.settings.value.servers.first)
        model.installSamples(on: server, arguments: ["--pane-exit-test"] + options)
        return model
    }

    private func exit(_ tab: OpenTerminal?) throws {
        let session = try #require(tab?.session.backend as? FakeSession)
        session.input = "exit"
        session.submit()
    }

    private func selectionTimes(_ model: AppEnvironment) -> [UUID: ContinuousClock.Instant] {
        Dictionary(uniqueKeysWithValues: model.tabs.map { ($0.id, $0.lastSelected) })
    }

    @Test func queuedExitsCoalesceWithoutPresentingAnotherSession() async throws {
        let model = try fixture("--other-tabs")
        let tab = try #require(model.current)
        let before = selectionTimes(model)
        model.switching = true
        try exit(tab)
        try exit(model.tabs.first { $0.paneID == "p2" })
        tab.closed(.paneClosed(pane: "p1", workspace: "w1"))
        await model.closureTask?.value
        #expect(model.departures.count == 2)
        #expect(model.inputSuspended && model.current === tab)
        #expect(!model.archive.tabs.contains { $0.id == tab.id })
        model.switching = false
        model.panel = .settings
        model.drainClosures()
        #expect(model.current === tab)
        model.panel = nil
        model.drainClosures()
        #expect(model.overview && !model.showTerminal && model.selected == nil)
        #expect(model.departures.isEmpty && !model.closing)
        #expect(model.tabs.count == 1 && model.tabs.allSatisfy { before[$0.id] == $0.lastSelected })
        let item = try #require(model.destinations.first { $0.workspace.id == "w1" })
        #expect(model.expanded(item, on: .overview))
        #expect(item.panes.map(\.paneID) == ["p3"])
        model.showPane(item.panes[0], on: item.server)
        #expect(model.current?.paneID == "p3" && model.tabs.count == 2)
    }

    @Test func completingTheOverviewGestureKeepsTheSurvivingSessionsExpanded() async throws {
        let model = try fixture("--other-tabs")
        let before = selectionTimes(model)
        model.switching = true
        try exit(model.current)
        await model.closureTask?.value
        model.overview = true
        model.switching = false
        model.drainClosures()
        let item = try #require(model.destinations.first { $0.workspace.id == "w1" })
        #expect(model.expanded(item, on: .overview))
        #expect(model.overview && !model.showTerminal && model.selected == nil)
        #expect(model.tabs.allSatisfy { before[$0.id] == $0.lastSelected })
    }

    @Test func switchingAwayBeforeConfirmationDoesNotStealTheNewSelection() async throws {
        let model = try fixture()
        let target = try #require(model.tabs.first { $0 !== model.current })
        try exit(model.current)
        model.select(target.id)
        await model.closureTask?.value
        #expect(model.current === target)
        #expect(!model.overview && model.showTerminal && model.ghost == nil)
    }

    @Test func backgroundRetiresSilentlyAndKeepsSelection() async throws {
        let model = try fixture()
        let selection = model.selected
        let tab = try #require(model.tabs.first { $0.paneID == "p2" })
        try exit(tab)
        await model.closureTask?.value
        #expect(model.tabs.count == 2)
        #expect(model.recent.allSatisfy { $0 !== tab })
        #expect(!model.archive.tabs.contains { $0.id == tab.id })
        #expect(model.selected == selection && model.showTerminal && !model.overview)
        #expect(model.previews.snapshot(tab.id, route: .home) == nil)
    }

    @Test func lastWorkspaceAndLastTabReturnHome() async throws {
        for model in [try fixture(), try fixture("--sole")] {
            try exit(model.current)
            await model.closureTask?.value
            #expect(model.current == nil && !model.showTerminal && !model.overview)
            #expect(model.ghost == nil && !model.closing)
        }
    }

    @Test func forcedCompletionAlwaysRemovesTheGhost() async throws {
        let model = try fixture("--sole")
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let root = UIViewController()
        window.rootViewController = root
        window.isHidden = false
        defer { window.isHidden = true }
        model.navigation.install(on: root.view, model: model)
        try exit(model.current)
        await model.closureTask?.value
        #expect(model.ghost != nil && model.closing)
        model.navigation.finishImmediately()
        model.navigation.finishImmediately()
        #expect(!model.closing && model.ghost == nil)
        #expect(model.tabs.isEmpty && !model.showTerminal)
    }

    @Test func recoverCommandsThenDraftThenContinuousKeystrokes() throws {
        let model = try fixture()
        let tab = try #require(model.current)
        tab.outbox.enqueue("ls -la")
        tab.outbox.enqueue("make test")
        tab.composerDraft = "git st"
        try exit(tab)
        model.stash("a", for: tab.id, keystrokes: true)
        model.stash("bc", for: tab.id, keystrokes: true)
        model.stash("one", for: tab.id, transcript: true)
        model.stash("two", for: tab.id, transcript: true)
        #expect(tab.outbox.entries.isEmpty)
        #expect(model.unsent.map(\.text) == ["ls -la\nmake test\ngit st\nabc", "one\ntwo"])
    }

    @Test func unsentTextAndLateSpeechStayWithTheOriginalPane() async throws {
        let model = try fixture()
        let tab = try #require(model.current)
        tab.composerDraft = String(repeating: "a", count: 4095) + "🌳"
        try exit(tab)
        await model.closureTask?.value
        let other = try #require(model.tabs.first)
        model.select(other.id)
        model.stash("unsubmitted", for: tab.id, transcript: true)
        #expect(model.unsent.count == 2)
        #expect(model.unsent.first?.text.utf8.count == 4095)
        #expect(other.composerDraft.isEmpty && other.outbox.entries.isEmpty)
        #expect((other.session.backend as? FakeSession)?.input == "")
    }

    @Test func startupAndListenerErrorsPreserveTheirReasonAndAllowRetry() throws {
        let model = try fixture()
        for reason in ["Server unavailable", "The Thyra connection closed"] {
            let tab = try #require(model.current)
            tab.receive(.exited(code: nil, reason: reason))
            #expect(tab.canReconnect && tab.status == reason)
            tab.receive(TerminalViewController.reconnectRequested)
            #expect(model.current !== tab && model.current?.paneID == tab.paneID)
            #expect(model.current?.canReconnect == false)
        }
        let tab = try #require(model.current)
        try exit(tab)
        #expect(!tab.canReconnect && tab.status == "Pane closed")
    }

    @Test func missingNotificationFallsBackAndStreamRetryReplacesOnlyTheFailedBackend() throws {
        let model = try fixture()
        let tab = try #require(model.current)
        let server = try #require(tab.session.descriptor.profileID)
        tab.closed(.streamEnded("stream_closed"))
        #expect(tab.status == "Disconnected" && model.departures.isEmpty)
        tab.receive(TerminalKit.TerminalViewController.reconnectRequested)
        #expect(model.current !== tab && model.current?.id == tab.id)
        #expect(model.current?.paneID == tab.paneID && model.current?.ended == false)
        model.routeMissingNotification(server: server, workspace: "w1")
        #expect(model.selected == nil && model.overview && model.error == nil)
        model.routeMissingNotification(server: server, workspace: "missing")
        #expect(!model.overview && !model.showTerminal && model.error == nil)
    }

    @Test func terminateConfirmsRemovesRemotePaneAndRetiresSession() async throws {
        let model = try fixture("--other-tabs")
        let tab = try #require(model.current)
        let paneID = try #require(tab.paneID)
        model.requestTerminate(tab)
        let target = try #require(model.pendingTermination)
        #expect(target.paneID == paneID && !target.isSplitPane)
        model.confirmTerminate(target)
        #expect(model.pendingTermination == nil)
        await model.closureTask?.value
        #expect(!model.tabs.contains { $0 === tab })
        #expect(!model.destinations.flatMap(\.panes).contains { $0.paneID == paneID })
        #expect(model.overview && !model.showTerminal && model.selected == nil)
    }

    @Test func detachWithoutTabStripReturnsHomeInsteadOfJumpingToCachedTab() throws {
        let model = try fixture()
        model.layout = WindowLayout(width: 393, horizontal: .compact, vertical: .regular, phone: true)
        let first = try #require(model.current)
        #expect(model.tabs.count > 1)
        model.close(first.id)
        #expect(!model.tabs.contains { $0 === first })
        #expect(!model.showTerminal && model.selected == nil)

        // When the regular tab strip is enabled, closing a tab advances within the strip.
        model.settings.edit { $0.showSessionTabs = true }
        model.layout = WindowLayout(width: 1024, horizontal: .regular, vertical: .regular, phone: false)
        let remaining = try #require(model.tabs.first)
        model.select(remaining.id)
        let extra = try #require(model.tabs.last)
        #expect(extra !== remaining)
        model.close(remaining.id)
        #expect(model.showTerminal && model.selected == extra.id)
    }
}
