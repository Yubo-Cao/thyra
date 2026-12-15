import Foundation
import SessionKit
import SwiftUI
import Testing
import ThyraKit
@testable import Thyra

@Test func sessionLauncherRequestsTerminalForCursor() {
    #expect(LaunchKind.cursor.agent == .cursor)
    #expect(LaunchKind.cursor.view == .terminal)
    #expect(LaunchKind.shell.agent == nil)
    #expect(LaunchKind.shell.view == .terminal)
    #expect(LaunchKind.claude.view == .terminal)
    #expect(LaunchKind.codex.view == .terminal)
}

@Test func workspaceCommandsParseArrowNamesAndMatchHardwareKeys() throws {
    for (id, arrow, name) in [("workspacePrevious", UIKeyCommand.inputLeftArrow, "ArrowLeft"),
                              ("workspaceNext", UIKeyCommand.inputRightArrow, "ArrowRight")] {
        let chord = try #require(Chord(AppCommand.bindings[id] ?? "", prefix: ""))
        #expect(chord.commandInput == arrow)
        #expect(chord.matches(.init(key: name, modifiers: [.control, .command])))
        #expect(!chord.matches(.init(key: name, modifiers: .control)))
    }
    #expect(Chord("cmd+ctrl+leftarrow", prefix: "") == nil)
    #expect(Chord("cmd+shift+o", prefix: "")?.matches(.init(key: "O", modifiers: [.command, .shift])) == true)
}

@Test func workspaceCycleSkipsEmptyAndSeparatesIdenticalServerIDs() throws {
    let origin = try #require(URL(string: "http://127.0.0.1"))
    let first = ThyraServerProfile(name: "One", origin: origin)
    let second = ThyraServerProfile(name: "Two", origin: origin)
    let pane = ThyraWorkspaceModel.Pane(id: "a", title: "Shell")
    let other = ThyraWorkspaceModel.Pane(id: "b", title: "Build", focused: true)
    let workspace = ThyraWorkspaceModel.Workspace(id: "w1", title: "Work", tabs: [
        .init(id: "t1", title: "Shell", panes: [pane, other])
    ])
    let a = WorkspaceDestination(server: first, workspace: workspace)
    let b = WorkspaceDestination(server: second, workspace: workspace)
    let empty = WorkspaceDestination(server: first, workspace: .init(id: "w2", title: "Empty", tabs: []))
    let selected = SessionDescriptor.pane(pane, server: first)
    #expect(a.contains(selected))
    #expect(!b.contains(selected))
    #expect(a.destination(recent: [selected]) == pane)
    #expect(b.destination(recent: [selected]) == other)
    #expect(empty.destination(recent: [selected]) == nil)
    for forward in [true, false] {
        #expect(WorkspaceDestination.neighbor(in: [a, empty, b], of: selected, forward: forward)?.id == b.id)
        #expect(WorkspaceDestination.neighbor(in: [a, empty], of: selected, forward: forward) == nil)
        #expect(WorkspaceDestination.neighbor(in: [], of: nil, forward: forward) == nil)
    }
    #expect(WorkspaceDestination.neighbor(in: [a, b], of: .localShell, forward: false)?.id == b.id)
    #expect(WorkspaceDestination.neighbor(in: [a, b], of: nil, forward: true)?.id == a.id)
}

