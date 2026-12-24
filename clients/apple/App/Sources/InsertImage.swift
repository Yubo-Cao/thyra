import ImageIO
import PhotosUI
import SwiftUI
import TerminalKit
import ThyraKit
import UniformTypeIdentifiers

/// Decode a bounded thumbnail before transcoding HEIC, camera and clipboard images.
enum PaneImage {
    static let maxBytes = 3_670_016
    static let limit = 10

    @concurrent static func thumbnail(_ data: Data) async -> UIImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 96]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary).map { UIImage(cgImage: $0) }
    }

    @concurrent static func encoded(_ data: Data) async throws -> Data {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { throw URLError(.cannotDecodeContentData) }
        let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 2560]
        guard let bitmap = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            throw URLError(.cannotDecodeContentData)
        }
        let image = UIImage(cgImage: bitmap)
        if CGImageSourceGetType(source) as String? == UTType.png.identifier,
           let png = image.pngData(), png.count <= maxBytes { return png }
        for quality: CGFloat in [0.9, 0.75, 0.55, 0.35] {
            if let bytes = image.jpegData(compressionQuality: quality), bytes.count <= maxBytes { return bytes }
        }
        throw URLError(.dataLengthExceedsMaximum)
    }

    static func quote(_ path: String) -> String {
        if path.range(of: #"^[A-Za-z0-9_./-]+$"#, options: .regularExpression) != nil { return path }
        return "'" + path.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}

@MainActor @Observable final class ImageInsertion {
    enum Pick: String, Identifiable { case camera, photos, files, uploadFile, paste; var id: String { rawValue } }
    var choice = false
    var photos = false
    var camera = false
    var files = false
    var anyFiles = false
    var progress: String?
    var issue: String?
    private weak var target: OpenTerminal?
    private var paneID: String?
    private var forDraft = false

    func start(_ model: AppEnvironment, paste: Bool = false) {
        guard progress == nil, let tab = model.current?.voiceTarget, !tab.ended, let pane = model.pane(for: tab) else { return }
        target = tab
        forDraft = tab.isComposerVisible
        paneID = pane.paneID
        if paste { select(.paste, model: model) } else { choice = true }
    }

    func select(_ pick: Pick, model: AppEnvironment) {
        switch pick {
        case .photos: photos = true
        case .camera: camera = true
        case .files: files = true
        case .uploadFile: anyFiles = true
        case .paste:
            guard let data = UIPasteboard.general.image?.pngData() else { issue = "No image on the clipboard."; return }
            upload(model, count: 1) { _ in data }
        }
    }

    func upload(_ model: AppEnvironment, count: Int, read: @escaping @MainActor (Int) async throws -> Data) {
        guard progress == nil, count > 0, let tab = target, let paneID else { return }
        guard count <= PaneImage.limit else { issue = "Choose up to ten images."; return }
        progress = "Preparing image"
        Task { [forDraft] in
            defer { progress = nil }
            do {
                try await deliver(to: tab, paneID: paneID, forDraft: forDraft, count: count, read: { index in
                    try await PaneImage.encoded(read(index))
                }) {
                    guard model.current?.voiceTarget === tab, !tab.ended, model.pane(for: tab)?.paneID == paneID else {
                        throw SettingsFailure.invalid("The original pane is no longer active.")
                    }
                }
            } catch { issue = error.localizedDescription }
        }
    }

    func insert(_ png: Data, caption: String? = nil, from route: InspectorRoute, in model: AppEnvironment) async throws {
        guard progress == nil else { throw SettingsFailure.invalid("Another upload is in progress.") }
        let tab = try route.target(in: model)
        guard let paneID = try route.paneID(in: model) else { throw ThyraClient.Failure.disconnected }
        progress = "Preparing image"
        defer { progress = nil }
        try await deliver(to: tab, paneID: paneID, forDraft: tab.isComposerVisible, count: 1, caption: caption, read: { _ in
            if png.count <= PaneImage.maxBytes { return png }
            return try await PaneImage.encoded(png)
        }) {
            guard route.canUpload(in: model), try route.target(in: model) === tab,
                  try route.paneID(in: model) == paneID else {
                throw SettingsFailure.invalid("The original pane is no longer available for input.")
            }
        }
    }

    private func deliver(to tab: OpenTerminal, paneID: String, forDraft: Bool, count: Int, caption: String? = nil,
                         read: (Int) async throws -> Data, checkTarget: () throws -> Void) async throws {
        let draft = forDraft ? tab.draftSync : nil
        var paths: [String] = []
        var chips: [PromptImage] = []
        for index in 0..<count {
            try checkTarget()
            progress = "Uploading \(index + 1) of \(count)"
            let image = try await read(index)
            try checkTarget()
            let path = if let draft { try await draft.uploadImage(image) }
                else { try await attach(image, to: tab, paneID: paneID) }
            paths.append(path)
            if forDraft, let bitmap = UIImage(data: image),
               let thumbnail = await bitmap.byPreparingThumbnail(ofSize: CGSize(width: 96, height: 96)) {
                chips.append(PromptImage(path: PaneImage.quote(path), image: thumbnail))
            }
        }
        try checkTarget()
        var text = paths.map(PaneImage.quote).joined(separator: " ")
        if let caption, !caption.isEmpty { text += " " + caption }
        Logger.log("composer.image", session: tab.session.id, code: paths.count, reason: forDraft ? "draft" : "pane")
        if forDraft {
            guard draft === tab.draftSync else { throw ThyraClient.Failure.disconnected }
            tab.insertImages(paths, caption: caption, chips: chips)
        } else if let pane = tab.pane {
            await pane.paste(text)
        } else {
            #if DEBUG
            if let fake = tab.session.backend as? FakeSession { await fake.send(Data(text.utf8)) }
            #endif
        }
    }

    private func attach(_ data: Data, to tab: OpenTerminal, paneID: String) async throws -> String {
        if let pane = tab.pane { return try await pane.uploadImage(data, to: paneID) }
        #if DEBUG
        if let fake = tab.session.backend as? FakeSession {
            return try fake.attachImage(.init(image_base64: data.base64EncodedString(), pane_id: paneID)).path
        }
        #endif
        throw ThyraClient.Failure.disconnected
    }
}

struct ImageInsertionHost: ViewModifier {
    let model: AppEnvironment
    @State private var selection: [PhotosPickerItem] = []

    func body(content: Content) -> some View {
        @Bindable var images = model.imageInsertion
        content
            .overlay(alignment: .top) {
                if let progress = images.progress {
                    HStack { ProgressView(); Text(progress).font(.subheadline) }
                        .padding(.horizontal).padding(.vertical, 9).glassEffect().padding(.top, 8)
                }
            }
            .confirmationDialog("Insert Image", isPresented: $images.choice) {
                Button("Paste Image") { images.select(.paste, model: model) }
                Button("Photos") { images.select(.photos, model: model) }
                if UIImagePickerController.isSourceTypeAvailable(.camera) {
                    Button("Camera") { images.select(.camera, model: model) }
                }
                Button("Files") { images.select(.files, model: model) }
                Button("Upload Any File…") { images.select(.uploadFile, model: model) }
            }
            .background {
                Color.clear.fileImporter(isPresented: $images.anyFiles, allowedContentTypes: [.item],
                                         allowsMultipleSelection: true) { result in
                    do {
                        model.receiveSharedFiles(try result.get())
                    } catch { images.issue = error.localizedDescription }
                }
            }
            .photosPicker(isPresented: $images.photos, selection: $selection, maxSelectionCount: PaneImage.limit,
                          selectionBehavior: .ordered, matching: .images)
            .onChange(of: selection) {
                let items = selection
                selection = []
                images.upload(model, count: items.count) { index in
                    guard let data = try await items[index].loadTransferable(type: Data.self) else { throw URLError(.cannotDecodeContentData) }
                    return data
                }
            }
            .fileImporter(isPresented: $images.files, allowedContentTypes: [.image], allowsMultipleSelection: true) { result in
                do {
                    let urls = try result.get()
                    images.upload(model, count: urls.count) { index in
                        let url = urls[index]
                        let scoped = url.startAccessingSecurityScopedResource()
                        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                        return try Data(contentsOf: url, options: .mappedIfSafe)
                    }
                } catch { images.issue = error.localizedDescription }
            }
            .sheet(isPresented: $images.camera) {
                ImageCamera { data in
                    images.camera = false
                    if let data { images.upload(model, count: 1) { _ in data } }
                }.ignoresSafeArea()
            }
            .alert("Cannot Insert Image", isPresented: Binding(get: { images.issue != nil }, set: { _ in images.issue = nil })) {
                Button("OK") { images.issue = nil }
            } message: { Text(images.issue ?? "") }
    }
}

struct ImageCamera: UIViewControllerRepresentable {
    let finish: (Data?) -> Void
    final class Delegate: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
        let finish: (Data?) -> Void
        init(finish: @escaping (Data?) -> Void) { self.finish = finish }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { finish(nil) }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            finish((info[.originalImage] as? UIImage)?.jpegData(compressionQuality: 0.95))
        }
    }
    func makeCoordinator() -> Delegate { Delegate(finish: finish) }
    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }
    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}
}

extension AppEnvironment {
    func installImageButton(on controller: TerminalViewController) {
        let id = "terminal.accessoryImage"
        guard !controller.accessoryExtras.contains(where: { $0.accessibilityIdentifier == id }) else { return }
        let action = UIAction(title: "Insert Image", image: UIImage(systemName: "photo.badge.plus")) { [weak self] _ in
            guard let self else { return }
            imageInsertion.start(self)
        }
        action.accessibilityIdentifier = id
        controller.accessoryExtras.append(action)
    }
}
