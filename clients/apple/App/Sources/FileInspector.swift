import SwiftUI
import ThyraKit
import UniformTypeIdentifiers

struct InspectorLocation: Hashable {
    let path: String
    var directory = false
    var line: Int?
    var name: String { path.isEmpty ? "Workspace" : (path as NSString).lastPathComponent }

    init(path: String, directory: Bool = false, line: Int? = nil) {
        self.path = path
        self.directory = directory
        self.line = line
    }

    init(_ entry: ThyraRPC.FileExplorerEntry) {
        self.init(path: entry.path, directory: entry.type == .directory || entry.symlink_target_type == .directory)
    }
}

struct InspectorRoute: Equatable {
    let workspace: WorkspaceDestination.ID
    let cwd: String?
    let file: InspectorLocation?
}

extension AppEnvironment {
    func inspect(_ file: InspectorLocation? = nil) {
        guard let destination = destination(for: current) else { return }
        panel = .inspector(.init(workspace: destination.id, cwd: pane(for: current)?.cwd, file: file))
    }
}

protocol InspectorSource: Sendable {
    func list(_ path: String) async throws -> ThyraRPC.FileExplorerList
    func preview(_ path: String) async throws -> ThyraRPC.FilePreview
    func download(_ preview: ThyraRPC.FilePreview) async throws -> Data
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
                InspectorPage(files: files, location: route.file ?? .init(path: route.cwd ?? "", directory: true),
                              root: true, cwd: route.cwd)
                    .navigationDestination(for: InspectorLocation.self) { location in
                        InspectorPage(files: files, location: location)
                            .toolbar {
                                ToolbarItem(placement: .confirmationAction) {
                                    Button("Done") { model.panel = nil }.accessibilityIdentifier("inspector.done")
                                }
                            }
                    }
            } else if let issue {
                ContentUnavailableView("Files Unavailable", systemImage: "folder", description: Text(issue))
            } else { ProgressView("Connecting") }
        }
        .task {
            #if DEBUG
            if model.fake { files = SampleFiles(); return }
            #endif
            do {
                guard let tree = model.workspaces[route.workspace.server] else { throw ThyraClient.Failure.disconnected }
                files = try await tree.files(in: route.workspace.workspace)
            } catch { issue = error.localizedDescription }
        }
    }
}

private struct InspectorPage: View {
    let files: any InspectorSource
    let location: InspectorLocation
    var root = false
    var cwd: String?
    @State private var listing: ThyraRPC.FileExplorerList?
    @State private var file: ThyraRPC.FilePreview?
    @State private var content: Data?
    @State private var issue: String?
    @State private var query = ""
    @State private var hidden = false
    @State private var retry = 0
    @State private var source = false
    @State private var exporting = false
    @State private var share: SharedFile?
    @State private var exportError: String?

    var body: some View {
        Group {
            if let listing {
                directory(listing)
            } else if let file {
                VStack(spacing: 0) {
                    if file.truncated && file.text != nil {
                        Text("Showing a partial preview").font(.footnote).foregroundStyle(.secondary).padding(8)
                    }
                    FileContent(file: file, data: content, line: location.line, source: source)
                }
                .toolbar {
                    if file.text != nil && [.html, .markdown].contains(PreviewKind(file)) {
                        Button(source ? "Rendered" : "Source") { source.toggle() }
                    }
                    Button("Share", systemImage: "square.and.arrow.up") { export(file) }.disabled(exporting)
                }
            } else if let issue {
                ContentUnavailableView {
                    Label("Preview Unavailable", systemImage: "doc.badge.ellipsis")
                } description: { Text(issue) } actions: { Button("Retry") { retry += 1 } }
            } else { ProgressView("Loading") }
        }
        .navigationTitle(location.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if root && !location.path.isEmpty {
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
        .sheet(item: $share) { ShareController(file: $0) }
        .alert("Unable to Share", isPresented: Binding(get: { exportError != nil }, set: { _ in exportError = nil })) {
            Button("OK") { exportError = nil }
        } message: { Text(exportError ?? "") }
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
                    let kind = PreviewKind(result)
                    let bytes: Data?
                    if kind == .pdf || kind == .image {
                        if let url = result.image_data_url, let comma = url.firstIndex(of: ","),
                           let decoded = Data(base64Encoded: String(url[url.index(after: comma)...])) { bytes = decoded }
                        else { bytes = try await files.download(result) }
                    } else { bytes = nil }
                    try Task.checkCancellation()
                    content = bytes
                    source = location.line != nil
                    file = result
                    return
                }
            }
            let result = try await files.list(location.path)
            try Task.checkCancellation()
            listing = result
        } catch { if !Task.isCancelled { listing = nil; issue = error.localizedDescription } }
    }

    private func export(_ file: ThyraRPC.FilePreview) {
        exporting = true
        Task {
            defer { exporting = false }
            do {
                let data = try await files.download(file)
                share = try await SharedFile.make(data, name: location.name)
            } catch { exportError = error.localizedDescription }
        }
    }
}

private final class SharedFile: Identifiable, Sendable {
    let url: URL
    init(_ url: URL) { self.url = url }

    @concurrent static func make(_ data: Data, name: String) async throws -> SharedFile {
        guard !["", ".", ".."].contains(name), !name.contains("/"), !name.contains("\u{0}") else { throw URLError(.badURL) }
        let folder = URL.temporaryDirectory.appending(component: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        let file = SharedFile(folder.appending(component: name))
        try data.write(to: file.url, options: [.atomic, .completeFileProtection])
        return file
    }
    deinit { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
}

private struct ShareController: UIViewControllerRepresentable {
    let file: SharedFile
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [file.url], applicationActivities: nil)
    }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

#if DEBUG
struct SampleFiles: InspectorSource {
    func list(_ path: String) async throws -> ThyraRPC.FileExplorerList {
        let names = path.isEmpty ? ["Sources", "README.md", "index.html"] : ["App.swift"]
        return .init(workspace_id: "w", checkout_path: "/Studio/Atlas", root: "/", path: path,
                     entries: names.map { .init(name: $0, path: path.isEmpty ? $0 : path + "/" + $0,
                         type: $0 == "Sources" ? .directory : .file, size: 128, mtime_ms: 0, hidden: false) }, truncated: false)
    }
    func preview(_ path: String) async throws -> ThyraRPC.FilePreview {
        let text = path.hasSuffix(".md") ? "# Atlas\n\nA **Swift** workspace.\n\n- Build the app\n- Run the tests" :
            path.hasSuffix(".html") ? "<h1>Atlas</h1>" : "import SwiftUI\n\nstruct Atlas: App {\n    // A new window\n    var body: some Scene { WindowGroup { Text(\"Atlas\") } }\n}"
        return .init(workspace_id: "w", checkout_path: "/Studio/Atlas", root: "/", path: path,
                     size: text.utf8.count, mtime_ms: 0, text: text, binary: false, truncated: false)
    }
    func download(_ preview: ThyraRPC.FilePreview) async throws -> Data { Data((preview.text ?? "").utf8) }
}
#endif
