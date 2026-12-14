import SwiftUI
import ThyraKit

struct WorkspaceCard: View {
    let model: AppEnvironment
    let item: WorkspaceDestination
    let route: NavigationMotion.Route
    @State private var visible = false
    @State private var text = ""
    @State private var loadedPane: String?

    private struct Read: Equatable {
        let pane: String?
        let activity: Date?
        let ready: Bool
    }

    private var showing: Bool {
        visible && model.sceneActive && model.panel == nil && !model.switching &&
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
        let read = Read(pane: pane?.paneID, activity: pane?.lastActivity, ready: showing && live)
        VStack(alignment: .leading, spacing: 8) {
            Rectangle().fill(Color.terminalPaper)
                .aspectRatio(model.paneAspect, contentMode: .fit)
                .overlay {
                    ZoomAnchor(driver: model.navigation, id: item.id, route: route, preview: preview,
                               text: faceText)
                }
                .clipShape(.rect(cornerRadius: ZoomGeometry.radius))
                .shadow(color: .black.opacity(0.12), radius: 6, y: 3)
                .onScrollVisibilityChange(threshold: 0.01) { visible = $0 }
                .task(id: read) {
                    guard read.ready, pane != nil,
                          !active || model.previews.snapshot(preview.tab, route: route) == nil else { return }
                    if !model.fake {
                        do { try await model.previews.waitForRead(item.id) } catch { return }
                    }
                    guard showing, let value = await preview.text(in: model), !Task.isCancelled else { return }
                    text = value
                    loadedPane = read.pane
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
            if route == .overview {
                HStack(spacing: 4) {
                    ForEach(item.panes.prefix(3)) { pane in AgentMark(brand: pane.brand) }
                    Text("\(item.workspace.tabs.count) \(item.workspace.tabs.count == 1 ? "session" : "sessions")")
                        .font(.caption).foregroundStyle(.secondary)
                    if item.workspace.tabs.count > 1 && !active {
                        TreeChevron(collapsed: !model.expanded(item, on: route))
                    }
                }
            }
        }
        .animation(SpringParameters.chrome, value: item.workspace)
        .lineLimit(1)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(active ? .isSelected : [])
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
