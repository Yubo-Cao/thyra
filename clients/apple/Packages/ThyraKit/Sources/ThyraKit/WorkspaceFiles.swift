import Foundation

public struct WorkspaceFiles: Sendable {
    let connection: ThyraConnection
    let scope: ThyraConnection.Context
    let workspace: String

    static func absolute(_ path: String) -> Bool {
        path.hasPrefix("/") || path == "~" || path.hasPrefix("~/") ||
            path.range(of: #"^[A-Za-z]:[/\\]"#, options: .regularExpression) != nil
    }

    public func list(_ path: String) async throws -> ThyraRPC.FileExplorerList {
        let params = ThyraRPC.FileListParams(workspace_id: workspace, path: path,
            scope: Self.absolute(path) ? .filesystem : nil, show_hidden: true, preview: true)
        return try await connection.call(.fileList, params, as: ThyraRPC.FileExplorerList.self, in: scope)
    }

    public func preview(_ path: String) async throws -> ThyraRPC.FilePreview {
        let params = ThyraRPC.FileReadParams(inspector: true, workspace_id: workspace, path: path,
            scope: Self.absolute(path) ? .filesystem : nil)
        return try await connection.call(.fileRead, params, as: ThyraRPC.FilePreview.self, in: scope)
    }

    public func download(_ preview: ThyraRPC.FilePreview) async throws -> Data {
        guard preview.workspace_id == workspace else { throw ThyraClient.Failure.unknownConnection }
        guard (0...64 * 1024 * 1024).contains(preview.size) else { throw URLError(.dataLengthExceedsMaximum) }
        let request = try await connection.downloadRequest(preview, in: scope)
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let (file, response) = try await session.download(for: request, delegate: DownloadPolicy())
        defer { try? FileManager.default.removeItem(at: file) }
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
              try file.resourceValues(forKeys: [.fileSizeKey]).fileSize == preview.size,
              try await connection.context() == scope else { throw URLError(.badServerResponse) }
        return try Data(contentsOf: file, options: .mappedIfSafe)
    }

    static func request(_ preview: ThyraRPC.FilePreview, upgrade: URLRequest, scope: ThyraConnection.Context) throws -> URLRequest {
        guard let origin = upgrade.value(forHTTPHeaderField: "Origin"), var parts = URLComponents(string: origin),
              !scope.id.isEmpty, ![".", ".."].contains(scope.id),
              let id = scope.id.addingPercentEncoding(withAllowedCharacters: .alphanumerics)
        else { throw ThyraClient.Failure.invalidOrigin }
        parts.percentEncodedPath = "/api/connections/" + id + "/file/download"
        var query = [URLQueryItem(name: "workspace_id", value: preview.workspace_id), .init(name: "path", value: preview.path)]
        if let generation = scope.generation { query.append(.init(name: "connection_generation", value: String(generation))) }
        if absolute(preview.path) { query.append(.init(name: "scope", value: "filesystem")) }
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
    public func files(in workspace: String) async throws -> WorkspaceFiles {
        try await WorkspaceFiles(connection: connection, scope: connection.context(), workspace: workspace)
    }
}
