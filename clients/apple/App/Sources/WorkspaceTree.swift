import SessionKit
import SwiftUI
import ThyraKit

extension AppEnvironment {
    func openSession(for pane: ThyraWorkspaceModel.Pane, on server: ThyraServerProfile) -> OpenTerminal? {
        tabs.first { tab in
            let descriptor = tab.session.descriptor
            guard !tab.ended, descriptor.kind == .thyra, descriptor.profileID == server.id else { return false }
            if let id = tab.paneID { return id == pane.paneID }
            return descriptor.target == pane.id
        }
    }

    func showPane(_ pane: ThyraWorkspaceModel.Pane, on server: ThyraServerProfile) {
        if let stage = stage(for: pane, server: server.id) {
            if selected != stage.id || !showTerminal { select(stage.id) }
            stage.activate(pane.paneID)
            panel = nil
        } else if let existing = openSession(for: pane, on: server) {
            select(existing.id)
            panel = nil
        } else {
            open(.pane(pane, server: server), paneID: pane.paneID)
        }
    }

    /// Whether the window shows this terminal: a split's active region, or a lone pane.
    func isSelected(_ pane: ThyraWorkspaceModel.Pane, on server: ThyraServerProfile) -> Bool {
        guard let selected else { return false }
        if let stage = stage(for: pane, server: server.id) { return stage.id == selected && stage.active == pane.paneID }
        return openSession(for: pane, on: server)?.id == selected
    }
}

struct TreeChevron: View {
    let collapsed: Bool
    var body: some View {
        Image(systemName: "chevron.forward")
            .rotationEffect(.degrees(collapsed ? 0 : 90))
            .font(.caption2.weight(.bold)).foregroundStyle(.secondary).frame(width: 12)
            .accessibilityHidden(true)
    }
}

struct ServerTree: View {
    let model: AppEnvironment
    let server: ThyraServerProfile
    let tree: ThyraWorkspaceModel

    var body: some View {
        if tree.state == .connected, tree.workspaceRows.isEmpty {
            Text("No workspaces").font(.footnote).foregroundStyle(.secondary)
        }
        let rows = WorkspaceFolderRow.outline(tree.workspaceRows, collapsed: model.collapsedFolders(on: server), group: \.group,
                                              id: \.id, parent: \.parent)
        ForEach(rows, id: \.id) { row in
            switch row {
            case .folder(let folder, let count):
                FolderRow(model: model, server: server, tree: tree, folder: folder, count: count)
            case .item(let row, let depth, let nested):
                WorkspaceRows(model: model, server: server, tree: tree, row: row, nested: nested)
                    .padding(.leading, CGFloat(depth) * FolderMetrics.indent)
            }
        }
    }
}

extension WorkspaceFolderRow where Item == ThyraWorkspaceModel.WorkspaceRow {
    var id: String {
        switch self {
        case .folder(let folder, _): "folder:" + folder.path
        case .item(let row, _, _): row.id
        }
    }
}

private struct WorkspaceRows: View {
    let model: AppEnvironment
    let server: ThyraServerProfile
    let tree: ThyraWorkspaceModel
    @Environment(\.sidebarRowHeight) private var sidebarRowHeight
    let row: ThyraWorkspaceModel.WorkspaceRow
    private var workspace: ThyraWorkspaceModel.Workspace { row.value }
    let nested: Int
    @State private var folded = false

    var body: some View {
        // A parent folds with what is nested in it, wherever the list shows it.
        let collapsed = nested > 0 ? model.hidesNested(in: workspace.id, on: server) : folded
        Group {
            Button {
                if nested > 0 { model.toggleNested(in: workspace.id, on: server) }
                else { withAnimation(SpringParameters.chrome) { folded.toggle() } }
            } label: {
                HStack(spacing: 6) {
                    TreeChevron(collapsed: collapsed)
                    Text(sidebarText(workspace.title)).font(.subheadline.bold()).lineLimit(1)
                    if collapsed && nested > 0 { NestedCount(count: nested) }
                    Spacer(minLength: 0)
                    if tree.state == .connected || model.fake {
                        ForEach(PaneActivity.summary(workspace), id: \.activity) { item in
                            HStack(spacing: 1) {
                                ActivityMark(activity: item.activity)
                                if let count = item.count {
                                    Text(count, format: .number).monospacedDigit().font(.footnote)
                                }
                            }.fixedSize()
                        }
                    }
                }
                .padding(.horizontal, 6)
                .frame(minHeight: sidebarRowHeight)
                .contentShape(Rectangle())
            }
            .accessibilityValue(collapsed ? "Collapsed" : "Expanded")
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("workspace." + workspace.id)
            .workspaceRow(model, server, .workspace(workspace.id))
            if !collapsed {
                WorkspaceTabs(model: model, server: server, tree: tree, workspace: workspace, bottom: TreeSpacing.workspace)
            }
        }
        .buttonStyle(.plain)
    }
}

