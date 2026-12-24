import SwiftUI
import ThyraKit
import UniformTypeIdentifiers

extension AppEnvironment {
    /// Mirror configured servers, credentials, and the currently active workspace/pane into
    /// the shared Keychain group so the iOS Share Extension can upload directly.
    func syncShareBridge(store: ShareBridgeStore = .shared) {
        guard !fake else { return }
        let servers = settings.value.servers
        var preferredServerID: UUID?
        var preferredWorkspaceID: String?
        var preferredPaneID: String?
        var preferredDirectory: String?

        if let active = current?.voiceTarget, !active.ended,
           let destination = destination(for: active) {
            let pane = pane(for: active)
            preferredServerID = destination.server.id
            preferredWorkspaceID = destination.workspace.id
            preferredPaneID = active.paneID ?? pane?.paneID
            preferredDirectory = pane?.cwd
        } else if let firstServer = servers.first {
            preferredServerID = firstServer.id
            if let firstWorkspace = workspaces[firstServer.id]?.workspaces.first(where: { $0.canEdit != false }) {
                preferredWorkspaceID = firstWorkspace.id
                let firstPane = firstWorkspace.tabs.flatMap(\.panes).first
                preferredPaneID = firstPane?.paneID
                preferredDirectory = firstPane?.cwd
            }
        }

        let snapshot = ShareBridgeStore.Snapshot(
            servers: servers,
            preferredServerID: preferredServerID,
            preferredWorkspaceID: preferredWorkspaceID,
            preferredPaneID: preferredPaneID,
            preferredDirectory: preferredDirectory,
            updatedAt: Date()
        )
        try? store.saveSnapshot(snapshot)

        for server in servers {
            if server.usesAuthCookie,
               let data = try? credentials.secrets.data(SecretStore.cookie(server)) {
                try? store.saveCookie(String(decoding: data, as: UTF8.self), for: server)
            } else {
                try? store.saveCookie(nil, for: server)
            }
            if let data = try? credentials.secrets.data(SecretStore.tailnet(server)),
               let session = try? JSONDecoder().decode(TailnetSignIn.Session.self, from: data) {
                try? store.saveTailnetSession(session, for: server)
            } else {
                try? store.saveTailnetSession(nil, for: server)
            }
        }
    }

    /// Open a staged transfer from the iOS Share Extension (`thyra://share/<id>`)
    /// or a file opened via Files / Mail / AirDrop ("Open in Thyra").
    func handleIncomingURL(_ url: URL) {
        ShareInbox.pruneStale()
        if let id = ShareInbox.shareID(from: url) {
            if let manifest = ShareInbox.load(id: id) {
                panel = .share(manifest)
            }
            return
        }
        if let id = CardLink.id(in: url) {
            panel = .cardLink(id)
            return
        }
        guard url.isFileURL else { return }
        receiveSharedFiles([url])
    }

    /// Surface any transfer staged by the Share Extension if the app launched cold
    /// before receiving `onOpenURL`.
    func consumePendingShares() {
        ShareInbox.pruneStale()
        guard panel == nil, let first = ShareInbox.pending(inAppGroup: true).first else { return }
        panel = .share(first)
    }

    /// Stage local file URLs (from `.fileImporter` or "Open in Thyra") and open the share sheet.
    func receiveSharedFiles(_ urls: [URL]) {
        guard !urls.isEmpty else { return }
        let transferID = UUID()
        guard let dir = try? ShareInbox.prepareTransferDirectory(id: transferID, inAppGroup: false) else {
            error = "Could not prepare temporary storage for the shared files."
            return
        }
        var items: [ShareInbox.Item] = []
        for url in urls.prefix(ShareInbox.maxItems) {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            if let item = try? ShareInbox.copyFile(url, into: dir) {
                items.append(item)
            }
        }
        guard !items.isEmpty else {
            ShareInbox.remove(id: transferID)
            error = "Could not read the selected files."
            return
        }
        let manifest = ShareInbox.Manifest(id: transferID, createdAt: Date(), items: items, inAppGroup: false)
        do {
            try ShareInbox.save(manifest)
            panel = .share(manifest)
        } catch {
            ShareInbox.remove(id: transferID)
            self.error = error.localizedDescription
        }
    }

