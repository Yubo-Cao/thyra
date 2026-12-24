import SessionKit
import SwiftUI
import ThyraKit

struct WorkspaceDestination: Identifiable {
    struct ID: Hashable {
        let server: UUID
        let workspace: String
    }

    let server: ThyraServerProfile
    let workspace: ThyraWorkspaceModel.Workspace
    var id: ID { ID(server: server.id, workspace: workspace.id) }
    var panes: [ThyraWorkspaceModel.Pane] { workspace.tabs.flatMap(\.panes) }

    func contains(_ descriptor: SessionDescriptor?) -> Bool {
        descriptor?.kind == .thyra && descriptor?.profileID == server.id &&
            panes.contains { $0.id == descriptor?.target }
    }

    func destination(recent: [SessionDescriptor]) -> ThyraWorkspaceModel.Pane? {
        let all = panes
        for session in recent where session.kind == .thyra && session.profileID == server.id {
            if let match = all.first(where: { $0.id == session.target }) { return match }
        }
        return all.first(where: \.focused) ?? all.first
    }

    static func neighbor(in list: [Self], of current: SessionDescriptor?, forward: Bool) -> Self? {
        let available = list.filter { !$0.panes.isEmpty }
        guard let index = available.firstIndex(where: { $0.contains(current) }) else {
            return forward ? available.first : available.last
        }
        guard available.count > 1 else { return nil }
        return available[(index + (forward ? 1 : -1) + available.count) % available.count]
    }
}

extension AppEnvironment {
    var destinations: [WorkspaceDestination] {
        settings.value.servers.flatMap { server in
            visibleWorkspaces(on: server).map { WorkspaceDestination(server: server, workspace: $0) }
        }
    }

    func visibleWorkspaces(on server: ThyraServerProfile, includeGhost: Bool = false) -> [ThyraWorkspaceModel.Workspace] {
        // The order the lists show, so a swipe goes to the next one on screen.
        let ordered = WorkspaceFolderRow.outline(workspaces[server.id]?.workspaces ?? []) { $0.group ?? "" }
            .compactMap { row in if case .item(let workspace, _) = row { workspace } else { nil } }
        var result = ordered.compactMap { item -> ThyraWorkspaceModel.Workspace? in
            guard !closedPanes.isEmpty else { return item }
            var row = item
            row.tabs = item.tabs.compactMap { tab in
                var filtered = tab
                filtered.panes.removeAll { closedPanes.contains(PaneKey(server: server.id, pane: $0.paneID)) }
                return filtered.panes.isEmpty ? nil : filtered
            }
            return row.tabs.isEmpty && !item.tabs.isEmpty ? nil : row
        }
        if includeGhost, let ghost, let item = ghost.workspace, item.server.id == server.id,
           !result.contains(where: { $0.id == item.workspace.id }) {
            result.insert(item.workspace, at: min(ghost.index, result.count))
        }
        return result
    }

    func enter(_ destination: WorkspaceDestination) {
        overview = false
        let recent = tabs.filter { !$0.ended }.sorted { $0.lastSelected > $1.lastSelected }
        guard let pane = destination.destination(recent: recent.map(routingDescriptor)) else { return }
        if let current, openSession(for: pane, on: destination.server) === current { showTerminal = true }
        else { showPane(pane, on: destination.server) }
    }
}

struct WorkspaceOverview: View {
    let model: AppEnvironment
    @Environment(\.windowLayout) private var layout
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var closingWorkspace: WorkspaceDestination?

