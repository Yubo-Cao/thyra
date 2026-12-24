import InspectorKit
import SwiftUI
import TerminalKit
import ThyraKit

struct InspectorDocument: View {
    let model: AppEnvironment
    let route: InspectorRoute
    let files: any InspectorSource
    let location: InspectorLocation
    @State private var file: ThyraRPC.FilePreview
    @State private var editor: EditorModel
    @State private var commands = CodeCommands()
    @State private var editing = false
    @State private var source: Bool
    @State private var revision = 0
    @State private var media: InspectorMedia?
    @State private var selecting = false
    @State private var region: CGRect?
    @State private var snip: InspectorSnip?
    @State private var inserted = false
    @State private var temporary: TemporaryFile?
    private struct Export: Identifiable {
        let id = UUID()
        let file: TemporaryFile
        let share: Bool
    }
    @State private var exporting: Export?
    @State private var downloading = false
    @State private var reloading = false
    @State private var issue: String?
    @State private var discard = false
    @State private var jump = false
    @State private var number = ""
    @State private var page: ForwardedPage?
    @State private var request: URLRequest?
    @State private var linked: InspectorLocation?
    @Environment(\.scenePhase) private var scene
    @Environment(\.colorScheme) private var scheme

    init(model: AppEnvironment, route: InspectorRoute, files: any InspectorSource, location: InspectorLocation, initial: ThyraRPC.FilePreview) {
        self.model = model
        self.route = route
        self.files = files
        self.location = location
        _file = State(initialValue: initial)
        _source = State(initialValue: location.position != nil)
        _editor = State(initialValue: EditorModel(text: initial.text ?? "", etag: initial.etag ?? ""))
    }

    private var path: String { file.absolute_path ?? file.path }
    private var kind: PreviewKind { PreviewKind(file) }
    private var rendered: Bool { !editing && !source && (kind == .markdown || kind == .html) }
    private var binary: Bool { [.binary, .pdf, .image].contains(kind) }
    private var language: SourceLanguage? { SourceLanguage(path: path, size: file.size) }

    var body: some View {
        @Bindable var state = editor
        VStack(spacing: 0) {
            if editor.changedOnDisk {
                HStack {
                    Label("Changed on disk", systemImage: "exclamationmark.triangle")
                    Spacer()
                    Button("Reload") {
                        if editor.dirty { editor.conflict = true } else { reload() }
                    }
                }.font(.subheadline).padding().background(.orange.opacity(0.12))
            }
            if file.truncated && !binary {
                Text("Showing a partial preview").font(.footnote).foregroundStyle(.secondary).padding(8)
            }
            content
                .allowsHitTesting(!selecting)
                .overlay {
                    if selecting { SnipSelection(rect: $region) }
                }
            if !binary && !rendered {
                HStack {
                    Text(language?.rawValue ?? "Plain text")
                    if let position = location.position, !editing {
                        Text("Line \(position.line), Col \(position.col)").accessibilityIdentifier("inspector.position")
                    }
                    Spacer()
                    if editor.dirty { Text("Unsaved").foregroundStyle(.orange) }
                    Text("UTF-8")
                }
                .font(.caption.monospaced()).foregroundStyle(.secondary)
                .padding(.horizontal).padding(.vertical, 7).background(.bar)
            }
        }
        .disabled(reloading)
        .navigationBarBackButtonHidden(editing || selecting)
        .interactiveDismissDisabled(editor.dirty || editor.saving || selecting)
        .navigationDestination(item: $linked) { item in
            InspectorPage(model: model, route: route, files: files, location: item)
        }
        .toolbar {
            if selecting { selectionActions } else { actions }
        }
        .sheet(item: $snip) { item in
            SnipAnnotation(model: model, route: route, snip: item, path: path, checkout: file.checkout_path) {
                snip = nil
                selecting = false
                inserted = true
            }
        }
        .overlay(alignment: .top) {
            if inserted {
                Label("Inserted", systemImage: "checkmark.circle.fill")
                    .padding(.horizontal).padding(.vertical, 10).background(.regularMaterial, in: .capsule)
                    .padding(.top, 12).allowsHitTesting(false)
                    .task {
                        try? await Task.sleep(for: .seconds(2))
                        inserted = false
                    }
            }
        }
        .sheet(item: $exporting) { FileExport($0.file, share: $0.share) }
        .sheet(item: $page) { PortBrowser(page: $0) }
        .sheet(isPresented: $state.conflict) {
            VStack(spacing: 16) {
                Image(systemName: "doc.badge.clock").font(.largeTitle).foregroundStyle(.orange)
                Text("File changed on disk").font(.title3.bold())
                Text("Reload discards your edits. Overwrite replaces the version on the server.")
                    .foregroundStyle(.secondary).multilineTextAlignment(.center)
                HStack {
                    Button("Reload", role: .destructive) { reload() }
                    Button("Overwrite", role: .destructive) { save(force: true) }
                }.buttonStyle(.bordered)
                Button("Keep Editing") { editor.conflict = false }.buttonStyle(.borderedProminent)
            }.padding().presentationDetents([.height(325)])
        }
        .confirmationDialog("Discard unsaved changes?", isPresented: $discard, titleVisibility: .visible) {
            Button("Discard Changes", role: .destructive) { model.panel = nil }
            Button("Keep Editing", role: .cancel) {}
        }
        .alert("Go to Line", isPresented: $jump) {
            TextField("Line or line:column", text: $number).keyboardType(.numbersAndPunctuation)
            Button("Go") {
                let parts = number.split(separator: ":")
                if let first = parts.first, let line = Int(first) {
                    commands.jump(.init(line, col: parts.count > 1 ? Int(parts[1]) ?? 1 : 1))
                }
            }
            Button("Cancel", role: .cancel) {}
        }
        .alert("File Unavailable", isPresented: Binding(get: { issue != nil }, set: { _ in issue = nil })) {
            Button("OK") { issue = nil }
        } message: { Text(issue ?? "") }
        .task { request = try? await files.editorRequest() }
        .task(id: revision) { if binary { await fetch() } }
        .onChange(of: scene) {
            guard scene == .active, file.editable == true else { return }
            Task {
                let tag = editor.etag
                if let result = try? await files.stat(path), tag == editor.etag { editor.check(result.etag) }
            }
        }
    }