    /// Accept iPad Drag & Drop payloads (files, images, URLs, or text) onto Thyra.
    func receiveDrop(_ providers: [NSItemProvider]) -> Bool {
        let supported = [UTType.fileURL.identifier, UTType.image.identifier, UTType.url.identifier,
                         UTType.plainText.identifier, UTType.data.identifier]
        let matching = providers.filter { provider in
            supported.contains { provider.hasItemConformingToTypeIdentifier($0) }
        }
        guard !matching.isEmpty else { return false }
        Task { [weak self] in
            guard let self else { return }
            let transferID = UUID()
            guard let dir = try? ShareInbox.prepareTransferDirectory(id: transferID, inAppGroup: false) else { return }
            var items: [ShareInbox.Item] = []
            for provider in matching.prefix(ShareInbox.maxItems) {
                if let item = await Self.extractDropped(provider: provider, into: dir) {
                    items.append(item)
                }
            }
            guard !items.isEmpty else {
                ShareInbox.remove(id: transferID)
                return
            }
            let manifest = ShareInbox.Manifest(id: transferID, createdAt: Date(), items: items, inAppGroup: false)
            if (try? ShareInbox.save(manifest)) != nil {
                self.panel = .share(manifest)
            } else {
                ShareInbox.remove(id: transferID)
            }
        }
        return true
    }

    private static func extractDropped(provider: NSItemProvider, into dir: URL) async -> ShareInbox.Item? {
        let suggested = provider.suggestedName
        if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            if let item = await copyRepresentation(provider, typeID: UTType.fileURL.identifier, suggested: suggested, into: dir) {
                return item
            }
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
            if let item = await copyRepresentation(provider, typeID: UTType.image.identifier, suggested: suggested, into: dir) {
                return item
            }
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.data.identifier),
           !provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
           !provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
            if let item = await copyRepresentation(provider, typeID: UTType.data.identifier, suggested: suggested, into: dir) {
                return item
            }
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
            let loaded: ShareInbox.Item? = await withCheckedContinuation { continuation in
                provider.loadItem(forTypeIdentifier: UTType.url.identifier) { item, _ in
                    let url = (item as? URL) ?? (item as? Data).flatMap { URL(dataRepresentation: $0, relativeTo: nil) }
                    guard let url else { continuation.resume(returning: nil); return }
                    if url.isFileURL {
                        let scoped = url.startAccessingSecurityScopedResource()
                        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                        continuation.resume(returning: try? ShareInbox.copyFile(url, preferredName: suggested, into: dir))
                    } else {
                        let raw = url.absoluteString
                        continuation.resume(returning: ShareInbox.Item(
                            id: UUID(), kind: .url, filename: nil, relativePath: nil,
                            uti: UTType.url.identifier, size: Int64(raw.utf8.count), text: nil, urlString: raw
                        ))
                    }
                }
            }
            if let loaded { return loaded }
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
            let text: String? = await withCheckedContinuation { continuation in
                provider.loadItem(forTypeIdentifier: UTType.plainText.identifier) { item, _ in
                    if let s = item as? String { continuation.resume(returning: s) }
                    else if let d = item as? Data, let s = String(data: d, encoding: .utf8) { continuation.resume(returning: s) }
                    else { continuation.resume(returning: nil) }
                }
            }
            if let text, !text.isEmpty {
                return ShareInbox.Item(id: UUID(), kind: .text, filename: nil, relativePath: nil,
                                       uti: UTType.plainText.identifier, size: Int64(text.utf8.count),
                                       text: text, urlString: nil)
            }
        }
        return nil
    }

    private static func copyRepresentation(_ provider: NSItemProvider, typeID: String,
                                           suggested: String?, into dir: URL) async -> ShareInbox.Item? {
        await withCheckedContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: typeID) { url, _ in
                guard let url else { continuation.resume(returning: nil); return }
                let preferred: String
                if let suggested, !suggested.isEmpty {
                    let ext = url.pathExtension
                    preferred = (suggested as NSString).pathExtension.isEmpty && !ext.isEmpty ? "\(suggested).\(ext)" : suggested
                } else {
                    preferred = url.lastPathComponent
                }
                continuation.resume(returning: try? ShareInbox.copyFile(url, preferredName: preferred, uti: typeID, into: dir))
            }
        }
    }

    /// Deliver a remote file path or text snippet into an open terminal pane or its composer draft.
    func insertText(_ text: String, into tab: OpenTerminal, separate: Bool = true) async {
        let target = tab.voiceTarget
        if target.isComposerVisible {
            target.insertDraft(text, separate: separate)
        } else if let pane = target.pane {
            await pane.paste(text)
        } else {
            #if DEBUG
            if let fake = target.session.backend as? FakeSession { await fake.send(Data(text.utf8)) }
            #endif
        }
    }
}

