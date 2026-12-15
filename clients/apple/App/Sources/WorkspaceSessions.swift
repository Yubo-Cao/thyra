import SwiftUI
import ThyraKit

extension AppEnvironment {
    func expanded(_ item: WorkspaceDestination, on route: NavigationMotion.Route) -> Bool {
        if route == .overview, overviewLanding == item.id { return true }
        if item.workspace.tabs.count > 1 { return !settings.collapsedWorkspaces.contains(item.disclosureKey) }
        return route == .home && disclosedSingles.contains(item.id)
    }

    func disclose(_ item: WorkspaceDestination, on route: NavigationMotion.Route) {
        var spring = SpringParameters.chrome
        #if DEBUG
        if fake && ProcessInfo.processInfo.arguments.contains("--expand-strip") { spring = spring.speed(0.2) }
        #endif
        withAnimation(spring) {
            let collapse = expanded(item, on: route)
            if overviewLanding == item.id { overviewLanding = nil }
            if item.workspace.tabs.count > 1 {
                if collapse { settings.collapsedWorkspaces.insert(item.disclosureKey) }
                else { settings.collapsedWorkspaces.remove(item.disclosureKey) }
            } else if collapse {
                disclosedSingles.remove(item.id)
            } else {
                disclosedSingles.insert(item.id)
            }
        }
    }

    func tapWorkspace(_ item: WorkspaceDestination, on route: NavigationMotion.Route) {
        if route == .overview, showTerminal, destination(for: current)?.id == item.id {
            navigation.dismissOverview()
        } else if item.workspace.tabs.count == 1 {
            navigation.zoom(item)
        } else if !item.workspace.tabs.isEmpty {
            disclose(item, on: route)
        }
    }
}

struct WorkspaceSessions: View {
    let model: AppEnvironment
    let item: WorkspaceDestination
    let route: NavigationMotion.Route
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        VStack(spacing: 6) {
            ForEach(item.workspace.tabs) { tab in
                if let tree = model.workspaces[item.server.id], let pane = target(tab) {
                    let entry = item.session(tab, pane: pane)
                    PaneRow(model: model, server: item.server, tree: tree, pane: pane,
                            tabTitle: sidebarText(tab.title), single: true, entry: entry, route: route)
                        .id(pane.paneID)
                        .transition(.opacity)
                }
            }
        }
        .buttonStyle(.plain)
        .animation(SpringParameters.chrome, value: item.workspace.tabs.map(\.id))
        .transition(reduced ? .opacity : .opacity.combined(with: .scale(scale: 0.94, anchor: .top)))
    }

    private func target(_ tab: ThyraWorkspaceModel.Tab) -> ThyraWorkspaceModel.Pane? {
        tab.panes.first { $0.paneID == tab.focusedPaneID } ?? tab.panes.first
    }
}

extension WorkspaceDestination {
    var disclosureKey: String { server.id.uuidString + "/" + workspace.id }

    func session(_ tab: ThyraWorkspaceModel.Tab, pane: ThyraWorkspaceModel.Pane) -> Self {
        var subset = workspace
        var selected = tab
        selected.focusedPaneID = pane.paneID
        subset.tabs = [selected]
        return Self(server: server, workspace: subset)
    }
}

/// A session preview owns its own view. A cached face belongs to the
/// outer card, and cannot be mounted in two slots on the same route.
struct SessionFace: View {
    let model: AppEnvironment
    let item: WorkspaceDestination
    let pane: ThyraWorkspaceModel.Pane
    let route: NavigationMotion.Route
    @State private var text = ""
    @State private var onscreen = false

    var body: some View {
        let preview = SessionPreview(item, model: model, pane: pane)
        let key = AnchorKey.pane(item.server.id, pane.paneID)
        let tree = model.workspaces[item.server.id]
        let visible = onscreen && (model.fake || tree?.state == .connected) && model.sceneActive && !model.switching && !model.closing && model.panel == nil &&
            (route == .overview ? model.overview : !model.showTerminal && !model.overview)
        let read = PreviewRead(pane: pane.paneID, activity: pane.lastActivity, ready: visible)
        ZoomAnchor(driver: model.navigation, id: item.id, route: route, key: key, preview: preview, text: text)
            .frame(width: 52, height: 46)
            .clipShape(.rect(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(.quaternary))
            .onScrollVisibilityChange(threshold: 0.01) { onscreen = $0 }
            .task(id: read) {
                guard read.ready else { return }
                if let tab = item.workspace.tabs.first, tab.panes.count > 1, !model.fake,
                   tree?.layout(forTab: tab.id) == nil { _ = try? await tree?.fetchLayout(pane.paneID) }
                if !model.fake {
                    do { try await model.previews.waitForRead(key) } catch { return }
                }
                if let result = await preview.text(in: model), !Task.isCancelled { text = result }
            }
    }
}

struct SplitMap: View {
    let tab: ThyraWorkspaceModel.Tab
    let tree: ThyraWorkspaceModel
    let active: String

    var body: some View {
        let rects = tree.layout(forTab: tab.id).map { StageLayout($0).rects }
        Canvas { context, size in
            let width = 1 / CGFloat(max(1, tab.panes.count))
            for (index, pane) in tab.panes.enumerated() {
                let rect = rects?[pane.paneID] ?? CGRect(x: CGFloat(index) * width, y: 0, width: width, height: 1)
                let tile = rect.applying(.init(scaleX: size.width, y: size.height)).insetBy(dx: 1, dy: 1)
                context.fill(Path(roundedRect: tile, cornerRadius: 2),
                             with: .color(pane.paneID == active ? .terminalAccent : .secondary.opacity(0.4)))
            }
        }
        .frame(width: 26, height: 20)
        .accessibilityLabel("\(tab.panes.count) panes")
    }
}
