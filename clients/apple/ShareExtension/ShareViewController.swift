import ObjectiveC
import Observation
import SessionKit
import SwiftUI
import ThyraKit
import UIKit
import UniformTypeIdentifiers

/// System Share Sheet extension for Thyra.
/// Connects directly to the user's configured Thyra server via shared Keychain credentials,
/// streams shared files up to 128 MiB directly from disk, and optionally inserts paths/text/URLs
/// into the active terminal pane—all inside the native iOS Share Sheet.
@MainActor
final class ShareViewController: UIViewController {
    private let model = ShareExtensionModel()
    private var started = false
    private var loadTask: Task<Void, Never>?

    override func viewDidLoad() {
        super.viewDidLoad()

        let root = ShareExtensionView(
            model: model,
            onCancel: { [weak self] in self?.cancelShare() },
            onComplete: { [weak self] in self?.completeShare() },
            onOpenApp: { [weak self] in self?.openThyraAndFinish() }
        )
        let host = UIHostingController(rootView: root)
        addChild(host)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.topAnchor.constraint(equalTo: view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        host.didMove(toParent: self)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !started else { return }
        started = true
        let inputItems = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
        loadTask = Task { [weak self] in
            await self?.model.start(inputItems: inputItems)
        }
    }

    private func cancelShare() {
        loadTask?.cancel()
        model.cleanup()
        extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
    }

    private func completeShare() {
        loadTask?.cancel()
        model.cleanup()
        extensionContext?.completeRequest(returningItems: nil)
    }

    private func openThyraAndFinish() {
        if let url = URL(string: "\(ShareInbox.urlScheme)://") {
            _ = openContainingApp(url)
        }
        completeShare()
    }

    private func openContainingApp(_ url: URL) -> Bool {
        let selector = NSSelectorFromString("openURL:options:completionHandler:")
        typealias OpenIMP = @convention(c) (AnyObject, Selector, NSURL, NSDictionary, (@convention(block) (Bool) -> Void)?) -> Void
        var responder: UIResponder? = self
        while let current = responder {
            if current.responds(to: selector),
               let method = class_getInstanceMethod(type(of: current), selector) {
                let imp = unsafeBitCast(method_getImplementation(method), to: OpenIMP.self)
                imp(current, selector, url as NSURL, [:], nil)
                return true
            }
            responder = current.next
        }
        return false
    }
}

@MainActor @Observable
private final class ShareExtensionModel {
    enum ImageDelivery: String, CaseIterable {
        case insertImage = "Insert Image"
        case uploadFile = "Upload File"
    }

    struct TargetOption: Identifiable, Hashable {
        let workspaceID: String
        let workspaceLabel: String
        let paneID: String?
        let paneTitle: String?
        let cwd: String?
        var id: String { "\(workspaceID)::\(paneID ?? "")" }
        var label: String {
            if let paneTitle { return "\(workspaceLabel) · \(paneTitle)" }
            return "\(workspaceLabel) (Folder only)"
        }
    }

    let transferID = UUID()
    var items: [ShareInbox.Item] = []
    var loadingItems = true
    var servers: [ThyraServerProfile] = []
    var selectedServerID: UUID?
    var workspaceModel: ThyraWorkspaceModel?
    var selectedTargetID = ""
    var directory = ""
    var insertPath = true
    var imageDelivery: ImageDelivery = .insertImage
    var progress: String?
    var issue: String?

    private var stagingDir: URL?
    private var preferredServerID: UUID?
    private var preferredWorkspaceID: String?
    private var preferredPaneID: String?
    private var preferredDirectory: String?
    private var seededTarget = false
    private var connectTask: Task<Void, Never>?

    var fileItems: [ShareInbox.Item] {
        items.filter { $0.kind == .file || $0.kind == .image }
    }

    var textItems: [ShareInbox.Item] {
        items.filter { $0.kind == .text || $0.kind == .url }
    }