    var body: some View {
        let items = model.destinations
        let active = model.overview ? model.overviewLanding : model.destination(for: model.current)?.id
        let minimum: CGFloat = typeSize.isAccessibilitySize ? 290 : (layout.regular ? 240 : 152)
        let spacing: CGFloat = layout.regular ? 20 : 16
        let columns = layout.columns(minimum: minimum, spacing: spacing)
        Group {
            VStack(spacing: 0) {
                HStack(spacing: 12) {
                    Text("Workspaces").font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
                        .minimumScaleFactor(0.65).lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                        .accessibilityIdentifier("workspace.heading")
                        .onTapGesture { model.navigation.dismissOverview() }
                    Button("New Session", systemImage: "plus.rectangle.on.rectangle") { model.start(.shell) }
                        .accessibilityIdentifier("workspace.newSession")
                    Button(model.showTerminal ? "Return to Terminal" : "Connections", systemImage: model.showTerminal ? "checkmark" : "house") { model.navigation.dismissOverview() }
                }
                .buttonStyle(.glass).labelStyle(.iconOnly).controlSize(.large)
                .padding(.horizontal, 18).padding(.vertical, 14)
                ScrollViewReader { scroll in
                    ScrollView {
                        if items.isEmpty {
                            ContentUnavailableView("No Workspaces", systemImage: "square.grid.2x2",
                                description: Text("Connect to a Thyra server to see its workspaces."))
                        }
                        LazyVGrid(columns: Array(repeating: .init(.flexible(), spacing: spacing, alignment: .top), count: columns),
                                  spacing: 24) {
                            ForEach(items) { item in
                                VStack(spacing: 10) {
                                    Button { model.tapWorkspace(item, on: .overview) } label: {
                                        WorkspaceCard(model: model, item: item, route: .overview)
                                    }
                                    .disabled(item.panes.isEmpty)
                                    .accessibilityIdentifier("overview." + item.workspace.id)
                                    .contextMenu {
                                        Button("New Tab", systemImage: "plus.rectangle") { model.start(.shell, in: item) }
                                        Button(role: .destructive) { closingWorkspace = item } label: {
                                            Label {
                                                Text("Close Workspace")
                                                Text("End all sessions on \(item.server.name)")
                                            } icon: {
                                                Image(systemName: "xmark.octagon")
                                            }
                                        }
                                    }
                                    .workspaceRow(model, item.server, .workspace(item.workspace.id), sideways: true)
                                    if model.expanded(item, on: .overview) {
                                        WorkspaceSessions(model: model, item: item, route: .overview)
                                    }
                                }
                                .transition(.workspace())
                            }
                            Button { model.start(nil) } label: {
                                NewWorkspaceTile(aspect: model.paneAspect)
                            }.accessibilityIdentifier("workspace.new")
                        }
                        .buttonStyle(.plain)
                        .padding(layout.regular ? layout.margin : 18)
                        .animation(model.switching ? nil : .smooth(duration: 0.35), value: items.map(\.id))
                        // Keep the grid still under a moving zoom. A selection
                        // committed during handoff becomes scrollable at rest.
                        .onChange(of: model.switching ? nil : active, initial: true) { _, value in
                            guard let value else { return }
                            if model.overview {
                                withAnimation(SpringParameters.chrome) { scroll.scrollTo(value) }
                            } else {
                                scroll.scrollTo(value)
                            }
                        }
                    }
                    .scrollBounceBehavior(.basedOnSize)
                    .background {
                        Color.clear.contentShape(Rectangle()).onTapGesture { model.navigation.dismissOverview() }
                    }
                }
            }
            .frame(maxWidth: 1260, maxHeight: .infinity, alignment: .top)
            .frame(maxWidth: .infinity)
        }
        .background(Color(uiColor: .systemGroupedBackground).ignoresSafeArea())
        .alert(
            closingWorkspace.map { "Close \(sidebarText($0.workspace.title))?" } ?? "Close Workspace?",
            isPresented: Binding(
                get: { closingWorkspace != nil },
                set: { if !$0 { closingWorkspace = nil } }
            ),
            presenting: closingWorkspace
        ) { item in
            Button("Cancel", role: .cancel) { closingWorkspace = nil }
            Button("Close Workspace", role: .destructive) {
                closingWorkspace = nil
                Task {
                    guard let tree = model.workspaces[item.server.id], tree.state == .connected else {
                        model.error = "Reconnect to \(item.server.name) to close this workspace."
                        return
                    }
                    do { try await tree.closeWorkspace(item.workspace.id) }
                    catch { model.error = error.localizedDescription }
                }
            }
        } message: { item in
            Text("This closes the workspace and ends all its sessions on \(item.server.name) for everyone.")
        }
        .accessibilityAction(.escape) { model.navigation.dismissOverview() }
        .accessibilityAddTraits(.isModal)
        .accessibilityHidden(!model.overview)
    }
}
