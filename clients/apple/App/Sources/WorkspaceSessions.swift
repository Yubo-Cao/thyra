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
        VStack(alignment: .leading, spacing: 0) {
            if let tree = model.workspaces[item.server.id] {
                WorkspaceTabs(model: model, server: item.server, tree: tree, workspace: item.workspace,
                              item: item, route: route)
            }
        }
        .animation(SpringParameters.chrome, value: item.workspace.tabs.map { $0.panes.map(\.paneID) })
        .transition(reduced ? .opacity : .opacity.combined(with: .scale(scale: 0.94, anchor: .top)))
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
