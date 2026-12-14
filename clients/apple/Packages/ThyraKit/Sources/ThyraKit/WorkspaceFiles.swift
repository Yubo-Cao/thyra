import Foundation

public struct WorkspaceFiles: Sendable {
    let connection: ThyraConnection
    let scope: ThyraConnection.Context
    let workspace: String
    let currentPane: @Sendable () async throws -> String?

    private func host(_ path: String) async -> Bool {
        guard Self.absolute(path) else { return false }
        return await connection.hello?.principal?.role == .admin
    }

    static func absolute(_ path: String) -> Bool {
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

    static func request(_ preview: ThyraRPC.FilePreview, pane: String?, upgrade: URLRequest, scope: ThyraConnection.Context) throws -> URLRequest {
        guard let origin = upgrade.value(forHTTPHeaderField: "Origin"), var parts = URLComponents(string: origin),
              !scope.id.isEmpty, ![".", ".."].contains(scope.id),
              let id = scope.id.addingPercentEncoding(withAllowedCharacters: .alphanumerics)
        else { throw ThyraClient.Failure.invalidOrigin }
        parts.percentEncodedPath = "/api/connections/" + id + "/file/download"
        var query = [URLQueryItem(name: "workspace_id", value: preview.workspace_id), .init(name: "path", value: preview.path)]
        if let generation = scope.generation { query.append(.init(name: "connection_generation", value: String(generation))) }
        if let pane { query.append(.init(name: "pane_id", value: pane)) }
        if preview.scope == .filesystem || (preview.scope == nil && absolute(preview.path)) { query.append(.init(name: "scope", value: "filesystem")) }
        if let revision = preview.resource_revision { query.append(.init(name: "resource_revision", value: String(revision))) }
        parts.queryItems = query
        parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let url = parts.url else { throw ThyraClient.Failure.invalidOrigin }
        var request = URLRequest(url: url)
        request.httpShouldHandleCookies = false
        request.setValue(upgrade.value(forHTTPHeaderField: "Cookie"), forHTTPHeaderField: "Cookie")
        request.setValue(origin, forHTTPHeaderField: "Origin")
        return request
    }
}

private final class DownloadPolicy: NSObject, URLSessionTaskDelegate {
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
