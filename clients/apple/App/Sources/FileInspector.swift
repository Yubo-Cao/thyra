import SwiftUI
import ThyraKit
import InspectorKit
import TerminalKit

struct InspectorLocation: Hashable {
    let path: String
    var directory = false
    var position: SourcePosition?
    var name: String { path.isEmpty ? "Workspace" : (path as NSString).lastPathComponent }

    init(path: String, directory: Bool = false, position: SourcePosition? = nil) {
        self.path = path
        self.directory = directory
        self.position = position
    }

    init(_ entry: ThyraRPC.FileExplorerEntry) {
        self.init(path: entry.path, directory: entry.type == .directory || entry.symlink_target_type == .directory)
    }
}

struct InspectorRoute: Equatable {
    let workspace: WorkspaceDestination.ID
    let cwd: String?
    let file: InspectorLocation?
    let tabID: UUID

    // Keep the document and workspace fixed, even if selection changes or the tree lags a move.
    @MainActor func target(in model: AppEnvironment) throws -> OpenTerminal {
        guard let tab = model.tabs.first(where: { $0.id == tabID }), !tab.ended else {
            throw ThyraClient.Failure.disconnected
        }
        return tab
    }

    @MainActor func canUpload(in model: AppEnvironment) -> Bool {
        guard let item = model.workspaces[workspace.server]?.workspaces.first(where: { $0.id == workspace.workspace })
        else { return false }
        return item.canEdit != false
    }

    @MainActor func paneID(in model: AppEnvironment) throws -> String {
        let tab = try target(in: model)
        guard let pane = tab.paneID ?? model.pane(for: tab)?.paneID else {
            throw ThyraClient.Failure.disconnected
        }
        return pane
    }
}

extension AppEnvironment {
    var inspecting: Bool {
        if case .inspector = panel { return true }
        return false
    }

    func inspect(_ file: InspectorLocation? = nil) {
        guard let current, let destination = destination(for: current) else { return }
        panel = .inspector(.init(workspace: destination.id, cwd: pane(for: current)?.cwd, file: file, tabID: current.id))
    }
}

protocol InspectorSource: Sendable {
    func list(_ path: String) async throws -> ThyraRPC.FileExplorerList
    func preview(_ path: String) async throws -> ThyraRPC.FilePreview
    func download(_ preview: ThyraRPC.FilePreview, to: URL) async throws
    func stat(_ path: String) async throws -> ThyraRPC.FileStat
    func write(_ path: String, text: String, etag: String, force: Bool) async throws -> ThyraRPC.SavedFile
    func editorRequest() async throws -> URLRequest?
}
extension WorkspaceFiles: InspectorSource {}

struct FileInspector: View {
    let model: AppEnvironment
    let route: InspectorRoute
    @State private var files: (any InspectorSource)?
    @State private var issue: String?

    var body: some View {
        Group {
            if let files {
                InspectorPage(model: model, route: route, files: files, location: route.file ?? .init(path: route.cwd ?? "", directory: true),
                              root: true, cwd: route.cwd)
                    .navigationDestination(for: InspectorLocation.self) { location in
                        InspectorPage(model: model, route: route, files: files, location: location)
                    }
            } else if let issue {
                ContentUnavailableView("Files Unavailable", systemImage: "folder", description: Text(issue))
            } else { ProgressView("Connecting") }
        }
        .toolbar {
            if files == nil {
                ToolbarItem(placement: .cancellationAction) { Button("Close") { model.panel = nil } }
            }
        }
        .task {
            #if DEBUG
            if model.fake { files = SampleFiles(); return }
            #endif
            do {
                guard let tree = model.workspaces[route.workspace.server] else { throw ThyraClient.Failure.disconnected }
                files = try await tree.files(in: route.workspace.workspace) { [route, model] in
                    try await route.paneID(in: model)
                }
            } catch { issue = error.localizedDescription }
        }
    }
}

struct InspectorPage: View {
    let model: AppEnvironment
    let route: InspectorRoute
    let files: any InspectorSource
    let location: InspectorLocation
    var root = false
    var cwd: String?
    @State private var listing: ThyraRPC.FileExplorerList?
    @State private var file: ThyraRPC.FilePreview?
    @State private var issue: String?
    @State private var query = ""
    @State private var hidden = false
    @State private var retry = 0

    var body: some View {
        Group {
            if let listing {
                directory(listing)
            } else if let file {
                InspectorDocument(model: model, route: route, files: files, location: location, initial: file)
            } else if let issue {
                ContentUnavailableView {
                    Label("Preview Unavailable", systemImage: "doc.badge.ellipsis")
                } description: { Text(issue) } actions: { Button("Retry") { retry += 1 } }
            } else { ProgressView("Loading") }
        }
        .navigationTitle(location.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if file == nil {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { model.panel = nil }.accessibilityIdentifier("inspector.done")
                }
                if root && !location.path.isEmpty {
                    ToolbarItem {
                        Menu("Browse", systemImage: "folder") {
                            NavigationLink("Workspace", value: InspectorLocation(path: "", directory: true))
                            if let cwd, cwd != location.path {
                                NavigationLink("Working Directory", value: InspectorLocation(path: cwd, directory: true))
                            }
                            let parent = (location.path as NSString).deletingLastPathComponent
                            if !parent.isEmpty && parent != location.path {
                                NavigationLink("Parent Folder", value: InspectorLocation(path: parent, directory: true))
                            }
                        }
                    }
                }
            }
        }
        .task(id: retry) { await load() }
    }

    private func directory(_ list: ThyraRPC.FileExplorerList) -> some View {
        let entries = list.entries.filter { (hidden || !$0.hidden) && (query.isEmpty || $0.name.localizedCaseInsensitiveContains(query)) }
        return List {
            Section {
                ForEach(entries, id: \.path) { entry in
                    let item = InspectorLocation(entry)
                    NavigationLink(value: item) {
                        HStack(spacing: 12) {
                            Image(systemName: item.directory ? "folder.fill" : "doc")
                                .foregroundStyle(item.directory ? Color.terminalAccent : .secondary).frame(width: 24)
                            Text(sidebarText(entry.name)).lineLimit(2).truncationMode(.middle)
                            Spacer()
                            if !item.directory {
                                Text(Int64(entry.size), format: .byteCount(style: .file)).font(.caption).foregroundStyle(.secondary)
                            }
                        }.frame(minHeight: 34)
                    }
                }
            } header: {
                Text(location.path.isEmpty ? list.checkout_path : location.path)
                    .font(.caption.monospaced()).textCase(nil).lineLimit(2).truncationMode(.middle)
            } footer: {
                if list.truncated { Text("Some entries were omitted by the server.") }
                else if entries.isEmpty { Text("No matching files") }
            }
        }
        .searchable(text: $query, prompt: "Filter files")
        .refreshable { await load() }
        .toolbar {
            Toggle("Hidden Files", systemImage: hidden ? "eye" : "eye.slash", isOn: $hidden)
        }
    }

    private func load() async {
        issue = nil
        do {
            if !location.directory {
                let result = try await files.preview(location.path)
                if result.type != .directory {
                    try Task.checkCancellation()
                    file = result
                    return
                }
            }
            let result = try await files.list(location.path)
            try Task.checkCancellation()
            listing = result
        } catch { if !Task.isCancelled { listing = nil; issue = error.localizedDescription } }
    }

}