struct IncomingShareSheet: View {
    let model: AppEnvironment
    let manifest: ShareInbox.Manifest

    private enum ImageDelivery: String, CaseIterable {
        case insertImage = "Insert Image"
        case uploadFile = "Upload File"
    }

    private struct TargetOption: Identifiable, Hashable {
        let serverID: UUID
        let serverName: String
        let workspaceID: String
        let workspaceLabel: String
        let paneID: String?
        let paneTitle: String?
        let cwd: String?
        let tabID: UUID?
        var id: String { "\(serverID.uuidString)::\(workspaceID)::\(paneID ?? "")::\(tabID?.uuidString ?? "")" }
        var label: String {
            if let paneTitle { return "\(workspaceLabel) · \(paneTitle)" }
            return "\(workspaceLabel) (Folder only)"
        }
    }

    @State private var selectedTargetID = ""
    @State private var directory = ""
    @State private var insertPath = true
    @State private var imageDelivery: ImageDelivery = .insertImage
    @State private var progress: String?
    @State private var issue: String?
    @State private var finished = false

    private var fileItems: [ShareInbox.Item] {
        manifest.items.filter { $0.kind == .file || $0.kind == .image }
    }
    private var textItems: [ShareInbox.Item] {
        manifest.items.filter { $0.kind == .text || $0.kind == .url }
    }
    private var allImages: Bool {
        !manifest.items.isEmpty && manifest.items.allSatisfy { $0.kind == .image }
    }
    private var textOnly: Bool {
        fileItems.isEmpty && !textItems.isEmpty
    }

    private var targets: [TargetOption] {
        var options: [TargetOption] = []
        var seen = Set<String>()

        // 1. Active open Thyra tab first so the default matches what the user is looking at.
        if let active = model.current?.voiceTarget, !active.ended,
           let destination = model.destination(for: active) {
            let pane = model.pane(for: active)
            let opt = TargetOption(
                serverID: destination.server.id,
                serverName: destination.server.name,
                workspaceID: destination.workspace.id,
                workspaceLabel: destination.workspace.title,
                paneID: active.paneID ?? pane?.paneID,
                paneTitle: pane?.title ?? active.title,
                cwd: pane?.cwd,
                tabID: active.id
            )
            options.append(opt)
            seen.insert(opt.id)
        }

        // 2. Other open Thyra tabs.
        for tab in model.tabs where !tab.ended {
            let active = tab.voiceTarget
            guard let destination = model.destination(for: active) else { continue }
            let pane = model.pane(for: active)
            let opt = TargetOption(
                serverID: destination.server.id,
                serverName: destination.server.name,
                workspaceID: destination.workspace.id,
                workspaceLabel: destination.workspace.title,
                paneID: active.paneID ?? pane?.paneID,
                paneTitle: pane?.title ?? active.title,
                cwd: pane?.cwd,
                tabID: active.id
            )
            if seen.insert(opt.id).inserted { options.append(opt) }
        }

        // 3. All connected workspaces across configured servers (folder-only targets when no pane is open).
        for server in model.settings.value.servers {
            guard let tree = model.workspaces[server.id] else { continue }
            for ws in tree.workspaces where ws.canEdit != false {
                let firstPane = ws.tabs.flatMap(\.panes).first
                let opt = TargetOption(
                    serverID: server.id,
                    serverName: server.name,
                    workspaceID: ws.id,
                    workspaceLabel: ws.title,
                    paneID: nil,
                    paneTitle: nil,
                    cwd: firstPane?.cwd,
                    tabID: nil
                )
                if seen.insert(opt.id).inserted { options.append(opt) }
            }
        }
        return options
    }

