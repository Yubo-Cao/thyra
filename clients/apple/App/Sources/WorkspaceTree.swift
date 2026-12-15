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
        ForEach(tree.workspaceRows) { row in
            WorkspaceRows(model: model, server: server, tree: tree, row: row)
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
    @State private var collapsed = false

    var body: some View {
        VStack(spacing: 0) {
            Button {
                withAnimation(SpringParameters.chrome) { collapsed.toggle() }
            } label: {
                HStack(spacing: 6) {
                    TreeChevron(collapsed: collapsed)
                    Text(sidebarText(workspace.title)).font(.subheadline.bold()).lineLimit(1)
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
            if !collapsed {
                WorkspacePanes(model: model, server: server, tree: tree, workspace: workspace)
            }
        }
        .buttonStyle(.plain)
    }
}

struct WorkspacePanes: View {
    let model: AppEnvironment
    let server: ThyraServerProfile
    let tree: ThyraWorkspaceModel
    @Environment(\.sidebarRowHeight) private var sidebarRowHeight
    let workspace: ThyraWorkspaceModel.Workspace

    var body: some View {
        ForEach(workspace.tabs) { tab in
            let title = sidebarText(tab.title)
            if tab.panes.count != 1 {
                HStack(spacing: 6) {
                    Image(systemName: "rectangle.topthird.inset.filled").foregroundStyle(.secondary)
                        .frame(width: 19).accessibilityHidden(true)
                    Text(title).lineLimit(1)
                }
                .font(.footnote.weight(.semibold))
                .padding(.leading, 24)
                .frame(maxWidth: .infinity, minHeight: sidebarRowHeight, alignment: .leading)
                .accessibilityAddTraits(.isHeader)
            }
            ForEach(tab.panes) { pane in
                PaneRow(
                    model: model, server: server, tree: tree, pane: pane, tabTitle: title,
                    single: tab.panes.count == 1)
            }
        }
    }
}

/// A single-pane tab shares its row with the pane. A split tab has one header
/// and a separately selectable row for each of its children.
struct PaneRow: View {
    let model: AppEnvironment
    let server: ThyraServerProfile
    let tree: ThyraWorkspaceModel
    @Environment(\.sidebarRowHeight) private var sidebarRowHeight
    let pane: ThyraWorkspaceModel.Pane
    let tabTitle: String
    let single: Bool
    var entry: WorkspaceDestination?
    var route: NavigationMotion.Route = .home
    @ScaledMetric(relativeTo: .subheadline) private var titleSize = 14.0
    @State private var renaming = false
    @State private var draft = ""

    var body: some View {
        let session = model.openSession(for: pane, on: server)
        let selected = session != nil && session?.id == model.selected
        let title = pane.sidebarTitle(tab: tabTitle)
        let brand = pane.brand
        let live = tree.state == .connected || model.fake
        let activity = PaneActivity.classify(pane.state)
        Button {
            if let entry { model.navigation.zoom(entry, from: .pane(server.id, pane.paneID)) }
            else { model.showPane(pane, on: server) }
        } label: {
            HStack(spacing: 6) {
                if let entry {
                    SessionFace(model: model, item: entry, pane: pane, route: route)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(tabTitle).fontWeight(.semibold)
                        if title != tabTitle { Text(title).font(.caption).foregroundStyle(.secondary) }
                    }
                    if let tab = entry.workspace.tabs.first, tab.panes.count > 1 {
                        SplitMap(tab: tab, tree: tree, active: pane.paneID)
                    }
                } else {
                    Image(systemName: "arrowtriangle.right.fill")
                        .font(.system(size: 8)).foregroundStyle(Color.terminalAccent)
                        .frame(width: 12).opacity(pane.focused ? 1 : 0)
                    AgentMark(brand: brand)
                    if single && title != tabTitle {
                        Text(tabTitle).fontWeight(.medium).layoutPriority(1)
                        Text(title).font(.system(size: titleSize)).foregroundStyle(.primary.opacity(0.76))
                            .frame(minWidth: 48, alignment: .leading)
                    } else {
                        Text(title).fontWeight(selected ? .semibold : .regular)
                    }
                }
                Spacer(minLength: 0)
                if live && (brand != .shell || ![.idle, .unknown].contains(activity)) {
                    ActivityMark(activity: activity).fixedSize()
                }
            }
            .font(.subheadline).lineLimit(1)
            .padding(.leading, single ? 6 : 24).padding(.trailing, 6)
            .padding(.vertical, entry == nil ? 0 : 4)
            .frame(minHeight: sidebarRowHeight)
            .background(
                Color.terminalAccent.opacity(selected ? 0.20 : session != nil ? 0.09 : 0),
                in: .rect(cornerRadius: 5)
            )
            .contentShape(Rectangle())
        }
        .accessibilityIdentifier("pane." + pane.id)
        .accessibilityLabel(
            [tabTitle, title == tabTitle ? nil : title, pane.agentDescription]
                .compactMap { $0 }.joined(separator: ", ")
        )
        .accessibilityValue(
            [
                live ? (activity == .unknown ? pane.state : activity.rawValue) : "Offline",
                pane.focused ? "Focused" : nil, session != nil ? "Open" : nil,
            ]
            .compactMap { $0 }.joined(separator: ", ")
        )
        .accessibilityAddTraits(selected ? .isSelected : [])
        .contextMenu {
            if let entry, let tab = entry.workspace.tabs.first, tab.panes.count > 1 {
                Menu("Open Pane", systemImage: "rectangle.split.2x1") {
                    ForEach(tab.panes) { member in
                        Button(sidebarText(member.title)) { model.showPane(member, on: server) }
                    }
                }
            }
            Button("Rename Pane", systemImage: "pencil") {
                draft = pane.label ?? title
                renaming = true
            }
            Button("Split Right", systemImage: "rectangle.split.2x1") {
                perform { try await tree.splitPane(pane.paneID, vertical: true) }
            }
            Button("Split Down", systemImage: "rectangle.split.1x2") {
                perform { try await tree.splitPane(pane.paneID, vertical: false) }
            }
            Button("Toggle Zoom", systemImage: "arrow.up.left.and.arrow.down.right") {
                perform { try await tree.zoomPane(pane.paneID) }
            }
            let isSplit = !single || (entry?.workspace.tabs.first?.panes.count ?? 1) > 1
            Button(role: .destructive) {
                model.requestTerminate(pane: pane, tabTitle: tabTitle, on: server, isSplitPane: isSplit)
            } label: {
                Label {
                    Text(isSplit ? "Terminate Pane" : "Terminate Session")
                    Text("End process on \(server.name)")
                } icon: {
                    Image(systemName: "xmark.octagon")
                }
            }
        }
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
