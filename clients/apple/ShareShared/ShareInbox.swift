import Foundation
import ImageIO
import UIKit
import UniformTypeIdentifiers

/// Shared file-staging inbox between the iOS Share Extension and the Thyra app.
/// Files are copied into a per-transfer directory inside the App Group container
/// (or a local temporary directory when opened via "Open in Thyra" / Drag & Drop)
/// so large attachments stream directly from disk without exhausting extension memory.
enum ShareInbox {
    static let appGroup = "group.fun.yubo.thyra"
    static let urlScheme = "thyra"
    static let shareHost = "share"
    static let folderName = "IncomingShare"
    static let manifestFilename = "manifest.json"
    static let maxItems = 10

    struct Manifest: Codable, Sendable, Equatable, Identifiable {
        let id: UUID
        let createdAt: Date
        var items: [Item]
        /// True when staged in the App Group container; false for in-app temporary staging.
        var inAppGroup: Bool
    }

    struct Item: Codable, Sendable, Equatable, Identifiable {
        enum Kind: String, Codable, Sendable { case file, image, text, url }
        let id: UUID
        let kind: Kind
        let filename: String?
        let relativePath: String?
        let uti: String?
        let size: Int64
        let text: String?
        let urlString: String?

        var displayName: String {
            if let filename, !filename.isEmpty { return filename }
            if let urlString, !urlString.isEmpty { return urlString }
            if let text, !text.isEmpty {
                let first = text.split(whereSeparator: \.isNewline).first.map(String.init) ?? text
                return first.count > 64 ? String(first.prefix(64)) + "…" : first
            }
            return "Shared Item"
        }
    }

    static func shareURL(for id: UUID) -> URL? {
        var components = URLComponents()
        components.scheme = urlScheme
        components.host = shareHost
        components.path = "/" + id.uuidString
        return components.url
    }

    static func shareID(from url: URL) -> UUID? {
        guard url.scheme?.lowercased() == urlScheme, url.host?.lowercased() == shareHost else { return nil }
        let raw = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return UUID(uuidString: raw)
    }

