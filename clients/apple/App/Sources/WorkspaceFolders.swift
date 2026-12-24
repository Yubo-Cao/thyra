import SessionKit
import SwiftUI
import ThyraKit

extension AppEnvironment {
    private func folderKey(_ path: String, on server: ThyraServerProfile) -> String {
        server.id.uuidString + "/folder:" + path
    }

    func collapsedFolders(on server: ThyraServerProfile) -> Set<String> {
        let prefix = folderKey("", on: server)
        return Set(settings.collapsedWorkspaces.filter { $0.hasPrefix(prefix) }.map { String($0.dropFirst(prefix.count)) })
    }

    func toggle(_ folder: WorkspaceFolder, on server: ThyraServerProfile) {
        let key = folderKey(folder.path, on: server)
        withAnimation(SpringParameters.chrome) {
            if settings.collapsedWorkspaces.remove(key) == nil { settings.collapsedWorkspaces.insert(key) }
        }
    }

    func arrange(_ tree: ThyraWorkspaceModel, _ action: @escaping @MainActor () async throws -> Void) {
        Task {
            guard tree.state == .connected || fake else {
                error = "Reconnect to organize workspaces."
                return
            }
            do { try await action() } catch { self.error = error.localizedDescription }
        }
    }
}

extension WorkspaceFolderRow where Item == WorkspaceDestination {
    var id: String {
        switch self {
        case .folder(let folder, _): "folder:" + folder.path
        case .item(let item, _): item.workspace.id
        }
    }
}

enum FolderMetrics { static let indent: CGFloat = 14 }

/// A folder of workspaces in Home and the sidebar. Collapsed, it shows how
/// many it holds.
struct FolderRow: View {
    let model: AppEnvironment
    let server: ThyraServerProfile
    let tree: ThyraWorkspaceModel
    let folder: WorkspaceFolder
    let count: Int
    @Environment(\.sidebarRowHeight) private var sidebarRowHeight
    @State private var renaming = false
    @State private var naming = false
    @State private var draft = ""

    var body: some View {
        let collapsed = model.collapsedFolders(on: server).contains(folder.path)
        Button { model.toggle(folder, on: server) } label: {
            HStack(spacing: 6) {
                TreeChevron(collapsed: collapsed)
                Image(systemName: "folder").font(.footnote).foregroundStyle(.secondary).accessibilityHidden(true)
                Text(sidebarText(folder.name)).font(.subheadline.bold())
                if collapsed {
                    Text(count, format: .number).font(.footnote).monospacedDigit().foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
            }
            .lineLimit(1)
            .padding(.horizontal, 6)
            .padding(.leading, CGFloat(folder.depth) * FolderMetrics.indent)
            .frame(minHeight: sidebarRowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("folder." + folder.path)
        .accessibilityLabel(folder.name + ", folder")
        .accessibilityValue((collapsed ? "Collapsed" : "Expanded") + ", \(count) \(count == 1 ? "workspace" : "workspaces")")
        .accessibilityAddTraits(.isHeader)
        .contextMenu {
            if tree.canArrange || model.fake {
                Button("Rename Folder", systemImage: "pencil") { draft = folder.name; renaming = true }
                MoveToFolder(tree: tree, current: folder.parent, moving: folder, naming: $naming) { parent in
                    move(to: parent + "/" + folder.name)
                }
                Button { move(to: folder.parent) } label: {
                    Label {
                        Text("Remove Folder")
                        Text("Keeps its workspaces")
                    } icon: {
                        Image(systemName: "folder.badge.minus")
                    }
                }
            }
        }
        .workspaceRow(model, server, .folder(folder.path))
        .alert("Rename Folder", isPresented: $renaming) {
            TextField("Folder name", text: $draft)
            Button("Cancel", role: .cancel) {}
            Button("Save") {
                let name = WorkspaceFolder.normalize(draft)
                if !name.isEmpty { move(to: folder.parent + "/" + name) }
            }
        }
        .newFolder(isPresented: $naming) { move(to: $0 + "/" + folder.name) }
    }

    private func move(to path: String) {
        model.arrange(tree) { try await tree.moveFolder(folder, to: path) }
    }
}

/// The folders something can move to, and a way to name a new one.
struct MoveToFolder: View {
    let tree: ThyraWorkspaceModel
    let current: String
    var moving: WorkspaceFolder?
    @Binding var naming: Bool
    let action: (String) -> Void

    var body: some View {
        Menu("Move to Folder", systemImage: "folder") {
            if !current.isEmpty { Button("Top Level", systemImage: "arrow.up.to.line") { action("") } }
            ForEach(tree.folders.filter { $0.path != current && moving?.contains($0.path) != true }) { folder in
                Button(folder.path.replacing("/", with: " / ")) { action(folder.path) }
            }
            Divider()
            Button("New Folder", systemImage: "folder.badge.plus") { naming = true }
        }
    }
}

private struct NewFolder: ViewModifier {
    @Binding var isPresented: Bool
    let action: (String) -> Void
    @State private var draft = ""

    func body(content: Content) -> some View {
        content.alert("New Folder", isPresented: $isPresented) {
            TextField("Research/Simulations", text: $draft)
            Button("Cancel", role: .cancel) { draft = "" }
            Button("Move") {
                let path = WorkspaceFolder.normalize(draft)
                draft = ""
                if !path.isEmpty { action(path) }
            }
        } message: { Text("Use / to put a folder inside another.") }
    }
}

extension View {
    func newFolder(isPresented: Binding<Bool>, action: @escaping (String) -> Void) -> some View {
        modifier(NewFolder(isPresented: isPresented, action: action))
    }
}