    var allImages: Bool {
        !items.isEmpty && items.allSatisfy { $0.kind == .image }
    }

    var textOnly: Bool {
        fileItems.isEmpty && !textItems.isEmpty
    }

    var selectedServer: ThyraServerProfile? {
        servers.first { $0.id == selectedServerID } ?? servers.first
    }

    var targets: [TargetOption] {
        guard let workspaceModel else { return [] }
        var options: [TargetOption] = []
        var seen = Set<String>()

        func append(_ option: TargetOption) {
            if seen.insert(option.id).inserted { options.append(option) }
        }

        let editable = workspaceModel.workspaces.filter { $0.canEdit != false }

        // 1. Prefer the active Thyra workspace + pane first when connected to the preferred server.
        if selectedServerID == preferredServerID,
           let prefWS = preferredWorkspaceID,
           let ws = editable.first(where: { $0.id == prefWS }) {
            let panes = ws.tabs.flatMap(\.panes)
            if let prefPane = preferredPaneID,
               let pane = panes.first(where: { $0.paneID == prefPane }) {
                append(TargetOption(
                    workspaceID: ws.id, workspaceLabel: ws.title,
                    paneID: pane.paneID, paneTitle: pane.title,
                    cwd: pane.cwd ?? preferredDirectory
                ))
            }
        }

        // 2. All panes across editable workspaces, then folder-only fallback per workspace.
        for ws in editable {
            let panes = ws.tabs.flatMap(\.panes)
            for pane in panes {
                append(TargetOption(
                    workspaceID: ws.id, workspaceLabel: ws.title,
                    paneID: pane.paneID, paneTitle: pane.title, cwd: pane.cwd
                ))
            }
            append(TargetOption(
                workspaceID: ws.id, workspaceLabel: ws.title,
                paneID: nil, paneTitle: nil, cwd: panes.first?.cwd
            ))
        }
        return options
    }

    var selectedTarget: TargetOption? {
        targets.first { $0.id == selectedTargetID } ?? targets.first
    }

    var usesFastImageAttach: Bool {
        allImages && selectedTarget?.paneID != nil && imageDelivery == .insertImage
    }

    var canSubmit: Bool {
        guard !loadingItems, !items.isEmpty, progress == nil,
              let workspaceModel, workspaceModel.state == .connected,
              let target = selectedTarget else { return false }
        if textOnly { return target.paneID != nil }
        if usesFastImageAttach { return target.paneID != nil }
        return true
    }

    func fileURL(for item: ShareInbox.Item) -> URL? {
        guard let relativePath = item.relativePath, let stagingDir else { return nil }
        return stagingDir.appending(path: relativePath)
    }

    func start(inputItems: [NSExtensionItem]) async {
        ShareInbox.pruneStale()

        // 1. Load configured servers + preferred destination from shared Keychain and begin connecting immediately.
        if let snapshot = ShareBridgeStore.shared.loadSnapshot() {
            servers = snapshot.servers
            preferredServerID = snapshot.preferredServerID
            preferredWorkspaceID = snapshot.preferredWorkspaceID
            preferredPaneID = snapshot.preferredPaneID
            preferredDirectory = snapshot.preferredDirectory
            let initialServer = snapshot.preferredServerID.flatMap { id in
                snapshot.servers.first { $0.id == id }?.id
            } ?? snapshot.servers.first?.id
            if let initialServer {
                selectServer(initialServer)
            }
        }

        // 2. Extract shared items into temporary storage in parallel with the server connection.
        defer { loadingItems = false }
        let providers = inputItems.flatMap { $0.attachments ?? [] }
        guard !providers.isEmpty else {
            issue = "No supported items were shared."
            return
        }

        let dir: URL
        do {
            dir = try ShareInbox.prepareTransferDirectory(id: transferID, inAppGroup: false)
            stagingDir = dir
        } catch {
            issue = "Could not prepare temporary storage for the shared files."
            return
        }

        var extracted: [ShareInbox.Item] = []
        for provider in providers.prefix(ShareInbox.maxItems) {
            if Task.isCancelled { return }
            if let item = await Self.extract(provider: provider, into: dir) {
                extracted.append(item)
            }
        }
        items = extracted
        if items.isEmpty {
            issue = "Could not read the shared items."
        }
    }