    @ViewBuilder private var content: some View {
        if binary {
            if let media {
                media.overlay(alignment: .topLeading) {
                    if case .pdf(let view) = media, !selecting { PDFPageIndicator(view: view) }
                }
            } else if let temporary { QuickLookPreview(temporary) }
            else if downloading { ProgressView("Downloading").frame(maxHeight: .infinity) }
            else { ContentUnavailableView("No Preview", systemImage: "doc", description: Text("Try Download or Share.")) }
        } else if rendered && kind == .markdown {
            ScrollView {
                MarkdownView(editor.text).frame(maxWidth: .infinity, alignment: .leading).padding()
            }.environment(\.openURL, OpenURLAction { url in
                if ["http", "https"].contains(url.scheme) { return .systemAction }
                guard url.scheme == nil, url.host == nil, !url.path.isEmpty else { return .discarded }
                let parent = URL(filePath: path).deletingLastPathComponent()
                linked = .init(path: parent.appending(path: url.path).standardizedFileURL.path)
                return .handled
            })
        } else if rendered {
            HTMLFile(files: files, file: file, text: editor.text).id(revision)
        } else {
            let theme = TerminalTheme.resolve(model.settings.value.appearance.theme, dark: scheme == .dark)
            CodeView(editor: editor, commands: commands, language: language, position: location.position,
                     editing: editing, foreground: color(theme.foreground), background: UIColor(theme.paper),
                     palette: theme.ansi.suffix(theme.isDark ? 8 : 16).map(color))
                .id(theme.id + String(revision))
        }
    }

    private func color(_ rgb: UInt32) -> UIColor {
        UIColor(red: CGFloat(rgb >> 16) / 255, green: CGFloat(rgb >> 8 & 255) / 255, blue: CGFloat(rgb & 255) / 255, alpha: 1)
    }

