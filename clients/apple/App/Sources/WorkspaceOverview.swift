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
            (workspaces[server.id]?.workspaces ?? []).map { WorkspaceDestination(server: server, workspace: $0) }
        }
    }

    func enter(_ destination: WorkspaceDestination) {
        overview = false
        let recent = tabs.filter { !$0.ended }.sorted { $0.lastSelected > $1.lastSelected }
        guard let pane = destination.destination(recent: recent.map({ $0.session.descriptor })) else { return }
        if let current, openSession(for: pane, on: destination.server) === current { showTerminal = true }
        else { showPane(pane, on: destination.server) }
    }
}

struct WorkspaceOverview: View {
    let model: AppEnvironment
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let items = model.destinations
        let active = model.destination(for: model.current)?.id
        GeometryReader { geometry in
            let minimum: CGFloat = typeSize.isAccessibilitySize ? 290 : (geometry.size.width > 620 ? 235 : 152)
            VStack(spacing: 0) {
                HStack(spacing: 12) {
                    Text("Workspaces").font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
                        .minimumScaleFactor(0.65).lineLimit(1)
                        .onTapGesture { model.navigation.dismissOverview() }
                    Spacer()
                    Button("New Session", systemImage: "plus.rectangle.on.rectangle") { model.start(.shell) }
                        .accessibilityIdentifier("workspace.newSession")
                    Button("Return to Terminal", systemImage: "checkmark") { model.navigation.dismissOverview() }
                        .keyboardShortcut(model.overview ? .cancelAction : nil)
                }
                .buttonStyle(.glass).labelStyle(.iconOnly).controlSize(.large)
                .padding(.horizontal, 18).padding(.vertical, 14)
                .background { Color.clear.contentShape(Rectangle()).onTapGesture { model.navigation.dismissOverview() } }
                ScrollViewReader { scroll in
                    ScrollView {
                        if items.isEmpty {
                            ContentUnavailableView("No Workspaces", systemImage: "square.grid.2x2",
                                description: Text("Connect to a Thyra server to see its workspaces."))
                        }
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: minimum), spacing: 16, alignment: .top)],
                                  spacing: 24) {
                            ForEach(items) { item in
                                Button { model.navigation.zoom(item) } label: {
                                    WorkspaceCard(model: model, item: item, active: item.id == active)
                                }
                                .disabled(item.panes.isEmpty)
                                .accessibilityIdentifier("overview." + item.workspace.id)
                            }
                            Button { model.start(nil) } label: {
                                Rectangle().fill(Color.terminalAccent.opacity(0.08))
                                    .aspectRatio(1.12, contentMode: .fit)
                                    .clipShape(.rect(cornerRadius: ZoomGeometry.radius))
                                    .overlay {
                                        VStack(spacing: 10) {
                                            Image(systemName: "plus").font(.title)
                                            Text("New Workspace").font(.subheadline.weight(.medium))
                                        }.foregroundStyle(Color.terminalAccent)
                                    }
                            }.accessibilityIdentifier("workspace.new")
                        }
                        .buttonStyle(.plain)
                        .padding(18)
                        .onChange(of: active, initial: true) { _, value in
                            if let value { scroll.scrollTo(value) }
                        }
                        .onChange(of: model.overview) {
                            if !model.overview, let active { scroll.scrollTo(active) }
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
        .accessibilityAction(.escape) { model.navigation.dismissOverview() }
        .accessibilityAddTraits(.isModal)
        .accessibilityHidden(!model.overview)
    }
}

private struct WorkspaceCard: View {
    let model: AppEnvironment
    let item: WorkspaceDestination
    let active: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Rectangle().fill(Color.terminalPaper)
                .aspectRatio(1.12, contentMode: .fit)
                .overlay {
                    ZoomAnchor(driver: model.navigation, id: item.id, route: .overview,
                               preview: SessionPreview(item, model: model))
                }
                .clipShape(.rect(cornerRadius: ZoomGeometry.radius))
                .shadow(color: .black.opacity(0.12), radius: 6, y: 3)
            HStack(spacing: 5) {
                if active { Image(systemName: "checkmark.circle.fill").foregroundStyle(Color.terminalAccent) }
                Text(sidebarText(item.workspace.title)).font(.headline)
            }
            Text(sidebarText(item.server.name)).font(.caption).foregroundStyle(.secondary)
            ForEach(item.workspace.tabs) { tab in
                HStack(spacing: 4) {
                    ForEach(tab.panes) { pane in
                        AgentMark(brand: pane.brand).accessibilityHidden(false).accessibilityLabel(pane.agentDescription)
                    }
                    let title = sidebarText(tab.title)
                    Text(Int(title) == nil ? title : "Tab " + title).font(.subheadline)
                    Spacer(minLength: 0)
                    ForEach(tab.panes) { pane in
                        let activity = PaneActivity.classify(pane.state ?? item.workspace.state)
                        if activity != .unknown { ActivityMark(activity: activity) }
                    }
                }
            }
        }
        .lineLimit(1)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(active ? .isSelected : [])
    }
}
