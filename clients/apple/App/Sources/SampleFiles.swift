#if DEBUG
import UIKit
import ThyraKit

actor SampleFiles: InspectorSource {
    private var saved: String?
    private var version = 1
    private let root = "/Studio/Atlas"

    func list(_ path: String) async throws -> ThyraRPC.FileExplorerList {
        let names = path.isEmpty || path == root ? ["Sources", "README.md", "index.html", "Guide.pdf"] : ["App.swift"]
        return .init(workspace_id: "w", checkout_path: root, root: root, path: path,
                     entries: names.map { .init(name: $0, path: path.isEmpty ? $0 : path + "/" + $0,
                         type: $0 == "Sources" ? .directory : .file, size: 128, mtime_ms: 0, hidden: false) }, truncated: false)
    }

    func preview(_ path: String) async throws -> ThyraRPC.FilePreview {
        let source = """
        import SwiftUI

        struct AtlasView: View {
            let name: String
            @State private var favorite = false

            var body: some View {
                VStack(spacing: 12) {
                    Image(systemName: "map")
                        .font(.largeTitle)

                    Text(name)
                        .font(.headline)
                    Button("Save place") {
                        favorite.toggle()
                    }
                }
                .padding()
            }
        }
        """
        let text = path.hasSuffix(".md") ? "# Atlas\n\nA **Swift** workspace.\n\n- Build the app\n- Run the tests" :
            path.hasSuffix(".html") ? "<h1>Atlas</h1>" : saved ?? source
        let pdf = path.hasSuffix(".pdf")
        return .init(workspace_id: "w", checkout_path: root, root: root, path: path, size: text.utf8.count, mtime_ms: 0,
                     text: pdf ? nil : text, binary: pdf, truncated: false,
                     absolute_path: path.hasPrefix("/") ? path : root + "/" + path, etag: String(version), editable: !pdf)
    }

    func download(_ preview: ThyraRPC.FilePreview, to url: URL) async throws {
        if preview.path.hasSuffix(".pdf") {
            try await MainActor.run {
                let renderer = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 480, height: 640))
                try renderer.writePDF(to: url) { context in
                    context.beginPage()
                    UIColor.systemIndigo.setFill()
                    context.cgContext.fill(CGRect(x: 32, y: 52, width: 416, height: 6))
                    ("Atlas" as NSString).draw(at: CGPoint(x: 32, y: 95), withAttributes: [.font: UIFont.boldSystemFont(ofSize: 38)])
                    ("A field guide to saved places" as NSString).draw(at: CGPoint(x: 32, y: 154), withAttributes: [.font: UIFont.systemFont(ofSize: 20)])
                    ("1    Open the map.\n\n2    Choose a place.\n\n3    Tap Save place." as NSString).draw(at: CGPoint(x: 32, y: 226), withAttributes: [.font: UIFont.systemFont(ofSize: 16)])
                }
            }
        } else { try Data((preview.text ?? "").utf8).write(to: url) }
    }

    func stat(_ path: String) async throws -> ThyraRPC.FileStat {
        .init(workspace_id: "w", path: path, absolute_path: path, type: .file, size: 128, mtime_ms: 0, etag: String(version), writable: true)
    }
    func write(_ path: String, text: String, etag: String, force: Bool) async throws -> ThyraRPC.SavedFile {
        if !force && (version == 2 || etag != String(version)) {
            version += 1
            throw ThyraRPC.RpcError(code: "file_conflict", current_etag: String(version), message: "File changed on disk")
        }
        saved = text
        version += 1
        return .init(workspace_id: "w", path: path, absolute_path: path, type: .file, size: text.utf8.count,
                     mtime_ms: 0, etag: String(version), writable: true, created: false)
    }
    func pageURL(_ preview: ThyraRPC.FilePreview) async throws -> URL { throw URLError(.unsupportedURL) }
    func editorRequest() async throws -> URLRequest? {
        guard !ProcessInfo.processInfo.arguments.contains("--viewer") else { return nil }
        return URLRequest(url: URL(string: "https://example.invalid/vscode/")!)
    }

    func upload(_ fileURL: URL, to directory: String, filename: String?) async throws -> WorkspaceFiles.UploadedFile {
        let name = WorkspaceFiles.sanitizeFilename(filename ?? fileURL.lastPathComponent)
        let size = (try? fileURL.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        let joined = directory.isEmpty ? name : (directory.hasSuffix("/") ? directory + name : directory + "/" + name)
        return .init(path: joined, size: size, overwritten: false, directory: directory, filename: name)
    }
}
#endif