    private var selectedTarget: TargetOption? {
        targets.first { $0.id == selectedTargetID } ?? targets.first
    }

    private var selectedTab: OpenTerminal? {
        guard let tabID = selectedTarget?.tabID else { return nil }
        for tab in model.tabs where !tab.ended {
            if tab.id == tabID { return tab }
            if let member = tab.stage?.members.values.first(where: { $0.id == tabID }) { return member }
        }
        return nil
    }

    private var usesFastImageAttach: Bool {
        allImages && selectedTab != nil && selectedTarget?.paneID != nil && imageDelivery == .insertImage
    }

    private var canSubmit: Bool {
        guard progress == nil, let target = selectedTarget else { return false }
        if textOnly { return selectedTab != nil }
        if usesFastImageAttach { return selectedTab != nil && target.paneID != nil }
        return model.workspaces[target.serverID] != nil
    }

    var body: some View {
        Form {
            Section("Shared Items (\(manifest.items.count))") {
                ForEach(manifest.items) { item in
                    itemRow(item)
                }
            }

            if targets.isEmpty {
                Section("Destination") {
                    VStack(alignment: .leading, spacing: 6) {
                        Label("No connected Thyra workspaces", systemImage: "externaldrive.badge.exclamationmark")
                            .font(.subheadline.weight(.medium))
                        Text("Connect to a Thyra server first, then retry sending your files.")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 4)
                }
            } else {
                Section("Destination") {
                    Picker("Target", selection: $selectedTargetID) {
                        ForEach(targets) { option in
                            Text("\(option.serverName) · \(option.label)").tag(option.id)
                        }
                    }

                    if allImages && selectedTab != nil && selectedTarget?.paneID != nil {
                        Picker("Action", selection: $imageDelivery) {
                            ForEach(ImageDelivery.allCases, id: \.self) { mode in
                                Text(mode.rawValue).tag(mode)
                            }
                        }
                        .pickerStyle(.segmented)
                    }

                    if !textOnly && !usesFastImageAttach {
                        VStack(alignment: .leading, spacing: 6) {
                            TextField("Workspace root or /absolute/path", text: $directory)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .font(.callout.monospaced())
                            HStack(spacing: 8) {
                                if let cwd = selectedTarget?.cwd, !cwd.isEmpty {
                                    Button("Working Dir") { directory = cwd }
                                        .buttonStyle(.bordered).controlSize(.mini)
                                }
                                Button("Workspace Root") { directory = "" }
                                    .buttonStyle(.bordered).controlSize(.mini)
                            }
                        }
                        if selectedTab != nil {
                            Toggle("Insert path into pane", isOn: $insertPath)
                        }
                    }
                }
            }

            if let progress {
                Section {
                    HStack(spacing: 12) {
                        ProgressView()
                        Text(progress).font(.subheadline)
                    }
                }
            }

            if let issue {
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
                Button("Cancel") { dismissAndClean() }.disabled(progress != nil)
            }
            ToolbarItem(placement: .confirmationAction) {
                Button(textOnly || usesFastImageAttach ? "Send" : "Upload") {
                    Task { await performShare() }
                }
                .disabled(!canSubmit)
                .accessibilityIdentifier("share.confirm")
            }
        }
        .interactiveDismissDisabled(progress != nil)
        .onAppear { seedSelection() }
        .onChange(of: selectedTargetID) { updateDefaultDirectory() }
        .onDisappear {
            if !finished { ShareInbox.remove(id: manifest.id) }
        }
    }

