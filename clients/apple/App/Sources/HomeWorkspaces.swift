import SessionKit
import SwiftUI
import ThyraKit

/// Keep server and workspace order stable as timestamps and agent states change.
struct HomeIndex {
    enum Section: String {
        case workspaces = "Workspaces", recent = "Recent Sessions", hosts = "SSH Hosts", device = "On This Device"
        var title: String { rawValue }
    }
    struct Group: Identifiable {
        let server: ThyraServerProfile
        let items: [WorkspaceDestination]
        var id: UUID { server.id }
    }
    let groups: [Group]
    let recent: [OpenTerminal]
    let hosts: [SSHHostProfile]
    let sections: [Section]

    @MainActor init(_ model: AppEnvironment, search: String) {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        func matches(_ text: String) -> Bool { query.isEmpty || text.localizedCaseInsensitiveContains(query) }
        groups = model.settings.value.servers.compactMap { server in
            let all = matches(server.name + " " + (server.origin.host ?? ""))
            let items = model.visibleWorkspaces(on: server, includeGhost: true).filter { workspace in
                all || matches(workspace.title) || workspace.tabs.contains { tab in
                    matches(tab.title) || tab.panes.contains {
                        matches($0.sessionName + " " + $0.title + " " + $0.agentDescription)
                    }
                }
            }
            guard all || !items.isEmpty else { return nil }
            return Group(server: server, items: items.map { WorkspaceDestination(server: server, workspace: $0) })
        }
        recent = model.recent.filter { matches($0.title) }
        hosts = model.settings.value.hosts.filter { matches($0.name + " " + $0.host + " " + $0.user) }
        var order: [Section] = []
        if query.isEmpty || !groups.isEmpty { order.append(.workspaces) }
        if !recent.isEmpty { order.append(.recent) }
        if query.isEmpty || !hosts.isEmpty { order.append(.hosts) }
        if matches("Local Shell") { order.append(.device) }
        sections = order
    }
}

struct HomeWorkspace: View {
    let model: AppEnvironment
    let item: WorkspaceDestination
    let tree: ThyraWorkspaceModel
    @Environment(\.windowLayout) private var layout
    private var expanded: Bool { model.expanded(item, on: .home) }
    @State private var draft = ""
    @State private var rename = false
    @State private var close = false
    @State private var naming = false