    static func rootDirectory(inAppGroup: Bool) -> URL? {
        let base: URL?
        if inAppGroup {
            base = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup)
        } else {
            base = FileManager.default.temporaryDirectory
        }
        return base?.appending(path: folderName, directoryHint: .isDirectory)
    }

    static func transferDirectory(id: UUID, inAppGroup: Bool) -> URL? {
        rootDirectory(inAppGroup: inAppGroup)?.appending(path: id.uuidString, directoryHint: .isDirectory)
    }

    static func fileURL(for item: Item, in manifest: Manifest) -> URL? {
        guard let relativePath = item.relativePath,
              let dir = transferDirectory(id: manifest.id, inAppGroup: manifest.inAppGroup) else { return nil }
        return dir.appending(path: relativePath)
    }

    static func prepareTransferDirectory(id: UUID = UUID(), inAppGroup: Bool) throws -> URL {
        guard let dir = transferDirectory(id: id, inAppGroup: inAppGroup) else {
            throw CocoaError(.fileNoSuchFile)
        }
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    static func save(_ manifest: Manifest) throws {
        let dir = try prepareTransferDirectory(id: manifest.id, inAppGroup: manifest.inAppGroup)
        let data = try JSONEncoder().encode(manifest)
        try data.write(to: dir.appending(path: manifestFilename), options: .atomic)
    }

    static func load(id: UUID) -> Manifest? {
        for inAppGroup in [true, false] {
            guard let dir = transferDirectory(id: id, inAppGroup: inAppGroup) else { continue }
            let file = dir.appending(path: manifestFilename)
            if let data = try? Data(contentsOf: file),
               let manifest = try? JSONDecoder().decode(Manifest.self, from: data) {
                return manifest
            }
        }
        return nil
    }

    static func pending(inAppGroup: Bool = true) -> [Manifest] {
        guard let root = rootDirectory(inAppGroup: inAppGroup),
              let entries = try? FileManager.default.contentsOfDirectory(
                at: root, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles])
        else { return [] }
        return entries.compactMap { dir -> Manifest? in
            let file = dir.appending(path: manifestFilename)
            guard let data = try? Data(contentsOf: file),
                  let manifest = try? JSONDecoder().decode(Manifest.self, from: data),
                  !manifest.items.isEmpty else { return nil }
            return manifest
        }.sorted { $0.createdAt < $1.createdAt }
    }

    static func remove(id: UUID) {
        for inAppGroup in [true, false] {
            if let dir = transferDirectory(id: id, inAppGroup: inAppGroup) {
                try? FileManager.default.removeItem(at: dir)
            }
        }
    }

    static func pruneStale(olderThan age: TimeInterval = 24 * 3600) {
        let cutoff = Date().addingTimeInterval(-age)
        for inAppGroup in [true, false] {
            guard let root = rootDirectory(inAppGroup: inAppGroup),
                  let entries = try? FileManager.default.contentsOfDirectory(
                    at: root, includingPropertiesForKeys: [.contentModificationDateKey], options: [.skipsHiddenFiles])
            else { continue }
            for dir in entries {
                let mtime = (try? dir.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                if mtime < cutoff { try? FileManager.default.removeItem(at: dir) }
            }
        }
    }

    static func sanitizedFilename(_ raw: String?, fallbackExtension: String? = nil) -> String {
        let candidate = ((raw ?? "") as NSString).lastPathComponent
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "\\", with: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        var name = (candidate.isEmpty || candidate == "." || candidate == "..") ? "shared-file" : candidate
        if (name as NSString).pathExtension.isEmpty, let ext = fallbackExtension, !ext.isEmpty {
            name += "." + ext
        }
        return name
    }

    static func uniqueDestination(in directory: URL, preferredFilename: String) -> (url: URL, relativeName: String) {
        let sanitized = sanitizedFilename(preferredFilename)
        let ns = sanitized as NSString
        let stem = ns.deletingPathExtension
        let ext = ns.pathExtension
        var attempt = sanitized
        var index = 2
        while FileManager.default.fileExists(atPath: directory.appending(path: attempt).path) {
            attempt = ext.isEmpty ? "\(stem)-\(index)" : "\(stem)-\(index).\(ext)"
            index += 1
        }
        return (directory.appending(path: attempt), attempt)
    }

    static func isImage(url: URL, uti: String? = nil) -> Bool {
        if let uti, let type = UTType(uti), type.conforms(to: .image) { return true }
        let ext = url.pathExtension
        if !ext.isEmpty, let type = UTType(filenameExtension: ext), type.conforms(to: .image) { return true }
        return false
    }

    static func copyFile(_ source: URL, preferredName: String? = nil, uti: String? = nil, into directory: URL) throws -> Item {
        let ext = source.pathExtension.isEmpty ? (uti.flatMap { UTType($0)?.preferredFilenameExtension }) : source.pathExtension
        let preferred = sanitizedFilename(preferredName ?? source.lastPathComponent, fallbackExtension: ext)
        let (destination, relativeName) = uniqueDestination(in: directory, preferredFilename: preferred)
        try FileManager.default.copyItem(at: source, to: destination)
        let size = Int64((try? destination.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
        let kind: Item.Kind = isImage(url: destination, uti: uti) ? .image : .file
        return Item(id: UUID(), kind: kind, filename: preferred, relativePath: relativeName,
                    uti: uti, size: size, text: nil, urlString: nil)
    }

    static func writeData(_ data: Data, preferredName: String, uti: String? = nil, kind: Item.Kind? = nil,
                          into directory: URL) throws -> Item {
        let ext = uti.flatMap { UTType($0)?.preferredFilenameExtension }
        let preferred = sanitizedFilename(preferredName, fallbackExtension: ext)
        let (destination, relativeName) = uniqueDestination(in: directory, preferredFilename: preferred)
        try data.write(to: destination, options: .atomic)
        let resolvedKind = kind ?? (isImage(url: destination, uti: uti) ? .image : .file)
        return Item(id: UUID(), kind: resolvedKind, filename: preferred, relativePath: relativeName,
                    uti: uti, size: Int64(data.count), text: nil, urlString: nil)
    }

    static let maxAttachImageBytes = 3_670_016

    /// Decode a bounded thumbnail directly from disk so large photos stay well inside extension memory limits.
    static func thumbnail(for url: URL, maxPixelSize: CGFloat = 96) -> UIImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: cgImage)
    }

    /// Downsample and transcode an image file on disk for `pane.attach_image` without decoding a full-size bitmap.
    static func encodeImageForPane(at url: URL) throws -> Data {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else {
            throw URLError(.cannotDecodeContentData)
        }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 2560,
        ]
        guard let bitmap = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            throw URLError(.cannotDecodeContentData)
        }
        let image = UIImage(cgImage: bitmap)
        if CGImageSourceGetType(source) as String? == UTType.png.identifier,
           let png = image.pngData(), png.count <= maxAttachImageBytes {
            return png
        }
        for quality: CGFloat in [0.9, 0.75, 0.55, 0.35] {
            if let bytes = image.jpegData(compressionQuality: quality), bytes.count <= maxAttachImageBytes {
                return bytes
            }
        }
        throw URLError(.dataLengthExceedsMaximum)
    }

    static func shellQuote(_ path: String) -> String {
        if path.range(of: #"^[A-Za-z0-9_./-]+$"#, options: .regularExpression) != nil { return path }
        return "'" + path.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}