    func selectServer(_ serverID: UUID) {
        selectedServerID = serverID
        seededTarget = false
        selectedTargetID = ""
        directory = ""
        issue = nil
        connectTask?.cancel()
        workspaceModel?.invalidateConnection()

        let source = ShareBridgeServerSource(servers: servers)
        let model = ThyraWorkspaceModel(serverID: serverID, source: source)
        model.onSnapshot = { [weak self] _ in
            self?.seedTargetIfNeeded()
        }
        workspaceModel = model
        connectTask = Task { [weak self, weak model] in
            guard let model else { return }
            await model.connect()
            self?.seedTargetIfNeeded()
        }
    }

    func retryConnect() {
        guard let serverID = selectedServerID else { return }
        selectServer(serverID)
    }

    func seedTargetIfNeeded() {
        guard !seededTarget, let first = targets.first else { return }
        seededTarget = true
        selectedTargetID = first.id
        directory = first.cwd ?? ""
    }

    func updateDefaultDirectory() {
        guard let target = selectedTarget else { return }
        directory = target.cwd ?? ""
    }

    func performShare() async -> Bool {
        guard let workspaceModel, let target = selectedTarget else { return false }
        issue = nil
        defer { progress = nil }

        do {
            // Case 1: Text / URLs only -> insert straight into the selected pane.
            if textOnly {
                guard let paneID = target.paneID else {
                    throw ThyraClient.Failure.invalidTerminal
                }
                let combined = textItems.compactMap { $0.urlString ?? $0.text }
                    .filter { !$0.isEmpty }
                    .joined(separator: "\n")
                progress = "Sending to pane…"
                try await workspaceModel.sendInput(combined, to: paneID)
                return true
            }

            // Case 2: Images using fast pane image attachment.
            if usesFastImageAttach, let paneID = target.paneID {
                var paths: [String] = []
                for (index, item) in fileItems.enumerated() {
                    guard let url = fileURL(for: item) else { continue }
                    progress = "Uploading image \(index + 1) of \(fileItems.count)…"
                    let encoded = try await Task.detached(priority: .userInitiated) {
                        try ShareInbox.encodeImageForPane(at: url)
                    }.value
                    let remote = try await workspaceModel.attachImage(encoded, to: paneID)
                    paths.append(ShareInbox.shellQuote(remote))
                }
                if !paths.isEmpty {
                    progress = "Inserting into pane…"
                    try await workspaceModel.sendInput(paths.joined(separator: " "), to: paneID)
                }
                return true
            }

            // Case 3: General file upload via WorkspaceFiles.upload (up to 128 MiB, streaming from disk).
            let files = try await workspaceModel.files(in: target.workspaceID, pane: target.paneID)
            let destDir = directory.trimmingCharacters(in: .whitespacesAndNewlines)
            var uploadedPaths: [String] = []

            for (index, item) in fileItems.enumerated() {
                guard let url = fileURL(for: item) else { continue }
                let name = item.filename ?? url.lastPathComponent
                progress = "Uploading \(name) (\(index + 1) of \(fileItems.count))…"
                let uploaded = try await files.upload(url, to: destDir, filename: name)
                uploadedPaths.append(ShareInbox.shellQuote(uploaded.path))
            }

            if insertPath, let paneID = target.paneID {
                var tokens = uploadedPaths
                tokens += textItems.compactMap { $0.urlString ?? $0.text }.filter { !$0.isEmpty }
                if !tokens.isEmpty {
                    progress = "Inserting path into pane…"
                    try await workspaceModel.sendInput(tokens.joined(separator: " "), to: paneID)
                }
            }
            return true
        } catch {
            issue = error.localizedDescription
            return false
        }
    }

