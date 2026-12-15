import Foundation
import Testing
import UniformTypeIdentifiers
@testable import Thyra

struct ShareInboxTests {
    @Test func shareURLRoundTripsAndRejectsForeignSchemes() throws {
        let id = UUID()
        let url = try #require(ShareInbox.shareURL(for: id))
        #expect(url.absoluteString == "thyra://share/\(id.uuidString)")
        #expect(ShareInbox.shareID(from: url) == id)
        #expect(ShareInbox.shareID(from: URL(string: "https://example.com/share/\(id.uuidString)")!) == nil)
        #expect(ShareInbox.shareID(from: URL(string: "thyra://other/\(id.uuidString)")!) == nil)
        #expect(ShareInbox.shareID(from: URL(string: "thyra://share/not-a-uuid")!) == nil)
    }

    @Test func stagingCopiesFilesAvoidsCollisionsAndCleansUp() throws {
        let id = UUID()
        defer { ShareInbox.remove(id: id) }
        let dir = try ShareInbox.prepareTransferDirectory(id: id, inAppGroup: false)

        let first = try ShareInbox.writeData(Data("alpha".utf8), preferredName: "../report.pdf",
                                             uti: UTType.pdf.identifier, into: dir)
        let second = try ShareInbox.writeData(Data("beta".utf8), preferredName: "report.pdf",
                                              uti: UTType.pdf.identifier, into: dir)
        let image = try ShareInbox.writeData(Data([0x89, 0x50, 0x4E, 0x47]), preferredName: "photo",
                                             uti: UTType.png.identifier, into: dir)

        #expect(first.kind == .file && first.filename == "report.pdf" && first.relativePath == "report.pdf")
        #expect(second.kind == .file && second.relativePath == "report-2.pdf")
        #expect(image.kind == .image && image.filename == "photo.png")

        let manifest = ShareInbox.Manifest(id: id, createdAt: Date(), items: [first, second, image], inAppGroup: false)
        try ShareInbox.save(manifest)
        let loaded = try #require(ShareInbox.load(id: id))
        #expect(loaded == manifest)
        let firstURL = try #require(ShareInbox.fileURL(for: first, in: loaded))
        #expect(try Data(contentsOf: firstURL) == Data("alpha".utf8))

        ShareInbox.remove(id: id)
        #expect(ShareInbox.load(id: id) == nil)
    }

    @MainActor @Test func incomingShareURLAndFileURLOpenSharePanel() throws {
        let settings = SettingsStore(file: URL.temporaryDirectory.appending(path: UUID().uuidString + ".json"))
        let model = AppEnvironment(settings: settings, fake: true)

        // 1. Custom URL scheme handoff from Share Extension.
        let id = UUID()
        defer { ShareInbox.remove(id: id) }
        let dir = try ShareInbox.prepareTransferDirectory(id: id, inAppGroup: false)
        let item = try ShareInbox.writeData(Data("hello".utf8), preferredName: "note.txt",
                                            uti: UTType.plainText.identifier, kind: .file, into: dir)
        let manifest = ShareInbox.Manifest(id: id, createdAt: Date(), items: [item], inAppGroup: false)
        try ShareInbox.save(manifest)
        model.handleIncomingURL(try #require(ShareInbox.shareURL(for: id)))
        guard case .share(let opened) = model.panel else {
            Issue.record("Expected .share panel to open for thyra://share URL")
            return
        }
        #expect(opened.id == id && opened.items.count == 1)

        // 2. Direct file URL handoff ("Open in Thyra").
        let tempFile = URL.temporaryDirectory.appending(path: "open-in-thyra-\(UUID().uuidString).txt")
        defer { try? FileManager.default.removeItem(at: tempFile) }
        try Data("from files".utf8).write(to: tempFile)
        model.panel = nil
        model.handleIncomingURL(tempFile)
        guard case .share(let fileManifest) = model.panel else {
            Issue.record("Expected .share panel to open for file:// URL")
            return
        }
        defer { ShareInbox.remove(id: fileManifest.id) }
        #expect(fileManifest.items.count == 1)
        #expect(fileManifest.items.first?.kind == .file)
        #expect(fileManifest.items.first?.filename == tempFile.lastPathComponent)
    }
}
