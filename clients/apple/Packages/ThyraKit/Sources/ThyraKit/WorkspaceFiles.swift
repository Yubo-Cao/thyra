import Foundation

public struct WorkspaceFiles: Sendable {
    public struct UploadedFile: Decodable, Sendable, Equatable {
        public let path: String
        public let size: Int
        public let overwritten: Bool
        public let directory: String?
        public let filename: String?
        public init(path: String, size: Int, overwritten: Bool, directory: String? = nil, filename: String? = nil) {
            self.path = path
            self.size = size
            self.overwritten = overwritten
            self.directory = directory
            self.filename = filename
        }
    }

    public static let maxUploadBytes = 128 * 1024 * 1024

    let connection: ThyraConnection
    let scope: ThyraConnection.Context
    let workspace: String
    let currentPane: @Sendable () async throws -> String?

    private func host(_ path: String) async -> Bool {
        guard Self.absolute(path) else { return false }
        return await connection.hello?.principal?.role == .admin
    }

    public static func absolute(_ path: String) -> Bool {
        path.hasPrefix("/") || path == "~" || path.hasPrefix("~/") ||
            path.range(of: #"^[A-Za-z]:[/\\]"#, options: .regularExpression) != nil
    }

    public func list(_ path: String) async throws -> ThyraRPC.FileExplorerList {
        let params = ThyraRPC.FileListParams(workspace_id: workspace, path: path,
            scope: await host(path) ? .filesystem : nil, pane_id: try await currentPane(), show_hidden: true, preview: true)
        return try await connection.call(.fileList, params, as: ThyraRPC.FileExplorerList.self, in: scope)
    }

    public func preview(_ path: String) async throws -> ThyraRPC.FilePreview {
        let params = ThyraRPC.FileReadParams(inspector: true, pane_id: try await currentPane(), workspace_id: workspace, path: path,
            scope: await host(path) ? .filesystem : nil)
        return try await connection.call(.fileRead, params, as: ThyraRPC.FilePreview.self, in: scope)
    }

    public func stat(_ path: String) async throws -> ThyraRPC.FileStat {
        let params = ThyraRPC.FileStatParams(pane_id: try await currentPane(), workspace_id: workspace, path: path, scope: await host(path) ? .filesystem : nil)
        return try await connection.call(.fileStat, params, as: ThyraRPC.FileStat.self, in: scope)
    }

    public func write(_ path: String, text: String, etag: String, force: Bool) async throws -> ThyraRPC.SavedFile {
        let params = ThyraRPC.FileWriteParams(content: text, expected_etag: etag, force: force, pane_id: try await currentPane(),
            workspace_id: workspace, path: path, scope: await host(path) ? .filesystem : nil)
        return try await connection.call(.fileWrite, params, as: ThyraRPC.SavedFile.self, in: scope)
    }

    /// Return a scoped request only when this host exposes the embedded editor.
    public func editorRequest() async throws -> URLRequest? {
        guard await connection.hello?.principal?.role == .admin else { return nil }
        var request = try await connection.editorRequest(in: scope)
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        struct Availability: Decodable { let connections: [String] }
        let (data, response) = try await session.data(for: request, delegate: DownloadPolicy())
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              try JSONDecoder().decode(Availability.self, from: data).connections.contains(scope.id),
              try await connection.context() == scope else { return nil }
        request.url = request.url?.deletingLastPathComponent().deletingLastPathComponent().appending(path: "vscode/")
        return request
    }

    /// The address of an HTML file as a live page, with its scripts and neighboring files. The address
    /// itself grants reading that folder for a short time, so the page's web view needs no login.
    public func pageURL(_ preview: ThyraRPC.FilePreview) async throws -> URL {
        let request = try await connection.pageRequest(preview, in: scope)
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let (_, response) = try await session.data(for: request, delegate: DownloadPolicy())
        guard let http = response as? HTTPURLResponse, http.statusCode == 307, let origin = request.url,
              let location = http.value(forHTTPHeaderField: "Location"),
              let url = URL(string: location, relativeTo: origin)?.absoluteURL,
              url.scheme == origin.scheme, url.host == origin.host, url.port == origin.port
        else { throw URLError(.badServerResponse) }
        return url
    }

    static func pageRequest(_ file: ThyraRPC.FilePreview, upgrade: URLRequest, scope: ThyraConnection.Context) throws -> URLRequest {
        func encode(_ part: String) throws -> String {
            guard ![".", ".."].contains(part),
                  let value = part.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(.init(charactersIn: "-_.~")))
            else { throw URLError(.badURL) }
            return value
        }
        let filesystem = file.scope == .filesystem || (file.scope == nil && absolute(file.path))
        let parts = file.path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).filter { $0 != "." }.map(String.init)
        let route = try ["file/raw", scope.generation.map(String.init) ?? "-", encode(file.workspace_id),
                         filesystem ? "filesystem" : "workspace", "-"] + parts.map(encode)
        var request = try scopedRequest(route.joined(separator: "/"), query: [], upgrade: upgrade, scope: scope)
        request.setValue("iframe", forHTTPHeaderField: "Sec-Fetch-Dest")
        return request
    }

    func downloadRequest(_ preview: ThyraRPC.FilePreview) async throws -> URLRequest {
        // A retained preview can predate a pane move.
        try await connection.downloadRequest(preview, pane: currentPane() ?? preview.pane_id, in: scope)
    }

    public func download(_ preview: ThyraRPC.FilePreview, to destination: URL) async throws {
        guard preview.workspace_id == workspace else { throw ThyraClient.Failure.unknownConnection }
        guard (0...64 * 1024 * 1024).contains(preview.size) else { throw URLError(.dataLengthExceedsMaximum) }
        let request = try await downloadRequest(preview)
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let (file, response) = try await session.download(for: request, delegate: DownloadPolicy())
        defer { try? FileManager.default.removeItem(at: file) }
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
              try file.resourceValues(forKeys: [.fileSizeKey]).fileSize == preview.size,
              try await connection.context() == scope else { throw URLError(.badServerResponse) }
        try FileManager.default.moveItem(at: file, to: destination)
    }

    public func download(_ preview: ThyraRPC.FilePreview) async throws -> Data {
        let file = URL.temporaryDirectory.appending(component: UUID().uuidString)
        try await download(preview, to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        return try Data(contentsOf: file, options: .mappedIfSafe)
    }

    /// Stream a local file up to 128 MiB into `directory` (workspace-relative, or an absolute host path for admins).
    public func upload(_ fileURL: URL, to directory: String, filename: String? = nil) async throws -> UploadedFile {
        let name = Self.sanitizeFilename(filename ?? fileURL.lastPathComponent)
        if let size = try? fileURL.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > Self.maxUploadBytes {
            throw URLError(.dataLengthExceedsMaximum)
        }
        let filesystem = await host(directory)
        let request = try await connection.uploadRequest(workspace: workspace, directory: directory, filename: name,
                                                         filesystem: filesystem, in: scope)
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let (data, response) = try await session.upload(for: request, fromFile: fileURL, delegate: DownloadPolicy())
        return try await decodeUpload(data: data, response: response)
    }

    public func upload(_ data: Data, to directory: String, filename: String) async throws -> UploadedFile {
        guard data.count <= Self.maxUploadBytes else { throw URLError(.dataLengthExceedsMaximum) }
        let name = Self.sanitizeFilename(filename)
        let filesystem = await host(directory)
        let request = try await connection.uploadRequest(workspace: workspace, directory: directory, filename: name,
                                                         filesystem: filesystem, in: scope)
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let (body, response) = try await session.upload(for: request, from: data, delegate: DownloadPolicy())
        return try await decodeUpload(data: body, response: response)
    }

    private func decodeUpload(data: Data, response: URLResponse) async throws -> UploadedFile {
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        guard try await connection.context() == scope else { throw ThyraClient.Failure.disconnected }
        if http.statusCode != 200 {
            struct FailurePayload: Decodable { let error: String? }
            if let message = (try? JSONDecoder().decode(FailurePayload.self, from: data))?.error, !message.isEmpty {
                throw ThyraRPC.RpcError(code: "upload_failed", current_etag: nil, message: message)
            }
            if http.statusCode == 413 { throw URLError(.dataLengthExceedsMaximum) }
            throw URLError(.badServerResponse)
        }
        return try JSONDecoder().decode(UploadedFile.self, from: data)
    }

    public static func sanitizeFilename(_ raw: String) -> String {
        let leaf = (raw as NSString).lastPathComponent
        let cleaned = leaf.replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "\\", with: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty || cleaned == "." || cleaned == ".." { return "shared-file" }
        return cleaned
    }

    static func uploadRequest(workspace: String, directory: String, filename: String, filesystem: Bool,
                              upgrade: URLRequest, scope: ThyraConnection.Context) throws -> URLRequest {
        var query = [
            URLQueryItem(name: "workspace_id", value: workspace),
            URLQueryItem(name: "directory", value: directory),
            URLQueryItem(name: "filename", value: sanitizeFilename(filename)),
        ]
        if let generation = scope.generation { query.append(.init(name: "connection_generation", value: String(generation))) }
        if filesystem { query.append(.init(name: "scope", value: "filesystem")) }
        var request = try scopedRequest("file/upload", query: query, upgrade: upgrade, scope: scope)
        request.httpMethod = "POST"
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        return request
    }

    static func request(_ preview: ThyraRPC.FilePreview, pane: String?, upgrade: URLRequest, scope: ThyraConnection.Context) throws -> URLRequest {
        var query = [URLQueryItem(name: "workspace_id", value: preview.workspace_id), .init(name: "path", value: preview.path)]
        if let generation = scope.generation { query.append(.init(name: "connection_generation", value: String(generation))) }
        if let pane { query.append(.init(name: "pane_id", value: pane)) }
        if preview.scope == .filesystem || (preview.scope == nil && absolute(preview.path)) { query.append(.init(name: "scope", value: "filesystem")) }
        if let revision = preview.resource_revision { query.append(.init(name: "resource_revision", value: String(revision))) }
        return try scopedRequest("file/download", query: query, upgrade: upgrade, scope: scope)
    }

    static func scopedRequest(_ endpoint: String, query: [URLQueryItem], upgrade: URLRequest,
                              scope: ThyraConnection.Context) throws -> URLRequest {
        guard let origin = upgrade.value(forHTTPHeaderField: "Origin"), var parts = URLComponents(string: origin),
              !scope.id.isEmpty, ![".", ".."].contains(scope.id),
              let id = scope.id.addingPercentEncoding(withAllowedCharacters: .alphanumerics)
        else { throw ThyraClient.Failure.invalidOrigin }
        parts.percentEncodedPath = "/api/connections/" + id + "/" + endpoint
        if !query.isEmpty { parts.queryItems = query }
        parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let url = parts.url else { throw ThyraClient.Failure.invalidOrigin }
        var request = URLRequest(url: url)
        request.httpShouldHandleCookies = false
        request.setValue(upgrade.value(forHTTPHeaderField: "Cookie"), forHTTPHeaderField: "Cookie")
        request.setValue(origin, forHTTPHeaderField: "Origin")
        return request
    }
}

final class DownloadPolicy: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? { nil }
}

extension ThyraWorkspaceModel {
    public func files(in workspace: String, pane: String? = nil) async throws -> WorkspaceFiles {
        try await files(in: workspace) { pane }
    }

    public func files(in workspace: String, currentPane: @escaping @Sendable () async throws -> String?) async throws -> WorkspaceFiles {
        try await WorkspaceFiles(connection: connection, scope: connection.context(), workspace: workspace, currentPane: currentPane)
    }
}