    func cleanup() {
        connectTask?.cancel()
        connectTask = nil
        workspaceModel?.invalidateConnection()
        workspaceModel = nil
        ShareInbox.remove(id: transferID)
        stagingDir = nil
    }

    // MARK: - Attachment Extraction

    private static func extract(provider: NSItemProvider, into directory: URL) async -> ShareInbox.Item? {
        let suggested = provider.suggestedName

        if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            if let item = await copyFileRepresentation(provider: provider, typeID: UTType.fileURL.identifier,
                                                       suggestedName: suggested, into: directory) {
                return item
            }
            if let item = await loadFileURLItem(provider: provider, suggestedName: suggested, into: directory) {
                return item
            }
        }

        if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
            if let item = await copyFileRepresentation(provider: provider, typeID: UTType.image.identifier,
                                                       suggestedName: suggested, into: directory) {
                return item
            }
            if let item = await loadImageFallback(provider: provider, suggestedName: suggested, into: directory) {
                return item
            }
        }

        let fileTypes = [UTType.pdf, UTType.movie, UTType.audio, UTType.archive, UTType.spreadsheet,
                         UTType.presentation, UTType.data]
        for type in fileTypes where provider.hasItemConformingToTypeIdentifier(type.identifier) {
            if type == .data,
               provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) ||
               provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
                continue
            }
            if let item = await copyFileRepresentation(provider: provider, typeID: type.identifier,
                                                       suggestedName: suggested, into: directory) {
                return item
            }
        }

        if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
            if let item = await loadURL(provider: provider, suggestedName: suggested, into: directory) {
                return item
            }
        }

        if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
            if let text = await loadText(provider: provider), !text.isEmpty {
                return ShareInbox.Item(id: UUID(), kind: .text, filename: nil, relativePath: nil,
                                       uti: UTType.plainText.identifier, size: Int64(text.utf8.count),
                                       text: text, urlString: nil)
            }
        }

        return nil
    }

    private static func copyFileRepresentation(provider: NSItemProvider, typeID: String,
                                               suggestedName: String?, into directory: URL) async -> ShareInbox.Item? {
        await withCheckedContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: typeID) { url, _ in
                guard let url else {
                    continuation.resume(returning: nil)
                    return
                }
                let preferred = Self.preferredName(url: url, suggestedName: suggestedName)
                let item = try? ShareInbox.copyFile(url, preferredName: preferred, uti: typeID, into: directory)
                continuation.resume(returning: item)
            }
        }
    }

    private static func loadFileURLItem(provider: NSItemProvider, suggestedName: String?,
                                        into directory: URL) async -> ShareInbox.Item? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier) { item, _ in
                let url: URL?
                if let direct = item as? URL { url = direct }
                else if let data = item as? Data { url = URL(dataRepresentation: data, relativeTo: nil) }
                else { url = nil }
                guard let url, url.isFileURL else {
                    continuation.resume(returning: nil)
                    return
                }
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                let preferred = Self.preferredName(url: url, suggestedName: suggestedName)
                let copied = try? ShareInbox.copyFile(url, preferredName: preferred, uti: nil, into: directory)
                continuation.resume(returning: copied)
            }
        }
    }

    private static func loadImageFallback(provider: NSItemProvider, suggestedName: String?,
                                          into directory: URL) async -> ShareInbox.Item? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.image.identifier) { item, _ in
                if let url = item as? URL, url.isFileURL {
                    let scoped = url.startAccessingSecurityScopedResource()
                    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                    let preferred = Self.preferredName(url: url, suggestedName: suggestedName)
                    let copied = try? ShareInbox.copyFile(url, preferredName: preferred, uti: UTType.image.identifier, into: directory)
                    continuation.resume(returning: copied)
                    return
                }
                if let image = item as? UIImage, let data = image.pngData() {
                    let name = suggestedName.map { $0.hasSuffix(".png") ? $0 : "\($0).png" } ?? "shared-image.png"
                    let written = try? ShareInbox.writeData(data, preferredName: name, uti: UTType.png.identifier,
                                                            kind: .image, into: directory)
                    continuation.resume(returning: written)
                    return
                }
                if let data = item as? Data {
                    let name = suggestedName ?? "shared-image.png"
                    let written = try? ShareInbox.writeData(data, preferredName: name, uti: UTType.image.identifier,
                                                            kind: .image, into: directory)
                    continuation.resume(returning: written)
                    return
                }
                continuation.resume(returning: nil)
            }
        }
    }

    private static func loadURL(provider: NSItemProvider, suggestedName: String?,
                                into directory: URL) async -> ShareInbox.Item? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.url.identifier) { item, _ in
                let url: URL?
                if let direct = item as? URL { url = direct }
                else if let text = item as? String { url = URL(string: text) }
                else if let data = item as? Data { url = URL(dataRepresentation: data, relativeTo: nil) }
                else { url = nil }
                guard let url else {
                    continuation.resume(returning: nil)
                    return
                }
                if url.isFileURL {
                    let scoped = url.startAccessingSecurityScopedResource()
                    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                    let preferred = Self.preferredName(url: url, suggestedName: suggestedName)
                    let copied = try? ShareInbox.copyFile(url, preferredName: preferred, uti: nil, into: directory)
                    continuation.resume(returning: copied)
                    return
                }
                let raw = url.absoluteString
                continuation.resume(returning: ShareInbox.Item(
                    id: UUID(), kind: .url, filename: nil, relativePath: nil,
                    uti: UTType.url.identifier, size: Int64(raw.utf8.count), text: nil, urlString: raw
                ))
            }
        }
    }

    private static func loadText(provider: NSItemProvider) async -> String? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.plainText.identifier) { item, _ in
                if let text = item as? String { continuation.resume(returning: text) }
                else if let data = item as? Data, let text = String(data: data, encoding: .utf8) { continuation.resume(returning: text) }
                else { continuation.resume(returning: nil) }
            }
        }
    }

    private nonisolated static func preferredName(url: URL, suggestedName: String?) -> String {
        let actual = url.lastPathComponent
        guard let suggested = suggestedName?.trimmingCharacters(in: .whitespacesAndNewlines), !suggested.isEmpty else {
            return actual
        }
        let actualExt = url.pathExtension
        if (suggested as NSString).pathExtension.isEmpty && !actualExt.isEmpty {
            return suggested + "." + actualExt
        }
        return suggested
    }
}

