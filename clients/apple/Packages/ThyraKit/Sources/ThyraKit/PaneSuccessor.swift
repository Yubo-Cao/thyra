import CoreGraphics

/// The two most recent distinct layout snapshots within one connection context.
public struct PaneLayoutHistory: Sendable {
    public let current: ThyraRPC.PaneLayout
    public let previous: ThyraRPC.PaneLayout?

    public init(current: ThyraRPC.PaneLayout, previous: ThyraRPC.PaneLayout? = nil) {
        self.current = current
        self.previous = previous
    }
}

public enum PaneSuccessor: Equatable, Sendable {
    /// Normalized bounds of the surviving sibling before and after the removal.
    case sibling(ThyraWorkspaceModel.Pane, from: CGRect?, to: CGRect?)
    case tab(ThyraWorkspaceModel.Pane, forward: Bool)
    case workspaceGone(anyRemaining: Bool)
}

extension ThyraWorkspaceModel {
    /// Plan only after confirmation. Capture before synchronously in the
    /// closure handler for exact tab order. If a refresh already removed
    /// the pane, consult the current and previous layouts in this context.
    /// Ignore the closed pane if the refresh hasn't caught up yet.
    public nonisolated static func successor(of paneID: String, before: [Workspace], after: [Workspace],
                                              layouts: [String: PaneLayoutHistory]) -> PaneSuccessor {
        successor(of: paneID, before: before, after: after, layouts: layouts, recentPaneID: nil)
    }

    /// Supply the device's last selection as a fallback when Herdr has no
    /// surviving active tab or no focused pane in that tab.
    public nonisolated static func successor(of paneID: String, before: [Workspace], after: [Workspace],
                                              layouts: [String: PaneLayoutHistory],
                                              recentPaneID: String?) -> PaneSuccessor {
        successor(of: paneID, before: before, after: after, layouts: layouts,
                  workspaceID: nil, recentPaneID: recentPaneID)
    }

    /// Pass the workspace from Closure.paneClosed when a coalesced close
    /// may have outlived both the old tree and the tab's layout history.
    /// Slide forward if the old tab order is unavailable.
    public nonisolated static func successor(of paneID: String, before: [Workspace], after: [Workspace],
                                              layouts: [String: PaneLayoutHistory], workspaceID: String?,
                                              recentPaneID: String? = nil) -> PaneSuccessor {
        func containsPane(_ tab: Tab) -> Bool { tab.panes.contains { $0.paneID == paneID } }
        func lastLayout() -> ThyraRPC.PaneLayout? {
            func matches(_ layout: ThyraRPC.PaneLayout) -> Bool {
                (workspaceID == nil || workspaceID == layout.workspace_id) &&
                    layout.panes.contains { $0.pane_id == paneID }
            }
            return layouts.values.lazy.map(\.current).first(where: matches)
                ?? layouts.values.lazy.compactMap(\.previous).first(where: matches)
        }
        let old = before.first { $0.tabs.contains(where: containsPane) }
        let fallback = old == nil ? lastLayout() : nil
        let id = old?.id ?? fallback?.workspace_id ?? workspaceID
        let gone = PaneSuccessor.workspaceGone(anyRemaining: after.contains { $0.id != id })
        guard let workspace = after.first(where: { $0.id == id }) else { return gone }
        let closedTab = old?.tabs.first(where: containsPane)?.id ?? fallback?.tab_id
        let tabs = workspace.tabs.filter { $0.panes.contains { $0.paneID != paneID } }
        func selected(_ tab: Tab) -> Pane? {
            let candidates = tab.panes.filter { $0.paneID != paneID }
            let focus = layouts[tab.id]?.current.focused_pane_id
            for id in [tab.focusedPaneID, focus, recentPaneID].compactMap({ $0 }) {
                if let pane = candidates.first(where: { $0.paneID == id }) { return pane }
            }
            return candidates.first(where: \.focused) ?? candidates.first
        }
        if let tab = tabs.first(where: { $0.id == closedTab }), let sibling = selected(tab) {
            let history = layouts[tab.id]
            let stale = history?.current.panes.contains { $0.pane_id == paneID } == true
            let prior = stale ? history?.current : history?.previous
            let from = prior.flatMap { StageLayout($0).rects[sibling.paneID] }
            let to = stale ? nil : history.flatMap { StageLayout($0.current).rects[sibling.paneID] }
            return .sibling(sibling, from: from, to: to)
        }
        let active = tabs.first { $0.id == workspace.activeTabID }
        let recent = tabs.first { $0.panes.contains { $0.paneID == recentPaneID } }
        guard let tab = active ?? recent ?? tabs.first else { return gone }
        let last = active == nil ? tab.panes.first { $0.paneID == recentPaneID && $0.paneID != paneID } : nil
        guard let pane = last ?? selected(tab) else { return gone }
        let order = (old ?? before.first { $0.id == id })?.tabs ?? []
        let forward: Bool
        if let from = order.firstIndex(where: { $0.id == closedTab }),
           let to = order.firstIndex(where: { $0.id == tab.id }) {
            forward = to > from
        } else {
            forward = true
        }
        return .tab(pane, forward: forward)
    }
}
