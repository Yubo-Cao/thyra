import SessionKit
import SwiftUI
import TerminalKit
import ThyraKit

extension OpenTerminal {
    var pane: ThyraSession? { session.backend as? ThyraSession }
    var voiceTarget: OpenTerminal { stage?.recording ?? stage?.current ?? self }

    func bindMicrophoneShortcut(to controller: TerminalViewController) {
        controller.toggleMicrophone = { [weak self] in
            guard let target = self?.voiceTarget, target.recorder.canToggle(target) else { return }
            target.recorder.handle(.toggle, tab: target)
        }
    }

    var stageLabel: String {
        guard let stage, let pane = stage.model?.pane(for: self) else { return sidebarText(title) }
        if let label = pane.label, !label.isEmpty, pane.brand == .shell || PaneBrand.identify(label) != pane.brand {
            return sidebarText(label)
        }
        if let cwd = pane.cwd, !cwd.isEmpty { return URL(filePath: cwd).lastPathComponent }
        // Never an ordinal: panes are regions of a tab, not numbered items.
        return pane.brand == .shell ? sidebarText(title) : pane.agentDescription
    }
}

extension AppEnvironment {
    func stage(for pane: ThyraWorkspaceModel.Pane, server: UUID) -> TabStage? {
        stages.values.first { $0.key.server == server && $0.members[pane.paneID] != nil }
    }

    func reconcileStages(server: ThyraServerProfile) {
        #if DEBUG
        if fake && !usesStageFixture { return }
        #endif
        guard let tree = workspaces[server.id] else { return }
        let rows = tree.workspaces.flatMap(\.tabs)
        for tab in tabs where tab.session.descriptor.profileID == server.id && !tab.ended {
            guard let id = tab.paneID,
                  let row = rows.first(where: { $0.panes.contains { $0.paneID == id } }) else { continue }
            let key = TabStage.Key(server: server.id, tab: row.id)
            if let old = tab.stage, old.key != key { old.finish(with: tab, controlled: false) }
            guard row.panes.count > 1 || tab.stage != nil else { continue }
            if let stage = stages[key], stage.id != tab.id {
                // A restored tab or a moved pane may now share a stage.
                if selected == tab.id { selected = stage.id; stage.activate(id) }
                tabs.removeAll { $0 === tab }
                tab.draftSync?.flush()
                Task { await tab.session.close() }
                continue
            }
            let stage = stages[key] ?? TabStage(model: self, key: key, tab: tab, paneID: id)
            stages[key] = stage
            stage.reconcile(row, server: server)
        }
    }
}

extension TabStage {
    func move(_ command: String) {
        guard let layout, !layout.zoomed else { return }
        let rects = mode == .stacked ? visible : StageLayout(layout).rects
        guard let a = rects[active] else { return }
        let horizontal = command == "paneLeft" || command == "paneRight"
        let reverse = command == "paneLeft" || command == "paneUp"
        // Nearest edge, then greatest perpendicular overlap, then closest center.
        func rank(_ b: CGRect) -> (CGFloat, CGFloat, CGFloat)? {
            let x = reverse ? a.minX - b.maxX : b.minX - a.maxX
            let y = reverse ? a.minY - b.maxY : b.minY - a.maxY
            let gap = horizontal ? x : y
            let overlap = horizontal ? min(a.maxY, b.maxY) - max(a.minY, b.minY)
                                     : min(a.maxX, b.maxX) - max(a.minX, b.minX)
            guard gap >= -0.00001, overlap > 0 else { return nil }
            return (gap, -overlap, horizontal ? abs(a.midY - b.midY) : abs(a.midX - b.midX))
        }
        let options = rects.compactMapValues(rank)
        if let id = options.min(by: { $0.value < $1.value })?.key { activate(id) }
    }
}
