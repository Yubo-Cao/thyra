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
                WorkspaceStatus(workspace: item.workspace, live: live).font(.subheadline)
            } else {
                Text(sidebarText(item.server.name)).font(.caption).foregroundStyle(.secondary)
            }
            let expanded = model.expanded(item, on: route)
            if route == .overview {
                HStack(spacing: 4) {
                    Text("\(item.workspace.tabs.count) \(item.workspace.tabs.count == 1 ? "session" : "sessions")")
                        .font(.caption).foregroundStyle(.secondary)
                    if item.workspace.tabs.count > 1 && !active {
                        TreeChevron(collapsed: !expanded)
                    }
                }
            }
            // Expanded rows already show the tab title. Keep the agents and
            // status of every split member visible even when only one is focused.
            if expanded {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 40), spacing: 4)], alignment: .leading, spacing: 4) {
                    ForEach(item.panes) { pane in
                        HStack(spacing: 2) {
                            AgentMark(brand: pane.brand)
                            if live { activity(pane) }
                        }
                    }
                }
                .padding(.trailing, route == .home ? 42 : 0)
            } else {
                ForEach(item.workspace.tabs) { tab in
                    HStack(spacing: 4) {
                        ForEach(tab.panes) { pane in AgentMark(brand: pane.brand) }
                        let title = sidebarText(tab.title)
                        Text(Int(title) == nil ? title : "Tab " + title).font(.subheadline)
                        Spacer(minLength: 0)
                        if live {
                            ForEach(tab.panes) { pane in activity(pane) }
                        }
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
        for tab in item.workspace.tabs {
            parts.append(sidebarText(tab.title))
            for pane in tab.panes {
                parts.append(pane.agentDescription)
                let state = PaneActivity.classify(pane.state ?? item.workspace.state)
                if live && state != .unknown { parts.append(state.rawValue) }
            }
        }
        if route == .home, let date = item.panes.compactMap(\.lastActivity).max() {
            parts.append("Last activity " + date.formatted(.relative(presentation: .numeric)))
        }
        return parts.joined(separator: ", ")
    }

    @ViewBuilder private func activity(_ pane: ThyraWorkspaceModel.Pane) -> some View {
        let value = PaneActivity.classify(pane.state ?? item.workspace.state)
        if value != .unknown { ActivityMark(activity: value) }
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
