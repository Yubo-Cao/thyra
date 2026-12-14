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
    enum Pick: String, Identifiable { case camera, photos, files, paste; var id: String { rawValue } }
    var choice = false
    var photos = false
    var camera = false
    var files = false
    var progress: String?
    var issue: String?
    private weak var target: OpenTerminal?
    private var paneID: String?

    func start(_ model: AppEnvironment, paste: Bool = false) {
        guard progress == nil, let tab = model.current, !tab.ended, let pane = model.pane(for: tab) else { return }
        target = tab
        paneID = pane.paneID
        if paste { select(.paste, model: model) } else { choice = true }
    }

    func select(_ pick: Pick, model: AppEnvironment) {
        switch pick {
        case .photos: photos = true
        case .camera: camera = true
        case .files: files = true
        case .paste:
            guard let data = UIPasteboard.general.image?.pngData() else { issue = "No image on the clipboard."; return }
            upload(model, count: 1) { _ in data }
        }
    }

    func upload(_ model: AppEnvironment, count: Int, read: @escaping @MainActor (Int) async throws -> Data) {
        guard progress == nil, count > 0, let tab = target, let paneID else { return }
        guard count <= PaneImage.limit else { issue = "Choose up to ten images."; return }
        progress = "Preparing image"
        Task {
            defer { progress = nil }
            do {
                @MainActor func checkTarget() throws {
                    guard model.current === tab, !tab.ended, model.pane(for: tab)?.paneID == paneID else {
                        throw SettingsFailure.invalid("The original pane is no longer active.")
                    }
                }
                var paths: [String] = []
                for index in 0..<count {
                    try checkTarget()
                    progress = "Uploading \(index + 1) of \(count)"
                    let image = try await PaneImage.encoded(read(index))
                    try checkTarget()
                    if let pane = tab.session.backend as? ThyraSession {
                        paths.append(try await pane.uploadImage(image, to: paneID))
                    }
                    #if DEBUG
                    if let fake = tab.session.backend as? FakeSession {
                        let result = try fake.attachImage(.init(image_base64: image.base64EncodedString(), pane_id: paneID))
                        paths.append(result.path)
                    }
                    #endif
                }
                try checkTarget()
                let text = paths.map(PaneImage.quote).joined(separator: " ")
                if let pane = tab.session.backend as? ThyraSession {
                    await pane.paste(text)
                }
                #if DEBUG
                if let fake = tab.session.backend as? FakeSession { await fake.send(Data(text.utf8)) }
                #endif
            } catch { issue = error.localizedDescription }
        }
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
        guard let bar = controller.keyboardAccessory,
              let row = bar.subviews.compactMap({ $0 as? UIScrollView }).first?.subviews.compactMap({ $0 as? UIStackView }).first,
              !row.arrangedSubviews.contains(where: { $0.accessibilityIdentifier == "terminal.accessoryImage" }) else { return }
        let button = UIButton(type: .system)
        button.setImage(UIImage(systemName: "photo.badge.plus"), for: .normal)
        button.accessibilityLabel = "Insert Image"
        button.accessibilityIdentifier = "terminal.accessoryImage"
        button.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            imageInsertion.start(self)
        }, for: .touchUpInside)
        row.insertArrangedSubview(button, at: 0)
        button.widthAnchor.constraint(equalToConstant: 42).isActive = true
        button.heightAnchor.constraint(equalToConstant: 42).isActive = true
    }
}

/// Replace the terminal's own paste binding while a Thyra pane has focus.
/// A command on the parent ShortcutHost loses to this nearer responder.
final class PaneImageController: TerminalViewController {
    weak var model: AppEnvironment?

    override var keyCommands: [UIKeyCommand]? {
        let commands = super.keyCommands
        guard model != nil else { return commands }
        return commands?.map { command in
            guard command.input == "v", command.modifierFlags == .command else { return command }
            let paste = UIKeyCommand(input: "v", modifierFlags: .command, action: #selector(pasteClipboard))
            paste.wantsPriorityOverSystemBehavior = true
            paste.allowsAutomaticLocalization = false
            paste.allowsAutomaticMirroring = false
            return paste
        }
    }

    @objc private func pasteClipboard() {
        guard let model, model.current?.controller === self, model.panel == nil, model.credentials.requests.isEmpty,
              hasKeyboardFocus, !inputSuspended else { return }
        let board = UIPasteboard.general
        if board.hasStrings {
            if let text = board.string { paste(text) }
        } else if board.hasImages {
            model.imageInsertion.start(model, paste: true)
        }
    }
}