@MainActor @Test func homeGroupsByProfileBeforeRecentHostsAndDevice() throws {
    let file = URL.temporaryDirectory.appending(path: UUID().uuidString + "/settings.json")
    defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    let settings = SettingsStore(file: file, seed: Data(#"""
        {"servers":[{"name":"Studio","origin":"https://one.invalid"},{"name":"Lab","origin":"https://two.invalid"}],
         "hosts":[{"name":"SSH","host":"box.invalid"}]}
        """#.utf8))
    let model = AppEnvironment(settings: settings, fake: true)
    for server in settings.value.servers {
        let pane = ThyraWorkspaceModel.Pane(id: "p", title: server.name + " tests")
        model.workspace(server).restoreSnapshot([.init(id: "w", title: "Work", tabs: [
            .init(id: "t", title: "Shell", panes: [pane])
        ])])
        model.showPane(pane, on: server)
    }
    let index = HomeIndex(model, search: "")
    #expect(index.sections == [.workspaces, .recent, .hosts, .device])
    #expect(index.groups.map { $0.server.name } == ["Studio", "Lab"])
    #expect(Set(index.groups.flatMap(\.items).map(\.id)).count == 2)
    #expect(index.recent.map(\.title) == ["Lab tests", "Studio tests"])
    let result = HomeIndex(model, search: "studio TESTS")
    #expect(result.groups.map { $0.server.name } == ["Studio"])
    #expect(result.recent.count == 1)
    #expect(HomeIndex(model, search: "box.invalid").sections == [.hosts])
    #expect(HomeIndex(model, search: "missing").sections.isEmpty)
}

@MainActor @Test func aRenumberedPaneStillOpensItsExistingSession() throws {
    let file = URL.temporaryDirectory.appending(path: UUID().uuidString + "/settings.json")
    let settings = SettingsStore(file: file, seed: Data(#"{"servers":[{"name":"Studio","origin":"https://test.invalid"}]}"#.utf8))
    let model = AppEnvironment(settings: settings, fake: true)
    let server = try #require(model.settings.value.servers.first)
    var pane = ThyraWorkspaceModel.Pane(id: "first", title: "Atlas")
    model.showPane(pane, on: server)
    let current = try #require(model.current)
    pane.id = "renumbered"
    model.workspace(server).restoreSnapshot([.init(id: "w0", title: "Atlas", tabs: [
        .init(id: "t0", title: "Main", panes: [pane])
    ])])
    #expect(model.openSession(for: pane, on: server) === current)
    #expect(model.pane(for: current)?.id == pane.id)
    model.showPane(pane, on: server)
    #expect(model.current === current && model.tabs.count == 1)
}

@MainActor @Test func legacyTabLearnsItsPaneFromTheFirstMatchingSnapshot() throws {
    let model = layoutFixture()
    let server = try #require(model.settings.value.servers.first)
    var pane = ThyraWorkspaceModel.Pane(id: "old", title: "Atlas")
    pane.paneID = "w0:p1"
    let id = UUID()
    let archive = WindowArchive(tabs: [.init(descriptor: .pane(pane, server: server), id: id)], selected: id)
    model.restore(try JSONDecoder().decode(WindowArchive.self, from: JSONEncoder().encode(archive)))
    let tab = try #require(model.current)
    #expect(tab.paneID == nil)
    func snapshot(_ pane: ThyraWorkspaceModel.Pane) -> WorkspaceCache.Tree {
        [.init(id: "w0", title: "Atlas", tabs: [.init(id: "t0", title: "Main", panes: [pane])])]
    }
    let other = ThyraServerProfile(name: "Other", origin: server.origin)
    model.workspace(other).onSnapshot?(snapshot(pane))
    #expect(tab.paneID == nil)
    let tree = model.workspace(server)
    tree.onSnapshot?(snapshot(pane))
    #expect(model.archive.tabs.first?.paneID == "w0:p1")
    tree.onSnapshot?(snapshot(.init(id: "old", title: "Replacement")))
    pane.id = "new"
    tree.restoreSnapshot(snapshot(pane))
    model.showPane(pane, on: server)
    #expect(model.pane(for: tab) == pane)
    #expect(model.current === tab && model.tabs.count == 1)
}

@MainActor @Test func workspaceTapsCountTabsAndReturnToCurrentPaneOnlyInOverview() throws {
    let model = layoutFixture()
    let server = try #require(model.settings.value.servers.first)
    let split = ThyraWorkspaceModel.Tab(id: "a", title: "Split",
        panes: [.init(id: "p1", title: "Left"), .init(id: "p2", title: "Right", focused: true)])
    let last = ThyraWorkspaceModel.Tab(id: "b", title: "Last", panes: [.init(id: "p3", title: "Build")])
    model.workspace(server).restoreSnapshot([
        .init(id: "one", title: "One", tabs: [split]),
        .init(id: "many", title: "Many", tabs: [last, .init(id: "c", title: "Other", panes: [.init(id: "p4", title: "Run")])])
    ])
    let one = model.destinations[0], many = model.destinations[1]
    #expect(model.expanded(many, on: .home) && model.expanded(many, on: .overview))
    #expect(!model.expanded(one, on: .home) && model.tabs.isEmpty)
    model.tapWorkspace(many, on: .home)
    #expect(!model.expanded(many, on: .home))
    model.tapWorkspace(one, on: .home)
    #expect(model.current?.paneID == "p2")
    model.overview = true
    model.tapWorkspace(many, on: .overview)
    #expect(model.expanded(many, on: .overview) && model.overview)
    model.navigation.zoom(many, from: .pane(server.id, "p4"))
    #expect(model.current?.paneID == "p4")
    model.overview = true
    model.tapWorkspace(many, on: .overview)
    #expect(!model.overview && model.current?.paneID == "p4")
    model.showTerminal = false
    model.tapWorkspace(many, on: .home)
    #expect(!model.showTerminal && !model.expanded(many, on: .home))
    model.disclose(many, on: .home)
}

@MainActor @Test func collapsePersistsPerServerAndWorkspaceAcrossLaunches() throws {
    let model = layoutFixture()
    let server = try #require(model.settings.value.servers.first)
    model.installSamples(on: server, arguments: ["--pane-exit-test"])
    let item = model.destinations[1]
    #expect(model.expanded(item, on: .home))
    model.disclose(item, on: .home)
    let relaunched = AppEnvironment(settings: SettingsStore(file: model.settings.file), fake: true)
    #expect(!relaunched.expanded(item, on: .home) && !relaunched.expanded(item, on: .overview))
    let other = ThyraServerProfile(name: "Other", origin: server.origin)
    #expect(relaunched.expanded(.init(server: other, workspace: item.workspace), on: .home))
    var new = item.workspace
    new.id = "another"
    #expect(relaunched.expanded(.init(server: server, workspace: new), on: .overview))
    relaunched.land(in: item)
    #expect(relaunched.expanded(item, on: .overview))
    relaunched.overview = false
    #expect(!relaunched.expanded(item, on: .overview))
    relaunched.disclose(item, on: .overview)
    let again = AppEnvironment(settings: SettingsStore(file: model.settings.file), fake: true)
    #expect(again.expanded(item, on: .home))
}

@MainActor @Test func previewReadsHaveSeparateCardAndPaneDeadlines() async throws {
    let cache = PreviewCache()
    let server = UUID()
    let card = AnchorKey.workspace(.init(server: server, workspace: "w"))
    let first = AnchorKey.pane(server, "one"), second = AnchorKey.pane(server, "two")
    let start = ContinuousClock.now
    try await cache.waitForRead(card)
    #expect(cache.deadline(for: first) == nil)
    try await cache.waitForRead(first)
    #expect(cache.deadline(for: second) == nil)
    #expect(cache.deadline(for: .pane(UUID(), "one")) == nil)
    let deadline = try #require(cache.deadline(for: first))
    #expect(deadline >= start + .seconds(5))
    let read = PreviewRead(pane: "one", activity: nil, ready: true)
    #expect(read != PreviewRead(pane: "one", activity: .now, ready: true))
}