/// Space sets tabs apart, and workspaces more so; nothing within a tab.
enum TreeSpacing {
    static let tab: CGFloat = 8
    static let workspace: CGFloat = 14
}

/// Every terminal is a session row with its own name and its tab's name right
/// above: a line in the row, or a heading over the sessions of a split tab.
/// Home and the overview pass their destination so a row zooms into its session.
struct WorkspaceTabs: View {
    let model: AppEnvironment
    let server: ThyraServerProfile
    let tree: ThyraWorkspaceModel
    let workspace: ThyraWorkspaceModel.Workspace
    var item: WorkspaceDestination?
    var route: NavigationMotion.Route = .home
    /// Space under the last session.
    var bottom: CGFloat = 0

    // A List drags whole rows, so each session is one, with the heading above
    // it in the first.
    var body: some View {
        ForEach(Array(workspace.tabs.enumerated()), id: \.element.id) { index, tab in
            let name = tab.name(at: index)
            let split = tab.panes.count > 1
            ForEach(tab.panes) { pane in
                let first = pane.id == tab.panes.first?.id
                VStack(spacing: 0) {
                    if split, first {
                        TabHeader(model: model, server: server, tab: tab, name: name, item: item)
                    }
                    SessionRow(model: model, server: server, tree: tree, workspace: workspace.id, tab: tab,
                               tabName: split || workspace.names(tab) ? name : nil, pane: pane,
                               item: item, route: route)
                }
                .padding(.top, index > 0 && first ? TreeSpacing.tab : 0)
                .padding(.bottom, tab.id == workspace.tabs.last?.id && pane.id == tab.panes.last?.id ? bottom : 0)
                .workspaceDrop(model, server, .sessions(workspace.id))
            }
        }
    }
}

/// A tab's heading. Tapping it opens the tab on its focused session.
struct TabHeader: View {
    let model: AppEnvironment
    let server: ThyraServerProfile
    let tab: ThyraWorkspaceModel.Tab
    let name: String
    var item: WorkspaceDestination?
    @Environment(\.sidebarRowHeight) private var sidebarRowHeight

    var body: some View {
        let current = tab.panes.contains { model.isSelected($0, on: server) }
        let count = tab.panes.count
        Button(action: open) {
            HStack(spacing: 7) {
                // Tab and session names share one left edge, past the mark.
                AgentMark(brand: .shell).hidden().frame(height: 0)
                Text(name).font(.caption).foregroundStyle(current ? .primary : .secondary)
                Text(count, format: .number).font(.caption2).monospacedDigit().foregroundStyle(.tertiary)
                Spacer(minLength: 0)
            }
            .lineLimit(1)
            .padding(.leading, item == nil ? 30 : 12).padding(.trailing, 6)
            .frame(minHeight: sidebarRowHeight * 0.7, alignment: .bottom)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(tab.focusedPane == nil)
        .accessibilityIdentifier("tab." + tab.id)
        .accessibilityLabel(name)
        .accessibilityValue("\(count) sessions")
        .accessibilityHint("Opens the tab")
        .accessibilityAddTraits(current ? [.isHeader, .isSelected] : .isHeader)
    }

    private func open() {
        guard let pane = tab.focusedPane else { return }
        if let item { model.navigation.zoom(item.session(tab, pane: pane), from: .pane(server.id, pane.paneID)) }
        else { model.showPane(pane, on: server) }
    }
}

/// One terminal: what runs there, the session's own name, with its tab's above
/// when it has the tab to itself, and its agent's status. The sidebar opens it;
/// home and the overview zoom into it.
struct SessionRow: View {
    let model: AppEnvironment
    let server: ThyraServerProfile
    let tree: ThyraWorkspaceModel
    let workspace: String
    let tab: ThyraWorkspaceModel.Tab
    /// Nil for a workspace's only tab until someone names it.
    let tabName: String?
    let pane: ThyraWorkspaceModel.Pane
    var item: WorkspaceDestination?
    var route: NavigationMotion.Route = .home
    @Environment(\.sidebarRowHeight) private var sidebarRowHeight
    @State private var renaming = false
    @State private var draft = ""

    private var highlight: Color { item == nil ? Color.terminalAccent.opacity(0.18) : Color.primary.opacity(0.07) }

