import Foundation
import SessionKit
import Testing
import ThyraKit
import UIKit

@testable import Thyra

struct SidebarTests {
    @Test func normalizesBrandsAndPrefersKnownCanonicalID() {
        #expect(PaneBrand.identify(" Claude__Code.EXE ") == .claude)
        let decorated = ThyraWorkspaceModel.Pane(id: "1", title: "Task", agent: "\u{e901} Claude")
        #expect(decorated.brand == .claude && decorated.agentDescription == "Claude")
        #expect(PaneBrand.identify("ghcs") == .copilot)
        #expect(PaneBrand.identify("Pi coding agent") == .pi)
        #expect(PaneBrand.identify("open_code") == .opencode)
        #expect(PaneBrand.identify("codex", display: "Reviewer") == .codex)
        #expect(PaneBrand.identify("custom", display: "gemini-cli") == .gemini)
        #expect(PaneBrand.identify("future") == .unknown)
        #expect(PaneBrand.identify("fish") == .shell)
        #expect(PaneBrand.identify(nil) == .shell)
        #expect(PaneBrand.identify("claude-code").isCodingAgent)
        #expect(!PaneBrand.identify("vim").isCodingAgent)
        #expect(!PaneBrand.identify(nil).isCodingAgent)
    }

    @Test @MainActor func bundledMarksLoadInBothAppearances() {
        for brand in PaneBrand.allCases where ![.shell, .omp, .hermes, .droid, .unknown].contains(brand) {
            for style in [UIUserInterfaceStyle.dark, .light] {
                let traits = UITraitCollection(userInterfaceStyle: style)
                #expect(UIImage(named: "agent-" + brand.rawValue, in: .main, compatibleWith: traits) != nil)
            }
        }
    }

    @Test func statusPrecedenceAndWordBoundaries() {
        #expect(PaneActivity.classify("working: needs_approval") == .blocked)
        #expect(PaneActivity.classify("waiting") == .blocked)
        #expect(PaneActivity.classify("build FAILED") == .error)
        #expect(PaneActivity.classify("in-progress") == .working)
        #expect(PaneActivity.classify("needs review") == .attention)
        #expect(PaneActivity.classify("completed") == .done)
        #expect(PaneActivity.classify("Sleeping") == .sleeping)
        #expect(PaneActivity.classify("inactive") == .idle)
        #expect(PaneActivity.classify("unblocked") == .unknown)
        #expect(PaneActivity.classify(nil) == .unknown)
    }

    @Test func backgroundIsItsOwnCalmStatus() {
        #expect(PaneActivity.classify("background") == .background)
        #expect(PaneActivity.classify("Background") == .background)
        // Background work is still running, but the turn is over.
        #expect(PaneActivity.classify("background: 3 shells still running") == .background)
        #expect(PaneActivity.classify("waiting") == .blocked)
        #expect(PaneActivity.classify("background, waiting") == .blocked)
        var waiting = ThyraWorkspaceModel.Pane(id: "1", title: "", agent: "claude", state: "background")
        #expect(waiting.statusText == "Background")
        waiting.waitsFor = ["slurm:caltech/10"]
        #expect(waiting.statusText == "Waiting for Slurm")
        #expect(PaneActivity.mostUrgent([waiting]) == .background)
        // Unknown statuses stay neutral rather than looking busy.
        for status in ["quantum-flux", "", "   ", "\u{0}\u{202e}", "unknown"] {
            #expect(PaneActivity.classify(status) == .unknown)
        }
        // Urgency: blocked > error > working > background > done > idle.
        func tab(_ states: [String?]) -> [ThyraWorkspaceModel.Pane] {
            states.enumerated().map { .init(id: "\($0.offset)", title: "", agent: "claude", state: $0.element) }
        }
        #expect(PaneActivity.mostUrgent(tab(["done", "background", "idle"])) == .background)
        #expect(PaneActivity.mostUrgent(tab(["background", "working"])) == .working)
        #expect(PaneActivity.mostUrgent(tab(["background", "error", "waiting"])) == .blocked)
        #expect(PaneActivity.mostUrgent(tab(["mystery", "idle"])) == .idle)
        #expect(PaneActivity.mostUrgent(tab(["mystery"])) == .unknown)
        let shell = ThyraWorkspaceModel.Pane(id: "s", title: "", agent: "zsh", state: "working")
        #expect(PaneActivity.mostUrgent([shell]) == .unknown)
        var workspace = ThyraWorkspaceModel.Workspace(
            id: "w", title: "Work", tabs: [.init(id: "t", title: "1", panes: tab(["done", "background", "background", "?"]))])
        #expect(PaneActivity.summary(workspace).map(\.activity) == [.background, .done])
        #expect(PaneActivity.summary(workspace).map(\.count) == [2, 1])
        workspace.tabs = [.init(id: "t", title: "1", panes: tab(["mystery"]))]
        #expect(PaneActivity.summary(workspace).isEmpty)
        workspace.state = "background"
        #expect(PaneActivity.summary(workspace).map(\.activity) == [.background])
    }