    @ViewBuilder
    private func itemRow(_ item: ShareInbox.Item) -> some View {
        HStack(spacing: 12) {
            if item.kind == .image, let url = ShareInbox.fileURL(for: item, in: manifest),
               let uiImage = ShareInbox.thumbnail(for: url) {
                Image(uiImage: uiImage)
                    .resizable().scaledToFill()
                    .frame(width: 40, height: 40)
                    .clipShape(.rect(cornerRadius: 8))
            } else {
                Image(systemName: icon(for: item.kind))
                    .font(.title3).foregroundStyle(Color.terminalAccent)
                    .frame(width: 32)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(item.displayName).lineLimit(2).truncationMode(.middle)
                if item.size > 0 && (item.kind == .file || item.kind == .image) {
                    Text(item.size, format: .byteCount(style: .file))
                        .font(.caption).foregroundStyle(.secondary)
                } else {
                    Text(item.kind == .url ? "Link" : "Text")
                        .font(.caption).foregroundStyle(.secondary)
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

    private func seedSelection() {
        if let first = targets.first {
            selectedTargetID = first.id
            directory = first.cwd ?? ""
        }
    }

    private func updateDefaultDirectory() {
        guard let target = selectedTarget else { return }
        directory = target.cwd ?? ""
    }

    private func dismissAndClean() {
        finished = true
        ShareInbox.remove(id: manifest.id)
        model.panel = nil
    }

    private func performShare() async {
        guard let target = selectedTarget else { return }
        issue = nil
        defer { progress = nil }

        do {
            // Case 1: Text / URLs only -> paste straight into the selected pane/composer.
            if textOnly {
                guard let tab = selectedTab else { throw ThyraClient.Failure.disconnected }
                let parts = textItems.compactMap { $0.urlString ?? $0.text }.filter { !$0.isEmpty }
                let combined = parts.joined(separator: "\n")
                progress = "Inserting into pane…"
                await model.insertText(combined, into: tab)
                dismissAndClean()
                return
            }

            // Case 2: Images using fast pane image attachment.
            if usesFastImageAttach, let tab = selectedTab, let paneID = target.paneID, let pane = tab.pane {
                var paths: [String] = []
                var chips: [PromptImage] = []
                let forDraft = tab.isComposerVisible
                let draft = forDraft ? tab.draftSync : nil
                for (index, item) in fileItems.enumerated() {
                    guard let fileURL = ShareInbox.fileURL(for: item, in: manifest) else { continue }
                    progress = "Uploading image \(index + 1) of \(fileItems.count)…"
                    let raw = try Data(contentsOf: fileURL, options: .mappedIfSafe)
                    let encoded = try await PaneImage.encoded(raw)
                    let remote = if let draft { try await draft.uploadImage(encoded) }
                        else { try await pane.uploadImage(encoded, to: paneID) }
                    let quoted = PaneImage.quote(remote)
                    paths.append(remote)
                    if forDraft, let bitmap = UIImage(data: encoded),
                       let thumb = await bitmap.byPreparingThumbnail(ofSize: CGSize(width: 96, height: 96)) {
                        chips.append(PromptImage(path: quoted, image: thumb))
                    }
                }
                if !paths.isEmpty {
                    if forDraft {
                        guard !tab.ended, draft === tab.draftSync else { throw ThyraClient.Failure.disconnected }
                        tab.insertImages(paths, chips: chips)
                    } else {
                        await pane.paste(paths.map(PaneImage.quote).joined(separator: " "))
                    }
                }
                dismissAndClean()
                return
            }

            // Case 3: General file upload via WorkspaceFiles.upload (up to 128 MiB, local or SSH host).
            guard let tree = model.workspaces[target.serverID] else { throw ThyraClient.Failure.disconnected }
            let files = try await tree.files(in: target.workspaceID, pane: target.paneID)
            let destDir = directory.trimmingCharacters(in: .whitespacesAndNewlines)
            var uploadedPaths: [String] = []

            for (index, item) in fileItems.enumerated() {
                guard let fileURL = ShareInbox.fileURL(for: item, in: manifest) else { continue }
                let name = item.filename ?? fileURL.lastPathComponent
                progress = "Uploading \(name) (\(index + 1) of \(fileItems.count))…"
                let uploaded = try await files.upload(fileURL, to: destDir, filename: name)
                uploadedPaths.append(PaneImage.quote(uploaded.path))
            }

            // Also include any shared text/URL items alongside uploaded file paths when pasting into a pane.
            if insertPath, let tab = selectedTab {
                var tokens = uploadedPaths
                tokens += textItems.compactMap { $0.urlString ?? $0.text }.filter { !$0.isEmpty }
                if !tokens.isEmpty {
                    await model.insertText(tokens.joined(separator: " "), into: tab)
                }
            }

            dismissAndClean()
        } catch {
            issue = error.localizedDescription
        }
    }
}