private struct ShareExtensionView: View {
    @Bindable var model: ShareExtensionModel
    let onCancel: () -> Void
    let onComplete: () -> Void
    let onOpenApp: () -> Void

    var body: some View {
        NavigationStack {
            Form {
                itemsSection
                destinationSection

                if let progress = model.progress {
                    Section {
                        HStack(spacing: 12) {
                            ProgressView()
                            Text(progress).font(.subheadline)
                        }
                    }
                }

                if let issue = model.issue {
                    Section {
                        Label(issue, systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(.red)
                            .font(.subheadline)
                    }
                }
            }
            .navigationTitle("Share to Thyra")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: onCancel)
                        .disabled(model.progress != nil)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(model.textOnly || model.usesFastImageAttach ? "Send" : "Upload") {
                        Task {
                            if await model.performShare() {
                                onComplete()
                            }
                        }
                    }
                    .disabled(!model.canSubmit)
                }
            }
            .onChange(of: model.selectedTargetID) {
                model.updateDefaultDirectory()
            }
        }
    }

    @ViewBuilder
    private var itemsSection: some View {
        Section(model.items.isEmpty ? "Shared Items" : "Shared Items (\(model.items.count))") {
            if model.loadingItems {
                HStack(spacing: 12) {
                    ProgressView()
                    Text("Preparing shared items…").font(.subheadline)
                }
            } else if model.items.isEmpty {
                Text("No supported items found.")
                    .foregroundStyle(.secondary)
                    .font(.subheadline)
            } else {
                ForEach(model.items) { item in
                    itemRow(item)
                }
            }
        }
    }

    @ViewBuilder
    private var destinationSection: some View {
        Section("Destination") {
            if model.servers.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Label("Open Thyra once to connect a server", systemImage: "externaldrive.badge.exclamationmark")
                        .font(.subheadline.weight(.medium))
                    Text("Once Thyra has connected to a server, its workspaces appear here automatically.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Button("Open Thyra", action: onOpenApp)
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                }
                .padding(.vertical, 4)
            } else {
                if model.servers.count > 1 {
                    Picker("Server", selection: Binding(
                        get: { model.selectedServerID ?? model.servers[0].id },
                        set: { model.selectServer($0) }
                    )) {
                        ForEach(model.servers) { server in
                            Text(server.name).tag(server.id)
                        }
                    }
                }

                connectionContent
            }
        }
    }

    @ViewBuilder
    private var connectionContent: some View {
        switch model.workspaceModel?.state ?? .idle {
        case .idle, .connecting:
            HStack(spacing: 12) {
                ProgressView()
                Text("Connecting to \(model.selectedServer?.name ?? "server")…")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        case .failed(let reason):
            VStack(alignment: .leading, spacing: 8) {
                Label(reason, systemImage: "wifi.exclamationmark")
                    .font(.subheadline)
                    .foregroundStyle(.red)
                Button("Retry") { model.retryConnect() }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
            }
            .padding(.vertical, 4)
        case .connected:
            if model.targets.isEmpty {
                Text("No editable workspaces available on this server.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            } else {
                Picker("Target", selection: $model.selectedTargetID) {
                    ForEach(model.targets) { option in
                        Text(option.label).tag(option.id)
                    }
                }

                if model.allImages && model.selectedTarget?.paneID != nil {
                    Picker("Action", selection: $model.imageDelivery) {
                        ForEach(ShareExtensionModel.ImageDelivery.allCases, id: \.self) { mode in
                            Text(mode.rawValue).tag(mode)
                        }
                    }
                    .pickerStyle(.segmented)
                }

                if !model.textOnly && !model.usesFastImageAttach {
                    VStack(alignment: .leading, spacing: 6) {
                        TextField("Workspace root or /absolute/path", text: $model.directory)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .font(.callout.monospaced())
                        HStack(spacing: 8) {
                            if let cwd = model.selectedTarget?.cwd, !cwd.isEmpty {
                                Button("Working Dir") { model.directory = cwd }
                                    .buttonStyle(.bordered)
                                    .controlSize(.mini)
                            }
                            Button("Workspace Root") { model.directory = "" }
                                .buttonStyle(.bordered)
                                .controlSize(.mini)
                        }
                    }
                    if model.selectedTarget?.paneID != nil {
                        Toggle("Insert path into pane", isOn: $model.insertPath)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func itemRow(_ item: ShareInbox.Item) -> some View {
        HStack(spacing: 12) {
            if item.kind == .image, let url = model.fileURL(for: item),
               let uiImage = ShareInbox.thumbnail(for: url) {
                Image(uiImage: uiImage)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 40, height: 40)
                    .clipShape(.rect(cornerRadius: 8))
            } else {
                Image(systemName: icon(for: item.kind))
                    .font(.title3)
                    .foregroundStyle(.tint)
                    .frame(width: 32)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(item.displayName)
                    .lineLimit(2)
                    .truncationMode(.middle)
                if item.size > 0 && (item.kind == .file || item.kind == .image) {
                    Text(item.size, format: .byteCount(style: .file))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                } else {
                    Text(item.kind == .url ? "Link" : "Text")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    private func icon(for kind: ShareInbox.Item.Kind) -> String {
        switch kind {
        case .file: "doc.fill"
        case .image: "photo.fill"
        case .url: "link"
        case .text: "text.alignleft"
        }
    }
}
