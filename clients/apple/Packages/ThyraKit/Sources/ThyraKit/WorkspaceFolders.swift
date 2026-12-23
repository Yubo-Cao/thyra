import Foundation

/// A folder of workspaces: a `/`-separated path that exists while a
/// workspace is filed under it (see `workspace.arrange` in the protocol).
public struct WorkspaceFolder: Hashable, Identifiable, Sendable {
    public let path: String
    public var id: String { path }
    public var name: String { path.split(separator: "/").last.map(String.init) ?? path }
    public var parent: String { Self.normalize(path.split(separator: "/").dropLast().joined(separator: "/")) }
    /// Zero at the top level.
    public var depth: Int { path.split(separator: "/").count - 1 }

    public init(path: String) { self.path = Self.normalize(path) }

    /// The canonical form of a typed path; "" is the top level.
    public static func normalize(_ path: String) -> String {
        path.split(separator: "/")
            .map { $0.split(whereSeparator: \.isWhitespace).joined(separator: " ") }
            .filter { !$0.isEmpty }
            .joined(separator: "/")
    }

    public func contains(_ other: String) -> Bool { other == path || other.hasPrefix(path + "/") }
}

private final class OutlineNode<Item> {
    enum Child { case folder(String, OutlineNode), item(Item) }
    var count = 0
    var children: [Child] = []
    var folders: [String: OutlineNode] = [:]
}

/// A line of the workspace list: a folder, or an item under `depth` folders.
public enum WorkspaceFolderRow<Item> {
    case folder(WorkspaceFolder, count: Int)
    case item(Item, depth: Int)

    /// The list in the web sidebar's order: a folder stands where its first
    /// workspace does, and a collapsed one hides what it holds.
    public static func outline(_ items: [Item], collapsed: Set<String> = [], group: (Item) -> String) -> [Self] {
        typealias Node = OutlineNode<Item>
        let root = Node()
        for item in items {
            var node = root, path = ""
            for name in WorkspaceFolder.normalize(group(item)).split(separator: "/") {
                path += path.isEmpty ? String(name) : "/" + name
                if let next = node.folders[path] { node = next } else {
                    let next = Node()
                    node.folders[path] = next
                    node.children.append(.folder(path, next))
                    node = next
                }
                node.count += 1
            }
            node.children.append(.item(item))
        }
        func flatten(_ node: Node, depth: Int) -> [Self] {
            node.children.flatMap { child -> [Self] in
                switch child {
                case .item(let item): return [.item(item, depth: depth)]
                case .folder(let path, let next):
                    let row = Self.folder(.init(path: path), count: next.count)
                    return collapsed.contains(path) ? [row] : [row] + flatten(next, depth: depth + 1)
                }
            }
        }
        return flatten(root, depth: 0)
    }
}

extension ThyraWorkspaceModel {
    /// Every folder, parents first.
    public var folders: [WorkspaceFolder] {
        var paths = Set<String>()
        for row in workspaceRows {
            var folder = WorkspaceFolder(path: row.group)
            while !folder.path.isEmpty {
                paths.insert(folder.path)
                folder = .init(path: folder.parent)
            }
        }
        return paths.sorted { $0.localizedStandardCompare($1) == .orderedAscending }.map(WorkspaceFolder.init)
    }

    /// File a workspace in a folder; "" is the top level.
    public func file(_ workspace: String, in folder: String) async throws {
        try await arrange([.init(workspace_id: workspace, group: WorkspaceFolder.normalize(folder))])
    }

    /// Rename, nest or (with its parent's path) dissolve a folder. Its workspaces stay open.
    public func moveFolder(_ folder: WorkspaceFolder, to path: String) async throws {
        try await arrange(workspaceRows.filter { folder.contains($0.group) }.map {
            .init(workspace_id: $0.id, group: WorkspaceFolder.normalize(path + $0.group.dropFirst(folder.path.count)))
        })
    }
}
