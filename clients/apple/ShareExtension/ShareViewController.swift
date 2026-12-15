import ObjectiveC
import UIKit
import UniformTypeIdentifiers

/// System Share Sheet extension for Thyra.
/// Copies shared files/images/text/URLs into the shared App Group staging folder
/// without loading large payloads into memory, then hands off directly to Thyra.
@MainActor
final class ShareViewController: UIViewController {
    private let card = UIVisualEffectView(effect: UIBlurEffect(style: .systemMaterial))
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let statusLabel = UILabel()
    private let actionButton = UIButton(type: .system)
    private var started = false
    private var stagedID: UUID?
    private var handoffTask: Task<Void, Never>?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor.black.withAlphaComponent(0.25)

        card.layer.cornerRadius = 18
        card.clipsToBounds = true
        card.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(card)

        spinner.startAnimating()

        statusLabel.text = "Sending to Thyra…"
        statusLabel.font = .preferredFont(forTextStyle: .headline)
        statusLabel.textAlignment = .center
        statusLabel.numberOfLines = 0

        var cancelConfig = UIButton.Configuration.plain()
        cancelConfig.title = "Cancel"
        actionButton.configuration = cancelConfig
        actionButton.addTarget(self, action: #selector(cancelTapped), for: .touchUpInside)

        let stack = UIStackView(arrangedSubviews: [spinner, statusLabel, actionButton])
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        card.contentView.addSubview(stack)

        NSLayoutConstraint.activate([
            card.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            card.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            card.widthAnchor.constraint(greaterThanOrEqualToConstant: 240),
            card.widthAnchor.constraint(lessThanOrEqualTo: view.widthAnchor, constant: -48),
            stack.topAnchor.constraint(equalTo: card.contentView.topAnchor, constant: 22),
            stack.bottomAnchor.constraint(equalTo: card.contentView.bottomAnchor, constant: -16),
            stack.leadingAnchor.constraint(equalTo: card.contentView.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: card.contentView.trailingAnchor, constant: -24),
        ])
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !started else { return }
        started = true
        handoffTask = Task { [weak self] in
            await self?.processShare()
        }
    }

    @objc private func cancelTapped() {
        handoffTask?.cancel()
        if let stagedID { ShareInbox.remove(id: stagedID) }
        extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
    }

    private func showFailure(_ message: String) {
        spinner.stopAnimating()
        spinner.isHidden = true
        statusLabel.text = message
        var config = UIButton.Configuration.borderedProminent()
        config.title = "Done"
        actionButton.configuration = config
    }

    private func processShare() async {
        ShareInbox.pruneStale()
        guard let extensionItems = extensionContext?.inputItems as? [NSExtensionItem] else {
            showFailure("Nothing to share.")
            return
        }
        let providers = extensionItems.flatMap { $0.attachments ?? [] }
        guard !providers.isEmpty else {
            showFailure("No supported items were shared.")
            return
        }

        let transferID = UUID()
        stagedID = transferID
        let stagingDir: URL
        do {
            stagingDir = try ShareInbox.prepareTransferDirectory(id: transferID, inAppGroup: true)
        } catch {
            showFailure("Shared storage is unavailable.")
            return
        }

        var items: [ShareInbox.Item] = []
        for provider in providers.prefix(ShareInbox.maxItems) {
            if Task.isCancelled {
                ShareInbox.remove(id: transferID)
                return
            }
            if let extracted = await extract(provider: provider, into: stagingDir) {
                items.append(extracted)
            }
        }

        guard !items.isEmpty else {
            ShareInbox.remove(id: transferID)
            showFailure("Could not read the shared items.")
            return
        }

        let manifest = ShareInbox.Manifest(id: transferID, createdAt: Date(), items: items, inAppGroup: true)
        do {
            try ShareInbox.save(manifest)
        } catch {
            ShareInbox.remove(id: transferID)
            showFailure("Could not prepare the shared files.")
            return
        }

        guard let url = ShareInbox.shareURL(for: transferID) else {
            ShareInbox.remove(id: transferID)
            showFailure("Could not open Thyra.")
            return
        }

        // Open Thyra directly via the responder chain, then dismiss the share sheet.
        stagedID = nil
        let launched = openContainingApp(url)
        if launched {
            try? await Task.sleep(for: .milliseconds(250))
            extensionContext?.completeRequest(returningItems: nil)
        } else {
            spinner.stopAnimating()
            spinner.isHidden = true
            statusLabel.text = "Saved for Thyra. Open Thyra to finish uploading."
            var config = UIButton.Configuration.borderedProminent()
            config.title = "Done"
            actionButton.configuration = config
            actionButton.removeTarget(self, action: #selector(cancelTapped), for: .touchUpInside)
            actionButton.addTarget(self, action: #selector(finishTapped), for: .touchUpInside)
        }
    }

    @objc private func finishTapped() {
        extensionContext?.completeRequest(returningItems: nil)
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

    // MARK: - Attachment Extraction

    private func extract(provider: NSItemProvider, into directory: URL) async -> ShareInbox.Item? {
        let suggested = provider.suggestedName

        // 1. Concrete file URLs (Files app, Mail attachments, PDFs, archives, source files).
        if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            if let item = await copyFileRepresentation(provider: provider, typeID: UTType.fileURL.identifier,
                                                       suggestedName: suggested, into: directory) {
                return item
            }
            if let item = await loadFileURLItem(provider: provider, suggestedName: suggested, into: directory) {
                return item
            }
        }

        // 2. Images (Photos, Screenshots, Copy Image, Safari image).
        if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
            if let item = await copyFileRepresentation(provider: provider, typeID: UTType.image.identifier,
                                                       suggestedName: suggested, into: directory) {
                return item
            }
            if let item = await loadImageFallback(provider: provider, suggestedName: suggested, into: directory) {
                return item
            }
        }

        // 3. Binary documents / PDFs / movies / archives / generic data not tagged as file-url.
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

        // 4. Web URLs (Safari, Chrome, etc.) or file URLs reported only under public.url.
        if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
            if let item = await loadURL(provider: provider, suggestedName: suggested, into: directory) {
                return item
            }
        }

        // 5. Plain text snippets (Notes, Messages, selected text).
        if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
            if let text = await loadText(provider: provider), !text.isEmpty {
                return ShareInbox.Item(id: UUID(), kind: .text, filename: nil, relativePath: nil,
                                       uti: UTType.plainText.identifier, size: Int64(text.utf8.count),
                                       text: text, urlString: nil)
            }
        }

        return nil
    }

    private func copyFileRepresentation(provider: NSItemProvider, typeID: String,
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

    private func loadFileURLItem(provider: NSItemProvider, suggestedName: String?, into directory: URL) async -> ShareInbox.Item? {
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

    private func loadImageFallback(provider: NSItemProvider, suggestedName: String?, into directory: URL) async -> ShareInbox.Item? {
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

    private func loadURL(provider: NSItemProvider, suggestedName: String?, into directory: URL) async -> ShareInbox.Item? {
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

    private func loadText(provider: NSItemProvider) async -> String? {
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
