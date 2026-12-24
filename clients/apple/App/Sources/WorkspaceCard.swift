import SwiftUI
import ThyraKit

struct WorkspaceCard: View {
    let model: AppEnvironment
    let item: WorkspaceDestination
    let route: NavigationMotion.Route
    @State private var visible = false
    @State private var text = ""
    @State private var loadedPane: String?
    @State private var splitTexts: [String: String] = [:]
    @State private var loadedSplitTab: String?

    private var showing: Bool {
        visible && model.sceneActive && model.panel == nil && !model.switching && !model.closing &&
            (route == .home ? !model.showTerminal && !model.overview : model.overview)
    }

    var body: some View {
        let preview = SessionPreview(item, model: model)
        let active = preview.tab != nil && preview.tab == model.selected
        let live = model.fake || model.workspaces[item.server.id]?.state == .connected
        let pane = preview.pane
        var faceText: String {
            #if DEBUG
            if model.fake, let session = model.tabs.first(where: { $0.id == preview.tab })?.session.backend as? FakeSession {
                return session.history.joined(separator: "\n")
            }
            #endif
            return loadedPane == pane?.paneID ? text : ""
        }
        // Cards stand side by side, so a nested one names where it is.
        let parents = model.workspaces[item.server.id]?.parents(of: item.workspace.id).map(\.title) ?? []
        let splitRow = preview.split(in: model)
        let latestActivity = splitRow?.panes.compactMap(\.lastActivity).max() ?? pane?.lastActivity
        let read = PreviewRead(pane: pane?.paneID, activity: latestActivity, ready: showing && live)
        VStack(alignment: .leading, spacing: 8) {
            Rectangle().fill(Color.terminalPaper)
                .aspectRatio(model.paneAspect, contentMode: .fit)
                .overlay {
                    ZoomAnchor(driver: model.navigation, id: item.id, route: route, preview: preview,
                               text: faceText, splitTexts: loadedSplitTab == splitRow?.id ? splitTexts : [:])
                }
                .clipShape(.rect(cornerRadius: ZoomGeometry.radius))
                .shadow(color: .black.opacity(0.12), radius: 6, y: 3)
                .onScrollVisibilityChange(threshold: 0.01) { visible = $0 }
                .preloads(pane, on: item.server, model: model)
                .task(id: read) {
                    guard read.ready, let pane,
                          !model.previews.isFresh(preview.tab, pane: pane, route: route, selected: model.selected,
                                                  activity: latestActivity) else { return }
                    if !model.fake {
                        do { try await model.previews.waitForRead(.workspace(item.id)) } catch { return }
                    }
                    guard showing, !Task.isCancelled else { return }
                    if let row = splitRow {
                        if !model.fake, let tree = model.workspaces[item.server.id], preview.layout(in: model) == nil {
                            _ = try? await tree.fetchLayout(pane.paneID)
                        }
                        var next: [String: String] = [:]
                        for sibling in row.panes {
                            guard showing, !Task.isCancelled else { return }
                            var single = preview
                            single.pane = sibling
                            if let value = await single.text(in: model) { next[sibling.paneID] = value }
                        }
                        guard showing, !Task.isCancelled else { return }
                        splitTexts = next
                        loadedSplitTab = row.id
                        if let primary = next[pane.paneID] {
                            text = primary
                            loadedPane = read.pane
                        }
                    } else {
                        guard let value = await preview.text(in: model), !Task.isCancelled else { return }
                        splitTexts = [:]
                        loadedSplitTab = nil
                        text = value
                        loadedPane = read.pane
                    }
                }
            HStack(spacing: 5) {
                if active { Image(systemName: "checkmark.circle.fill").foregroundStyle(Color.terminalAccent) }
                Text(sidebarText(item.workspace.title)).font(route == .home ? .title3.weight(.semibold) : .headline)
            }
            if route == .home {
                if let parent = parents.last {
                    Label("In " + sidebarText(parent), systemImage: "square.stack.3d.down.right")
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                WorkspaceStatus(workspace: item.workspace, live: live).font(.subheadline)
                    .padding(.trailing, 42)
            } else {
                Text(([item.server.name] + (item.workspace.group ?? "").split(separator: "/").map(String.init)
                      + parents)
                    .map(sidebarText).joined(separator: " / ")).font(.caption).foregroundStyle(.secondary)
            }
            let expanded = model.expanded(item, on: route)
            if route == .overview {
                HStack(spacing: 4) {
                    Text("\(item.workspace.tabs.count) \(item.workspace.tabs.count == 1 ? "tab" : "tabs")")
                        .font(.caption).foregroundStyle(.secondary)
                    if item.workspace.tabs.count > 1 && !active {
                        TreeChevron(collapsed: !expanded)
                    }
                }
            }
            // Expanded, the session rows below list every terminal with its status.
            if !expanded {
                ForEach(Array(item.workspace.tabs.enumerated()), id: \.element.id) { index, tab in
                    HStack(spacing: 4) {
                        ForEach(tab.panes) { pane in
                            AgentCharacter(brand: pane.brand, activity: live ? .classify(pane.state) : .unknown, id: pane.paneID)
                        }
                        Text(tab.name(at: index)).font(.subheadline)
                        Spacer(minLength: 0)
                        // One mark per tab: its most urgent agent.
                        let urgent = PaneActivity.mostUrgent(tab.panes)
                        if live && urgent != .unknown { ActivityMark(activity: urgent) }
                    }
                    .padding(.trailing, route == .home ? 42 : 0)
                }
            }
        }
        .animation(SpringParameters.chrome, value: item.workspace)
        .lineLimit(1)
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(cardLabel(live: live))
        .accessibilityValue(item.workspace.tabs.count > 1 && !(route == .overview && active)
            ? (model.expanded(item, on: route) ? "Expanded" : "Collapsed") : "")
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    // A lazy grid does not expose its offscreen children to a combining button.
    private func cardLabel(live: Bool) -> String {
        var parts = [sidebarText(item.workspace.title), sidebarText(item.server.name)]
        if !live { parts.append("Offline") }
        for (index, tab) in item.workspace.tabs.enumerated() {
            parts.append(tab.name(at: index))
            for pane in tab.panes {
                parts.append(pane.agentDescription)
                let state = PaneActivity.classify(pane.state ?? item.workspace.state)
                if live && state != .unknown { parts.append(pane.waitsFor == nil ? state.rawValue : pane.statusText) }
            }
        }
        if route == .home, let date = item.panes.compactMap(\.lastActivity).max() {
            parts.append("Last activity " + date.formatted(.relative(presentation: .numeric)))
        }
        return parts.joined(separator: ", ")
    }
}

struct NewWorkspaceTile: View {
    let aspect: CGFloat
    var body: some View {
        Rectangle().fill(Color.terminalAccent.opacity(0.08))
            .aspectRatio(aspect, contentMode: .fit)
            .clipShape(.rect(cornerRadius: ZoomGeometry.radius))
            .overlay {
                VStack(spacing: 10) {
                    Image(systemName: "plus").font(.title)
                    Text("New Workspace").font(.subheadline.weight(.medium))
                }.foregroundStyle(Color.terminalAccent)
            }
    }
}