    @Test func sessionsGoByTheirOwnNameNeverAnID() {
        var agent = ThyraWorkspaceModel.Pane(id: "t_91", title: "THYRA \u{79fb}\u{52a8}\u{7aef}", agent: "claude")
        agent.paneID = "p_8d2c41"
        agent.cwd = "/home/dev/thyra"
        #expect(agent.sessionName == "THYRA \u{79fb}\u{52a8}\u{7aef}")
        agent.label = "Review"
        #expect(agent.sessionName == "Review")
        agent.label = "p_8d2c41"
        agent.title = "Claude Code"
        #expect(agent.sessionName == "thyra")
        agent.cwd = nil
        #expect(agent.sessionName == "claude")
        agent.title = "p_8d2c41"
        #expect(agent.sessionName == "claude")

        var shell = ThyraWorkspaceModel.Pane(id: "t_91", title: "p_8d2c41")
        shell.paneID = "p_8d2c41"
        #expect(shell.sessionName == "Terminal")
        shell.title = "dev@kitu: ~/site"
        shell.cwd = "/home/dev/site/"
        #expect(shell.sessionName == "site")
        shell.title = "~/site"
        shell.cwd = #"C:\Users\dev\notes"#
        #expect(shell.sessionName == "notes")
        shell.title = "vim README.md"
        #expect(shell.sessionName == "vim README.md")
        shell.title = "w1:p2"
        shell.cwd = nil
        #expect(shell.sessionName == "Terminal")
        #expect(ThyraWorkspaceModel.Pane(id: "1", title: "w3m").sessionName == "w3m")
        #expect(SessionDescriptor.pane(shell, server: .init(name: "s", origin: URL(string: "https://s.invalid")!)).title
            == "Terminal")

        // A workspace's only tab is named once someone names it.
        func names(_ titles: String...) -> Bool {
            let tabs = titles.map { ThyraWorkspaceModel.Tab(id: $0, title: $0, panes: [shell]) }
            return ThyraWorkspaceModel.Workspace(id: "w", title: "Work", tabs: tabs).names(tabs[0])
        }
        #expect(!names("3") && !names("Tab 3") && !names("p_19ab3c"))
        #expect(names("deploy") && names("3", "4"))

        let tab = ThyraWorkspaceModel.Tab(id: "t", title: "3", panes: [shell])
        #expect(tab.name(at: 0) == "Tab 3")
        #expect(ThyraWorkspaceModel.Tab(id: "t", title: " ", panes: []).name(at: 1) == "Tab 2")
        #expect(ThyraWorkspaceModel.Tab(id: "t", title: "p_19ab3c", panes: []).name(at: 0) == "Tab 1")
        #expect(ThyraWorkspaceModel.Tab(id: "t", title: "main", panes: []).name(at: 0) == "main")
    }

    @Test func summarizesAllTabsWithoutCountingShells() {
        var workspace = ThyraWorkspaceModel.Workspace(
            id: "w", title: "Work",
            tabs: [
                .init(
                    id: "1", title: "Build",
                    panes: [
                        .init(id: "1", title: "", agent: "codex", state: "busy"),
                        .init(id: "2", title: "", agent: "bash", state: "idle"),
                    ]),
                .init(
                    id: "2", title: "Test",
                    panes: [
                        .init(id: "3", title: "", agent: "claude", state: "waiting"),
                        .init(id: "4", title: "", agent: "codex", state: "working"),
                    ]),
            ])
        let result = PaneActivity.summary(workspace)
        #expect(result.map(\.activity) == [.blocked, .working])
        #expect(result.map(\.count) == [1, 2])
        workspace.tabs = []
        workspace.state = "done"
        #expect(PaneActivity.summary(workspace).first?.activity == .done)
        #expect(PaneActivity.summary(workspace).first?.count == nil)
    }

    @Test func keepsTaskTitlesButRemovesRedundantBrandAndControls() {
        var pane = ThyraWorkspaceModel.Pane(id: "1", title: "Claude Code", agent: "claude")
        #expect(pane.sidebarTitle(tab: "Build") == "Build")
        pane.title = "Claude\u{202e} build\n\u{0} \u{4f60}\u{200d}\u{597d}"
        #expect(pane.sidebarTitle(tab: "Build") == "Claude build \u{4f60}\u{200d}\u{597d}")
    }

    @Test @MainActor func reselectsLiveSessionsOnlyOnTheirOwnServer() throws {
        let file = URL.temporaryDirectory.appending(path: UUID().uuidString).appending(path: "settings.json")
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        let model = AppEnvironment(settings: SettingsStore(file: file), fake: true)
        let server = ThyraServerProfile(name: "test", origin: URL(string: "https://test.invalid")!)
        var other = server
        other.id = UUID()
        var pane = ThyraWorkspaceModel.Pane(id: "1", title: "Build")
        model.showPane(pane, on: server)
        let first = try #require(model.current)
        model.showPane(pane, on: other)
        #expect(model.tabs.count == 2)
        pane.title = "New"
        model.panel = .picker
        model.showPane(pane, on: server)
        #expect(model.tabs.count == 2 && model.current === first && model.panel == nil)
        first.receive(.exited(code: nil, reason: nil))
        #expect(model.openSession(for: pane, on: server) == nil)
    }
}