    var body: some View {
        let name = pane.sessionName
        let split = tab.panes.count > 1
        let selected = model.isSelected(pane, on: server)
        let open = model.openSession(for: pane, on: server) != nil || model.stage(for: pane, server: server.id) != nil
        let live = tree.state == .connected || model.fake
        let activity = PaneActivity.classify(pane.state)
        let agent = pane.brand != .shell
        let entry = item?.session(tab, pane: pane)
        Button {
            if let entry { model.navigation.zoom(entry, from: .pane(server.id, pane.paneID)) }
            else { model.showPane(pane, on: server) }
        } label: {
            HStack(spacing: 7) {
                AgentCharacter(brand: pane.brand, activity: live ? activity : .unknown, id: pane.paneID)
                let names = VStack(alignment: .leading, spacing: 0) {
                    if !split, let tabName { Text(tabName).font(.caption).foregroundStyle(.secondary) }
                    Text(name).fontWeight(selected ? .semibold : .regular)
                }
                if live, pane.waitsFor != nil {
                    // Only where it leaves the name some room.
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 7) {
                            names.frame(minWidth: 110, idealWidth: 110, maxWidth: .infinity, alignment: .leading)
                            Text(pane.statusText).font(.caption2).foregroundStyle(.secondary).fixedSize()
                        }
                        names.frame(maxWidth: .infinity, alignment: .leading)
                    }
                } else {
                    names
                    Spacer(minLength: 0)
                }
                if live, agent ? activity != .unknown : ![.idle, .unknown].contains(activity) {
                    ActivityMark(activity: activity).fixedSize()
                }
            }
            .font(.subheadline).lineLimit(1)
            .padding(.leading, item == nil ? 30 : 12).padding(.trailing, 6)
            .padding(.vertical, !split && tabName != nil ? 4 : 0)
            // A split tab's first session stays close to its heading.
            .frame(minHeight: split && pane.id == tab.panes.first?.id ? sidebarRowHeight * 0.85 : sidebarRowHeight)
            .background {
                // The zoom lands on the row itself; there is no thumbnail.
                if let entry {
                    ZoomAnchor(driver: model.navigation, id: entry.id, route: route, key: .pane(server.id, pane.paneID))
                        .allowsHitTesting(false)
                }
            }
            // The sidebar marks the window's session in the accent; home and the
            // overview list destinations, so the current one is only shaded.
            .background(selected ? highlight : .clear, in: .rect(cornerRadius: 6))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .preloads(pane, on: server, model: model, enabled: route == .home || model.overview)
        .accessibilityIdentifier("pane." + pane.id)
        .accessibilityLabel([name, agent ? pane.agentDescription : nil, tabName].compactMap { $0 }.joined(separator: ", "))
        .accessibilityValue(
            [
                live ? (activity == .unknown ? (agent ? pane.state : nil) : pane.statusText) : "Offline",
                live ? pane.waitsFor?.joined(separator: ", ") : nil,
                pane.focused ? "Focused" : nil, open ? "Open" : nil,
            ]
            .compactMap { $0 }.joined(separator: ", ")
        )
        .accessibilityAddTraits(selected ? .isSelected : [])
        .contextMenu {
            if live, let jobs = pane.waitsFor {
                Section(pane.statusText) { ForEach(jobs, id: \.self) { Text($0) } }
            }
            Button("Rename Pane", systemImage: "pencil") {
                draft = pane.label ?? name
                renaming = true
            }
            MoveToWorkspace(model: model, tree: tree, paneID: pane.paneID)
            Button("Split Right", systemImage: "rectangle.split.2x1") {
                perform { try await tree.splitPane(pane.paneID, vertical: true) }
            }
            Button("Split Down", systemImage: "rectangle.split.1x2") {
                perform { try await tree.splitPane(pane.paneID, vertical: false) }
            }
            Button("Toggle Zoom", systemImage: "arrow.up.left.and.arrow.down.right") {
                perform { try await tree.zoomPane(pane.paneID) }
            }
            Button(role: .destructive) {
                model.requestTerminate(pane: pane, on: server, isSplitPane: split)
            } label: {
                Label {
                    Text(split ? "Terminate Pane" : "Terminate Session")
                    Text("End process on \(server.name)")
                } icon: {
                    Image(systemName: "xmark.octagon")
                }
            }
        }
        .opacity(tree.moving.contains(pane.paneID) ? 0.4 : 1)
        .workspaceDrag(model, server, .pane(pane.paneID, workspace: workspace))
        .alert("Rename Pane", isPresented: $renaming) {
            TextField("Automatic title", text: $draft)
            Button("Cancel", role: .cancel) {}
            Button("Save") {
                let label = draft.trimmingCharacters(in: .whitespacesAndNewlines)
                perform { try await tree.renamePane(pane.paneID, title: label.isEmpty ? nil : label) }
            }
        }
    }

    private func perform(_ action: @escaping @MainActor () async throws -> Void) {
        Task {
            guard model.workspaces[server.id] === tree, tree.state == .connected else {
                model.error = "Reconnect to \(server.name) to change this pane."
                return
            }
            do { try await action() } catch { model.error = error.localizedDescription }
        }
    }
}