    var body: some View {
        let workspace = item.workspace
        let panes = item.panes
        let title = sidebarText(workspace.title)
        VStack(spacing: 0) {
            Group {
                if layout.cards {
                    ZStack(alignment: .bottomTrailing) {
                        Button { model.tapWorkspace(item, on: .home) } label: {
                            WorkspaceCard(model: model, item: item, route: .home)
                        }
                        .disabled(panes.isEmpty)
                        .accessibilityIdentifier("home." + workspace.id)
                        .hoverEffect(.lift)
                        .focusable()
                        HStack(spacing: 0) {
                            NestedToggle(model: model, item: item, tree: tree)
                            disclosure(title)
                        }
                    }
                } else {
                    HStack(spacing: 4) {
                        Button { model.tapWorkspace(item, on: .home) } label: {
                            HStack(spacing: 12) {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(title).font(.body.weight(.semibold))
                                    WorkspaceStatus(workspace: workspace, live: tree.state == .connected || model.fake).font(.caption)
                                }
                                Spacer(minLength: 0)
                                HStack(spacing: 4) {
                                    ForEach(panes.prefix(3)) { pane in
                                        AgentCharacter(brand: pane.brand, activity: .classify(pane.state), id: pane.paneID)
                                            .accessibilityHidden(false).accessibilityLabel(pane.agentDescription)
                                    }
                                    if panes.count > 3 { Text("+\(panes.count - 3)").font(.caption) }
                                }
                            }
                            .lineLimit(1)
                            .padding(.vertical, 10)
                            .contentShape(Rectangle())
                            .background(ZoomAnchor(driver: model.navigation, id: item.id, route: .home))
                            .preloads(expanded ? nil : SessionPreview(item, model: model).pane, on: item.server, model: model)
                        }
                        .disabled(panes.isEmpty)
                        .accessibilityIdentifier("home." + workspace.id)
                        NestedToggle(model: model, item: item, tree: tree)
                        disclosure(title)
                    }
                }
            }
            .buttonStyle(.plain)
            .contextMenu {
                Button("New Tab", systemImage: "plus.rectangle") { model.start(.shell, in: item) }
                Button("Rename Workspace", systemImage: "pencil") { draft = title; rename = true }
                if tree.canArrange || model.fake {
                    MoveToFolder(tree: tree, current: workspace.group ?? "", naming: $naming, action: file)
                    NestWorkspace(model: model, tree: tree, workspace: workspace)
                }
                Button(role: .destructive) { close = true } label: {
                    Label {
                        Text("Close Workspace")
                        Text("End all sessions on \(item.server.name)")
                    } icon: {
                        Image(systemName: "xmark.octagon")
                    }
                }
            }
            .workspaceRow(model, item.server, .workspace(workspace.id), sideways: layout.cards)
            .swipeActions(allowsFullSwipe: false) {
                Button("Close", role: .destructive) { close = true }
                Button("Rename") { draft = title; rename = true }.tint(.terminalAccent)
            }
            .swipeActions(edge: .leading) {
                Button("New Tab", systemImage: "plus") { model.start(.shell, in: item) }.tint(.terminalAccent)
            }
            .alert("Rename Workspace", isPresented: $rename) {
                TextField("Workspace name", text: $draft)
                Button("Cancel", role: .cancel) {}
                Button("Save") { change { try await tree.renameWorkspace(workspace.id, title: sidebarText(draft)) } }
                    .disabled(sidebarText(draft).isEmpty)
            }
            .newFolder(isPresented: $naming, action: file)
            .alert("Close \(title)?", isPresented: $close) {
                Button("Cancel", role: .cancel) {}
                Button("Close Workspace", role: .destructive) { change { try await tree.closeWorkspace(workspace.id) } }
            } message: { Text("This closes the workspace on \(item.server.name) for everyone.") }
            if layout.cards && expanded {
                WorkspaceSessions(model: model, item: item, route: .home)
                    .padding(.vertical, 6)
            }
        }
        .disabled(model.ghost?.workspace?.id == item.id)
        .opacity(model.ghost?.workspace?.id == item.id ? 0.5 : 1)
    }

    private func file(in folder: String) {
        model.arrange(tree) { try await tree.file(item.workspace.id, in: folder) }
    }

    private func disclosure(_ title: String) -> some View {
        Button { model.disclose(item, on: .home) } label: {
            TreeChevron(collapsed: !expanded).frame(width: 44, height: 48).contentShape(Rectangle())
        }
        .accessibilityLabel("Tabs in " + title)
        .accessibilityValue(expanded ? "Expanded" : "Collapsed")
    }

    private func change(_ action: @escaping @MainActor () async throws -> Void) {
        Task {
            guard model.workspaces[item.server.id] === tree, tree.state == .connected else {
                model.error = "Reconnect to \(item.server.name) to change this workspace."
                return
            }
            do { try await action() } catch { model.error = error.localizedDescription }
        }
    }
}

struct WorkspaceStatus: View {
    let workspace: ThyraWorkspaceModel.Workspace
    let live: Bool

    var body: some View {
        let panes = workspace.tabs.flatMap(\.panes)
        let activity = PaneActivity.summary(workspace).first?.activity ?? .classify(panes.first?.state)
        let background = panes.filter { PaneActivity.classify($0.state) == .background }
        let waits = background.allSatisfy { $0.waitsFor != nil } ? background.first : nil
        HStack(spacing: 5) {
            if live, activity != .unknown {
                ActivityMark(activity: activity).accessibilityHidden(true)
                Text(activity == .background ? waits?.statusText ?? activity.rawValue : activity.rawValue)
            } else if !live { Text("Offline") }
            if !live || activity != .unknown { separator }
            Text("\(workspace.tabs.count) \(workspace.tabs.count == 1 ? "tab" : "tabs")")
            if let date = panes.compactMap(\.lastActivity).max() {
                separator
                Text(date, format: .relative(presentation: .numeric, unitsStyle: .abbreviated))
                    .monospacedDigit()
                    .accessibilityLabel("Last activity \(date.formatted(.relative(presentation: .numeric)))")
            }
        }
        .foregroundStyle(.secondary)
        .contentTransition(.opacity)
        .animation(SpringParameters.chrome, value: workspace)
    }

    private var separator: some View {
        Circle().frame(width: 2, height: 2).accessibilityHidden(true)
    }
}