    @ToolbarContentBuilder private var selectionActions: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button("Cancel") { selecting = false }
        }
        ToolbarItem(placement: .primaryAction) {
            Button(kind == .pdf ? "Whole page" : kind == .image ? "Whole image" : "Visible area") {
                annotate(nil)
            }
        }
        ToolbarItem(placement: .confirmationAction) {
            Button("Annotate") { annotate(region) }
                .disabled(region == nil).accessibilityIdentifier("snip.annotate")
        }
    }

    private func annotate(_ rect: CGRect?) {
        if let media {
            snip = media.snip(rect)
        } else if let image = commands.snapshot(in: rect) {
            snip = InspectorSnip(image: image, kind: .code)
        }
        if snip == nil { issue = "Select an area inside the document." }
    }

    @ToolbarContentBuilder private var actions: some ToolbarContent {
        ToolbarItemGroup(placement: .primaryAction) {
            if route.tabID != nil && (media != nil || (!binary && !rendered)) {
                Button("Snip", systemImage: "viewfinder") {
                    region = nil
                    selecting = true
                }.disabled(reloading || editor.saving).accessibilityIdentifier("inspector.snip")
            }
            if file.editable == true && !binary {
                if editing {
                    Button("Save", systemImage: "checkmark") { save() }
                        .keyboardShortcut("s").disabled(editor.saving || reloading).accessibilityIdentifier("inspector.save")
                } else {
                    Button("Edit", systemImage: "pencil") { editing = true }
                        .disabled(reloading).accessibilityIdentifier("inspector.edit")
                }
            }
            if !editing {
                Button("Share", systemImage: "square.and.arrow.up") { export(share: true) }
                    .disabled(downloading || editor.dirty)
                    .accessibilityIdentifier("inspector.share")
            }
            Menu("File Actions", systemImage: "ellipsis.circle") {
                if !binary && !rendered {
                    Button("Find", systemImage: "magnifyingglass") { commands.find(replace: false) }.keyboardShortcut("f")
                    if editing { Button("Replace", systemImage: "arrow.triangle.2.circlepath") { commands.find(replace: true) } }
                    Button("Go to Line", systemImage: "number") { number = ""; jump = true }.keyboardShortcut("l")
                }
                if !editing && (kind == .markdown || kind == .html) {
                    Button(source ? "Rendered" : "Source", systemImage: "chevron.left.forwardslash.chevron.right") { source.toggle() }
                }
                Section {
                    Button("Share", systemImage: "square.and.arrow.up") { export(share: true) }
                    Button("Download", systemImage: "square.and.arrow.down") { export(share: false) }
                }.disabled(downloading || editor.dirty)
                if route.tabID != nil {
                    Button("Insert Path in Pane", systemImage: "arrow.turn.down.left") {
                        Task {
                            guard let tab = try? route.target(in: model) else { return }
                            await model.insertText(PaneImage.quote(path), into: tab)
                            inserted = true
                        }
                    }
                }
                Button("Copy Path", systemImage: "doc.on.doc") { UIPasteboard.general.string = path }
                if path.hasPrefix(file.checkout_path + "/") {
                    Button("Copy Relative Path") { UIPasteboard.general.string = String(path.dropFirst(file.checkout_path.count + 1)) }
                }
                if !editing {
                    Button("Reveal in Folder", systemImage: "folder") {
                        linked = .init(path: (path as NSString).deletingLastPathComponent, directory: true)
                    }
                    Button("Workspace", systemImage: "folder.badge.gearshape") { linked = .init(path: "", directory: true) }
                }
                if let request {
                    Button("Open in VS Code", systemImage: "macwindow") {
                        page = ForwardedPage.editor(request, folder: file.checkout_path, path: path, position: location.position)
                    }.disabled(editor.dirty)
                }
            }.accessibilityIdentifier("inspector.actions")
        }
        ToolbarItem(placement: .confirmationAction) {
            Button("Done") { if editor.dirty { discard = true } else { model.panel = nil } }
                .disabled(editor.saving).accessibilityIdentifier("inspector.done")
        }
    }

    private func fetch() async {
        guard temporary == nil, !downloading else { return }
        downloading = true
        defer { downloading = false }
        do {
            let asset = try TemporaryFile(name: location.name)
            try await files.download(file, to: asset.url)
            media = InspectorMedia(url: asset.url, kind: kind)
            temporary = asset
        } catch { issue = error.localizedDescription }
    }
    private func export(share: Bool) {
        Task {
            await fetch()
            if let temporary { exporting = Export(file: temporary, share: share) }
        }
    }
    private func reload() {
        guard !reloading, !editor.saving else { return }
        reloading = true
        let submitted = editor.text
        Task {
            defer { reloading = false }
            do {
                let next = try await files.preview(path)
                guard editor.text.utf8.elementsEqual(submitted.utf8) else { return }
                file = next
                editor.reload(text: next.text ?? "", etag: next.etag ?? "")
                editing = false
                media = nil
                temporary = nil
                revision += 1
            } catch { editor.conflict = false; issue = error.localizedDescription }
        }
    }
    private func save(force: Bool = false) {
        Task {
            do {
                try await editor.save(overwrite: force) { text, tag, force in
                    do { return .saved(try await files.write(path, text: text, etag: tag, force: force).etag) }
                    catch let error as ThyraRPC.RpcError where error.code == "file_conflict" { return .conflict(error.current_etag) }
                }
                if !editor.dirty { editing = false; reload() }
            } catch { editor.conflict = false; issue = error.localizedDescription }
        }
    }
}
