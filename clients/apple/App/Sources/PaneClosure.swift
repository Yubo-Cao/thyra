import SessionKit
import SwiftUI
import TerminalKit
import ThyraKit

struct PaneKey: Hashable {
    let server: UUID
    let pane: String
}

struct TerminationTarget: Identifiable, Equatable {
    let id = UUID()
    let tabID: UUID?
    let serverID: UUID
    let serverName: String
    let paneID: String
    let title: String
    let isSplitPane: Bool
}

struct PaneDeparture {
    let tab: OpenTerminal
    let key: PaneKey
    let workspace: WorkspaceDestination?
    let index: Int
    let revision: Int
    let visible: Bool
}

struct UnsentText: Identifiable {
    let id: UUID
    var text = ""
    var transcript = false

    private(set) var collectingKeys = false

    mutating func append(_ input: String, keystrokes: Bool = false) {
        let remaining = 4096 - text.utf8.count
        guard remaining > 0 else { return }
        let separator = !text.isEmpty && !(keystrokes && collectingKeys) && text.last?.isNewline != true
        let chunk = separator ? "\n" + input : input
        collectingKeys = keystrokes
        var bytes = chunk.utf8.prefix(remaining)
        while !bytes.isEmpty {
            if let valid = String(bytes: bytes, encoding: .utf8) { text += valid; return }
            bytes = bytes.dropLast()
        }
    }
}

extension AppEnvironment {
    func paneClosed(_ tab: OpenTerminal, pane: String, workspace: String?, reason: StaticString) {
        if tab.stage?.memberClosed(paneID: pane) == true { return }
        guard tabs.contains(where: { $0 === tab }), !tab.gone, let server = tab.session.descriptor.profileID else { return }
        let tree = workspaces[server]
        let key = PaneKey(server: server, pane: pane)
        let before = destination(for: tab) ?? tab.lastWorkspace ?? destinations.first {
            $0.server.id == server && $0.workspace.id == workspace
        }
        let previous = before ?? settings.value.servers.first(where: { $0.id == server }).flatMap { profile in
            workspace.map { WorkspaceDestination(server: profile, workspace: .init(id: $0, title: tab.title, tabs: [])) }
        }
        let visible = current === tab && showTerminal && !overview
        let departure = PaneDeparture(tab: tab, key: key, workspace: previous, index: tab.workspaceIndex,
                                      revision: tree?.refreshRevision ?? 0, visible: visible)
        tab.markGone()
        // Preserve submission order, but cancel tail-first so removing a
        // blocked head cannot start delivery of the next queued command.
        let pending = tab.outbox.entries.filter { $0.state != .delivered }
        for item in pending { stash(item.text, for: tab.id) }
        for item in pending.reversed() { tab.outbox.cancel(item.id) }
        stash(tab.expandedDraft, for: tab.id)
        if let screen = tab.controller as? TerminalViewController, screen.session === tab.session {
            screen.stopPaneInput { [weak self, id = tab.id] text in self?.stash(text, for: id, keystrokes: true) }
        }
        tab.recorder.paneClosed { [weak self, id = tab.id] text in
            self?.stash(text, for: id, transcript: true)
        }
        if !fake { forgetNotifications(key) }
        if case .conversation(server, pane) = panel { panel = nil }
        if case .inspector(let route) = panel, current === tab, route.workspace == previous?.id { panel = nil }
        Logger.log("pane.closed", session: tab.session.id, reason: reason)
        closedPanes.insert(key)
        departures.append(departure)
        if visible { navigation.resignKeyboard() }
        if switching || sidebarOverlay || panel != nil {
            Logger.log("pane.close.plan", session: tab.session.id, reason: "deferred")
        }
        scheduleClosures()
    }

