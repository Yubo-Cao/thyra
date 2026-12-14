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
        if let current, openSession(for: pane, on: destination.server) === current { home = false; showTerminal = true }
        else { showPane(pane, on: destination.server) }
    }
}

struct WorkspaceOverview: View {
    let model: AppEnvironment
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var contentHeight: CGFloat?
    @State private var atTop = true

    private func dismissSwipe(inCards: Bool) -> some Gesture {
        DragGesture(minimumDistance: 12).onEnded { value in
            guard !inCards || atTop else { return }
            let movement = value.translation
            guard movement.height > abs(movement.width) else { return }
            if movement.height >= 60 || value.predictedEndTranslation.height > 100 {
                model.overview = false
            }
        }
    }

    var body: some View {
        let destinations = model.destinations
        GeometryReader { geometry in
            ZStack {
                Color.black.opacity(0.32).ignoresSafeArea()
                    .onTapGesture { model.overview = false }
                    .accessibilityHidden(true)
                VStack(spacing: 8) {
                    VStack(spacing: 8) {
                        Capsule().fill(.tertiary).frame(width: 36, height: 5)
                        HStack {
                            Text("Workspaces").font(.title2.bold()).accessibilityAddTraits(.isHeader)
                            Spacer()
                            Button("Close Overview", systemImage: "xmark") { model.overview = false }
                                .keyboardShortcut(.cancelAction)
                                .labelStyle(.iconOnly).buttonStyle(.glass).frame(minWidth: 44, minHeight: 44)
                        }
                    }
                    .contentShape(Rectangle())
                    .simultaneousGesture(dismissSwipe(inCards: false))
                    HStack {
                        Button("New Workspace", systemImage: "folder.badge.plus") { model.start(nil) }
                        Button("New Session", systemImage: "plus") { model.start(.shell) }
                            .accessibilityIdentifier("workspace.newSession")
                    }.font(.subheadline).buttonStyle(.bordered).controlSize(.regular)
                    if destinations.isEmpty {
                        ContentUnavailableView("No Workspaces", systemImage: "square.grid.2x2",
                                               description: Text("Connect to a Thyra server to see its workspaces."))
                    } else {
                        ScrollView {
                            LazyVGrid(columns: [GridItem(.adaptive(minimum: typeSize.isAccessibilitySize ? 290 : (geometry.size.width > 620 ? 224 : 150)),
                                                         spacing: 12, alignment: .top)], spacing: 12) {
                                ForEach(destinations) { item in
                                    Button { model.navigation.zoom(item) } label: {
                                        WorkspaceCard(model: model, item: item, active: item.contains(model.current?.session.descriptor))
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(item.panes.isEmpty)
                                    .accessibilityIdentifier("overview." + item.workspace.id)
                                }
                            }.padding(2)
                                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
                        }
                        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y <= 0 } action: { _, top in atTop = top }
                        .scrollBounceBehavior(.basedOnSize)
                        .frame(maxHeight: contentHeight)
                        .simultaneousGesture(dismissSwipe(inCards: true))
                    }
                }
                .padding(.horizontal, 14).padding(.top, 10).padding(.bottom, 16)
                .frame(maxWidth: destinations.isEmpty ? 510 : min(880, max(360, CGFloat(destinations.count) * 292)))
                .frame(maxHeight: min(geometry.size.height * 0.86, (contentHeight ?? geometry.size.height) + 156))
                .background(.regularMaterial, in: .rect(cornerRadius: 26))
                .padding(.horizontal, 12)
                .accessibilityAction(.escape) { model.overview = false }
                .accessibilityAddTraits(.isModal)
            }
        }
    }
}

private struct WorkspaceCard: View {
    let model: AppEnvironment
    let item: WorkspaceDestination
    let active: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(sidebarText(item.server.name)).font(.caption).foregroundStyle(.secondary)
                Spacer(minLength: 0)
                if active { Image(systemName: "checkmark.circle.fill").foregroundStyle(Color.terminalAccent) }
            }
            Text(sidebarText(item.workspace.title)).font(.headline)
            PreviewImage(model: model, preview: SessionPreview(item, model: model))
                .frame(height: 92)
                .clipShape(.rect(cornerRadius: 9))
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { model.navigation.cardFrames[item.id] = $0 }
                .onDisappear { model.navigation.cardFrames[item.id] = nil }
            ForEach(item.workspace.tabs) { tab in
                VStack(alignment: .leading, spacing: 5) {
                    let title = sidebarText(tab.title)
                    Text(Int(title) == nil ? title : "Tab " + title).font(.subheadline.weight(.medium))
                    ForEach(tab.panes) { pane in
                        HStack(spacing: 4) {
                            AgentMark(brand: pane.brand).accessibilityHidden(false).accessibilityLabel(pane.agentDescription)
                            let activity = PaneActivity.classify(pane.state ?? item.workspace.state)
                            Text(activity == .unknown ? pane.sidebarTitle(tab: pane.agentDescription) : activity.rawValue)
                                .font(.caption).foregroundStyle(.secondary)
                            Spacer(minLength: 0)
                            if activity != .unknown { ActivityMark(activity: activity) }
                        }
                    }
                }
            }
        }
        .lineLimit(1)
        .padding(12).frame(maxWidth: .infinity, minHeight: 132, alignment: .topLeading)
        .background(Color.terminalPaper, in: .rect(cornerRadius: 16))
        .overlay { RoundedRectangle(cornerRadius: 16).stroke(active ? Color.terminalAccent : Color.secondary.opacity(0.2),
                                                            lineWidth: active ? 2 : 1) }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(active ? .isSelected : [])
    }
}
