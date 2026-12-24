import SwiftUI
import ThyraKit
import InspectorKit
import TerminalKit
import UniformTypeIdentifiers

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
    /// Nil when an agent's card opened the file: there is no terminal to insert into.
    let tabID: UUID?

    // Keep the document and workspace fixed, even if selection changes or the tree lags a move.
    @MainActor func target(in model: AppEnvironment) throws -> OpenTerminal {
        guard let tabID, let tab = model.tabs.first(where: { $0.id == tabID }), !tab.ended else {
            throw ThyraClient.Failure.disconnected
        }
        return tab
    }

    @MainActor func canUpload(in model: AppEnvironment) -> Bool {
        guard let item = model.workspaces[workspace.server]?.workspaces.first(where: { $0.id == workspace.workspace })
        else { return false }
        return item.canEdit != false
    }

    @MainActor func paneID(in model: AppEnvironment) throws -> String? {
        guard tabID != nil else { return nil }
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
    func upload(_ fileURL: URL, to directory: String, filename: String?) async throws -> WorkspaceFiles.UploadedFile
    func stat(_ path: String) async throws -> ThyraRPC.FileStat
    func write(_ path: String, text: String, etag: String, force: Bool) async throws -> ThyraRPC.SavedFile
    func editorRequest() async throws -> URLRequest?
    func pageURL(_ preview: ThyraRPC.FilePreview) async throws -> URL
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
    @State private var importing = false
    @State private var transferStatus: String?
    @State private var transferError: String?
    @State private var insertedToast = false
    @State private var dropTargeted = false
    private struct RowExport: Identifiable {
        let id = UUID()
        let file: TemporaryFile
        let share: Bool
    }
    @State private var exporting: RowExport?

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
                    .contextMenu {
                        if !item.directory {
                            Button("Share", systemImage: "square.and.arrow.up") { exportEntry(entry, share: true) }
                            Button("Save to Files", systemImage: "square.and.arrow.down") { exportEntry(entry, share: false) }
                            Divider()
                        }
                        Button("Copy Path", systemImage: "doc.on.doc") {
                            UIPasteboard.general.string = fullPath(for: entry, in: list)
                        }
                        if route.tabID != nil {
                            Button("Insert Path in Pane", systemImage: "arrow.turn.down.left") {
                                insertEntryPath(entry, in: list)
                            }
                        }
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
        .onDrop(of: [.fileURL, .image], isTargeted: $dropTargeted) { providers in
            guard route.canUpload(in: model) else { return false }
            return handleDirectoryDrop(providers)
        }
        .overlay {
            if dropTargeted {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(Color.terminalAccent, lineWidth: 3)
                    .padding(6)
                    .allowsHitTesting(false)
            }
        }
        .overlay(alignment: .top) {
            if let transferStatus {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(transferStatus).font(.subheadline)
                }
                .padding(.horizontal, 14).padding(.vertical, 8)
                .background(.regularMaterial, in: .capsule)
                .padding(.top, 8).allowsHitTesting(false)
            } else if insertedToast {
                Label("Inserted path", systemImage: "checkmark.circle.fill")
                    .padding(.horizontal, 14).padding(.vertical, 8)
                    .background(.regularMaterial, in: .capsule)
                    .padding(.top, 8).allowsHitTesting(false)
                    .task {
                        try? await Task.sleep(for: .seconds(2))
                        insertedToast = false
                    }
            }
        }
        .toolbar {
            if route.canUpload(in: model) {
                Button("Upload File", systemImage: "square.and.arrow.up.on.square") { importing = true }
                    .disabled(transferStatus != nil)
                    .accessibilityIdentifier("inspector.upload")
            }
            Toggle("Hidden Files", systemImage: hidden ? "eye" : "eye.slash", isOn: $hidden)
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            switch result {
            case .success(let urls): uploadFiles(urls)
            case .failure(let error): transferError = error.localizedDescription
            }
        }
        .sheet(item: $exporting) { FileExport($0.file, share: $0.share) }
        .alert("Transfer Failed", isPresented: Binding(get: { transferError != nil }, set: { _ in transferError = nil })) {
            Button("OK") { transferError = nil }
        } message: { Text(transferError ?? "") }
    }

    private func fullPath(for entry: ThyraRPC.FileExplorerEntry, in list: ThyraRPC.FileExplorerList) -> String {
        if WorkspaceFiles.absolute(entry.path) { return entry.path }
        let base = list.checkout_path.hasSuffix("/") ? String(list.checkout_path.dropLast()) : list.checkout_path
        return base + "/" + entry.path
    }

    private func insertEntryPath(_ entry: ThyraRPC.FileExplorerEntry, in list: ThyraRPC.FileExplorerList) {
        let path = PaneImage.quote(fullPath(for: entry, in: list))
        Task {
            guard let tab = try? route.target(in: model) else { return }
            await model.insertText(path, into: tab)
            insertedToast = true
        }
    }

    private func exportEntry(_ entry: ThyraRPC.FileExplorerEntry, share: Bool) {
        guard transferStatus == nil else { return }
        transferStatus = "Preparing \(entry.name)…"
        Task {
            defer { transferStatus = nil }
            do {
                let preview = try await files.preview(entry.path)
                let asset = try TemporaryFile(name: entry.name)
                try await files.download(preview, to: asset.url)
                exporting = RowExport(file: asset, share: share)
            } catch { transferError = error.localizedDescription }
        }
    }

    private func uploadFiles(_ urls: [URL]) {
        guard !urls.isEmpty, transferStatus == nil else { return }
        Task {
            defer { transferStatus = nil }
            do {
                for (index, url) in urls.enumerated() {
                    let scoped = url.startAccessingSecurityScopedResource()
                    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                    transferStatus = "Uploading \(url.lastPathComponent) (\(index + 1)/\(urls.count))…"
                    _ = try await files.upload(url, to: location.path, filename: url.lastPathComponent)
                }
                await load()
            } catch { transferError = error.localizedDescription }
        }
    }

    private func handleDirectoryDrop(_ providers: [NSItemProvider]) -> Bool {
        let matching = providers.filter {
            $0.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) ||
            $0.hasItemConformingToTypeIdentifier(UTType.image.identifier)
        }
        guard !matching.isEmpty else { return false }
        Task {
            defer { transferStatus = nil }
            let stagingID = UUID()
            guard let dir = try? ShareInbox.prepareTransferDirectory(id: stagingID, inAppGroup: false) else { return }
            defer { ShareInbox.remove(id: stagingID) }
            var staged: [(url: URL, name: String)] = []
            for provider in matching.prefix(ShareInbox.maxItems) {
                let typeID = provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier)
                    ? UTType.fileURL.identifier : UTType.image.identifier
                let suggested = provider.suggestedName
                let item: ShareInbox.Item? = await withCheckedContinuation { continuation in
                    provider.loadFileRepresentation(forTypeIdentifier: typeID) { url, _ in
                        guard let url else { continuation.resume(returning: nil); return }
                        continuation.resume(returning: try? ShareInbox.copyFile(url, preferredName: suggested ?? url.lastPathComponent, uti: typeID, into: dir))
                    }
                }
                if let item, let rel = item.relativePath {
                    staged.append((dir.appending(path: rel), item.filename ?? rel))
                }
            }
            guard !staged.isEmpty else { return }
            do {
                for (index, entry) in staged.enumerated() {
                    transferStatus = "Uploading \(entry.name) (\(index + 1)/\(staged.count))…"
                    _ = try await files.upload(entry.url, to: location.path, filename: entry.name)
                }
                await load()
            } catch { transferError = error.localizedDescription }
        }
        return true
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