    private func scheduleClosures() {
        guard closureTask == nil else { return }
        closureTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(50))
            guard let self else { return }
            if let exit = departures.first(where: \.visible), !fake,
               let tree = workspaces[exit.key.server],
               tree.workspaces.contains(where: { $0.tabs.flatMap(\.panes).contains { $0.paneID == exit.key.pane } }) {
                await tree.awaitRefresh(after: exit.revision, timeout: .milliseconds(850))
            }
            closureTask = nil
            closuresReady = true
            drainClosures()
        }
    }

    // A sheet may still be dismissing after the binding clears. Retry only
    // that UIKit boundary. Model state changes also call this synchronously.
    func drainClosures() {
        guard closuresReady, !departures.isEmpty, !closing, !switching, !sidebarOverlay,
              panel == nil, pendingTermination == nil, credentials.requests.isEmpty, error == nil else { return }
        if departures.contains(where: \.visible), !sceneActive { return }
        if navigation.hasPresentation {
            if closureTask == nil {
                closureTask = Task { [weak self] in
                    try? await Task.sleep(for: .milliseconds(100))
                    self?.closureTask = nil
                    self?.drainClosures()
                }
            }
            return
        }
        let batch = departures
        departures = []
        closuresReady = false
        let foreground = batch.first { $0.visible && current === $0.tab && showTerminal && !overview }
        for exit in batch where exit.tab !== foreground?.tab {
            Logger.log("pane.close.plan", session: exit.tab.session.id, reason: "background")
            if exit.visible, current === exit.tab, overview, let id = exit.workspace?.id,
               destinations.contains(where: { $0.id == id }) {
                withAnimation(SpringParameters.chrome) { overviewLanding = id }
            }
            retire(exit.tab)
        }
        guard let foreground else { return }
        let remaining = destinations.first { $0.id == foreground.workspace?.id }
        Logger.log("pane.close.plan", session: foreground.tab.session.id, reason: remaining == nil ? "home" : "overview")
        closing = true
        navigation.dismissPane(groupedBackdrop: remaining != nil) { [weak self] in
            guard let self else { return }
            if remaining == nil { ghost = foreground }
            land(in: remaining)
            retire(foreground.tab)
        } completion: { [weak self] in self?.finishClosure() }
    }

    func finishClosure() {
        guard closing else { return }
        closing = false
        withAnimation(UIAccessibility.isReduceMotionEnabled ? .easeOut(duration: 0.16) : .snappy(duration: 0.35)) {
            ghost = nil
        }
        drainClosures()
    }

    func land(in item: WorkspaceDestination?) {
        navigation.resignKeyboard()
        dismissSidebarOverlay()
        selected = nil
        showTerminal = false
        overviewLanding = item?.id
        overview = item != nil
    }

    func retire(_ tab: OpenTerminal) {
        tabs.removeAll { $0 === tab }
        if selected == tab.id { selected = nil; showTerminal = false }
        previews.forget(tab.id)
        Task { await tab.session.close() }
    }

    func stash(_ text: String, for id: UUID, transcript: Bool = false, keystrokes: Bool = false) {
        guard !text.isEmpty else { return }
        if let index = unsent.firstIndex(where: { $0.id == id && $0.transcript == transcript }) {
            unsent[index].append(text, keystrokes: keystrokes)
        } else {
            var value = UnsentText(id: id, transcript: transcript)
            value.append(text, keystrokes: keystrokes)
            unsent.append(value)
        }
    }

    func serverName(for tab: OpenTerminal) -> String {
        guard let id = tab.session.descriptor.profileID,
              let server = settings.value.servers.first(where: { $0.id == id }) else { return "server" }
        return server.name
    }

    func terminationTarget(for tab: OpenTerminal) -> TerminationTarget? {
        let active = tab.voiceTarget
        guard active.session.descriptor.kind == .thyra,
              let serverID = active.session.descriptor.profileID,
              let server = settings.value.servers.first(where: { $0.id == serverID }) else { return nil }
        let resolvedPane = pane(for: active)
        guard let paneID = active.paneID ?? resolvedPane?.paneID else { return nil }
        let title = resolvedPane?.sidebarTitle(tab: active.title) ?? active.title
        let isSplit = (tab.stage?.members.count ?? 1) > 1
        return TerminationTarget(tabID: tab.id, serverID: serverID, serverName: server.name,
                                 paneID: paneID, title: title, isSplitPane: isSplit)
    }

    func requestTerminate(_ tab: OpenTerminal) {
        if tab.session.descriptor.kind != .thyra {
            close(tab.id)
            return
        }
        guard let target = terminationTarget(for: tab) else {
            close(tab.id)
            return
        }
        pendingTermination = target
    }

    func requestTerminate(pane: ThyraWorkspaceModel.Pane, on server: ThyraServerProfile, isSplitPane: Bool) {
        pendingTermination = TerminationTarget(
            tabID: openSession(for: pane, on: server)?.id,
            serverID: server.id,
            serverName: server.name,
            paneID: pane.paneID,
            title: pane.sessionName,
            isSplitPane: isSplitPane
        )
    }

    func confirmTerminate(_ target: TerminationTarget) {
        if pendingTermination?.id == target.id { pendingTermination = nil }
        guard let tree = workspaces[target.serverID] else {
            retireClosedPane(server: target.serverID, paneID: target.paneID, tabID: target.tabID)
            return
        }
        if fake {
            let pruned = tree.workspaces.compactMap { ws -> ThyraWorkspaceModel.Workspace? in
                var copy = ws
                copy.tabs = ws.tabs.compactMap { tab in
                    var t = tab
                    t.panes.removeAll { $0.paneID == target.paneID }
                    return t.panes.isEmpty ? nil : t
                }
                return copy.tabs.isEmpty ? nil : copy
            }
            tree.restoreSnapshot(pruned)
            retireClosedPane(server: target.serverID, paneID: target.paneID, tabID: target.tabID)
            return
        }
        guard tree.state == .connected else {
            error = "Reconnect to \(target.serverName) to terminate this \(target.isSplitPane ? "pane" : "session")."
            return
        }
        Task { [weak self, weak tree] in
            guard let self, let tree, self.workspaces[target.serverID] === tree else { return }
            do {
                try await tree.closePane(target.paneID)
                self.retireClosedPane(server: target.serverID, paneID: target.paneID, tabID: target.tabID)
            } catch {
                let message = error.localizedDescription
                if message.localizedCaseInsensitiveContains("not found") ||
                   message.localizedCaseInsensitiveContains("pane_not_found") {
                    await tree.refreshWorkspaces()
                    let stillExists = tree.workspaces.contains { $0.tabs.flatMap(\.panes).contains { $0.paneID == target.paneID } }
                    if !stillExists {
                        self.retireClosedPane(server: target.serverID, paneID: target.paneID, tabID: target.tabID)
                        return
                    }
                }
                self.error = message
            }
        }
    }

    private func retireClosedPane(server: UUID, paneID: String, tabID: UUID? = nil) {
        for tab in tabs where !tab.gone && tab.session.descriptor.profileID == server {
            if let stage = tab.stage, stage.members[paneID] != nil {
                if stage.memberClosed(paneID: paneID) { return }
                paneClosed(tab, pane: paneID, workspace: tab.lastWorkspace?.workspace.id, reason: "event")
                return
            }
            if tab.paneID == paneID || (tabID != nil && tab.id == tabID) {
                paneClosed(tab, pane: paneID, workspace: tab.lastWorkspace?.workspace.id, reason: "event")
                return
            }
        }
    }

    func reconcilePanes(_ tree: ThyraWorkspaceModel) {
        let server = tree.serverID
        let ids = Set(tree.workspaces.flatMap(\.tabs).flatMap(\.panes).map(\.paneID))
        closedPanes = closedPanes.filter { $0.server != server || ids.contains($0.pane) }
        for tab in tabs where !tab.gone && tab.session.descriptor.profileID == server {
            if let stage = tab.stage {
                let goneMembers = stage.members.keys.filter { !ids.contains($0) && tree.removalEvidence.contains($0) }
                for memberID in goneMembers {
                    if !stage.memberClosed(paneID: memberID) {
                        paneClosed(tab, pane: memberID, workspace: tab.lastWorkspace?.workspace.id, reason: "event")
                        break
                    }
                }
                for member in stage.members.values where !member.gone && member !== tab {
                    if let id = member.paneID, ids.contains(id) { member.bindDraft(tree) }
                }
                if !tab.gone { rememberWorkspace(tab) }
                continue
            }
            guard let id = tab.paneID else { continue }
            if !ids.contains(id), tree.removalEvidence.contains(id) {
                paneClosed(tab, pane: id, workspace: tab.lastWorkspace?.workspace.id, reason: "event")
            } else { rememberWorkspace(tab) }
        }
    }

    func rememberWorkspace(_ tab: OpenTerminal) {
        guard let item = destination(for: tab) else { return }
        if let tree = workspaces[item.server.id] { tab.bindDraft(tree) }
        tab.lastWorkspace = item
        tab.workspaceIndex = workspaces[item.server.id]?.workspaces.firstIndex { $0.id == item.workspace.id } ?? 0
    }

    func reopen(_ tab: OpenTerminal) {
        guard tab.ended, !tab.gone, let index = tabs.firstIndex(where: { $0 === tab }) else { return }
        do {
            var descriptor = routingDescriptor(tab)
            descriptor.target = descriptor.target ?? tab.terminalID ?? tab.session.descriptor.target
            let next = OpenTerminal(try registry.makeSession(for: descriptor), id: tab.id,
                                    settings: settings, restored: true, paneID: tab.paneID)
            next.owner = self
            #if DEBUG
            if fake { installExit(on: next) }
            #endif
            if let draft = tab.draftSync { next.draftSync = draft }
            else if !tab.composerDraft.isEmpty { next.composerDraft = tab.composerDraft }
            tabs[index] = next
            rememberWorkspace(next)
            Task { await tab.session.close() }
            select(next.id, prepare: true)
        } catch { self.error = error.localizedDescription }
    }
}

struct UnsentToast: View {
    let model: AppEnvironment
    var body: some View {
        if let message = model.unsent.first, !model.closing {
            HStack {
                Text(message.transcript ? "Transcript" : "Unsent text").font(.subheadline)
                Button("Copy") {
                    UIPasteboard.general.string = message.text
                    model.unsent.removeFirst()
                }
                if message.transcript, let tab = model.current, !tab.ended, !model.inputSuspended,
                   let pane = tab.session.backend as? ThyraSession {
                    Button("Insert in " + tab.title) {
                        guard model.current === tab, !tab.ended else { return }
                        tab.focusPane()
                        Task { await pane.paste(message.text) }
                        model.unsent.removeFirst()
                    }.lineLimit(1)
                }
                Button("Dismiss", systemImage: "xmark") { model.unsent.removeFirst() }.labelStyle(.iconOnly)
            }
            .padding(12).background(.regularMaterial, in: Capsule()).padding()
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
    }
}
