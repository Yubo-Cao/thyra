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
        try await arrange(.init(workspaces: [.init(workspace_id: workspace, group: WorkspaceFolder.normalize(folder))]))
    }

    /// Rename, nest or (with its parent's path) dissolve a folder. Its workspaces stay open.
    public func moveFolder(_ folder: WorkspaceFolder, to path: String) async throws {
        try await arrange(.init(workspaces: workspaceRows.filter { folder.contains($0.group) }.map {
            .init(workspace_id: $0.id, group: WorkspaceFolder.normalize(path + $0.group.dropFirst(folder.path.count)))
        }))
    }

    /// What dropping `item` there asks of the server; nil when nothing would change.
    public func plan(dropping item: WorkspaceTreeItem, _ position: WorkspaceDropPosition,
                     _ target: WorkspaceTreeItem?) -> WorkspaceDropPlan? {
        .init(workspaces.map { ($0.id, $0.title, $0.group ?? "") }, dropping: item, position, target)
    }
}

/// A row that can be dragged: a workspace or a whole folder.
public enum WorkspaceTreeItem: Hashable, Sendable { case workspace(String), folder(String) }
public enum WorkspaceDropPosition: Sendable { case before, after, into }

/// The web's drop rules (`dropInTree`), and dropping into a workspace, which
/// puts both in a new folder.
public struct WorkspaceDropPlan: Sendable {
    /// Terminals outside any workspace: always last, never filed.
    public static let standalone = "hc-terminals"
    public let request: ThyraRPC.WorkspaceArrangeParams
    /// The folder this makes, to offer its name for editing.
    public private(set) var newFolder: WorkspaceFolder?

    /// A nil target is the end of the top level.
    init?(_ list: [(id: String, title: String, group: String)], dropping item: WorkspaceTreeItem,
          _ position: WorkspaceDropPosition, _ target: WorkspaceTreeItem?) {
        guard item != target, item != .workspace(Self.standalone) else { return nil }
        let groups = Dictionary(list.map { ($0.id, WorkspaceFolder.normalize($0.group)) }, uniquingKeysWith: { a, _ in a })
        var folder = "", beside = Set<String>(), joining: String?
        switch target {
        case nil: break
        case .folder(let path):
            folder = position == .into ? path : WorkspaceFolder(path: path).parent
            beside = Set(groups.filter { WorkspaceFolder(path: path).contains($0.value) }.keys)
        case .workspace(let id):
            guard let group = groups[id] else { return nil }
            folder = group
            beside = [id]
            if position == .into { joining = id }
        }
        if case .folder(let path) = item, WorkspaceFolder(path: path).contains(folder) { return nil }
        if let joining {
            guard joining != Self.standalone, let row = list.first(where: { $0.id == joining }) else { return nil }
            let title = WorkspaceFolder.normalize(row.title.replacing("/", with: " "))
            let base = folder + "/" + (title.isEmpty ? "Folder" : title)
            var path = WorkspaceFolder(path: base), number = 2
            while groups.values.contains(where: path.contains) {
                path = .init(path: base + " \(number)")
                number += 1
            }
            newFolder = path
            folder = path.path
        }

        var moved: [ThyraRPC.WorkspaceArrangeParamsWorkspacesItem] = list.compactMap { row in
            switch item {
            case .workspace(let id): return id == row.id ? .init(workspace_id: id, group: folder) : nil
            case .folder(let path):
                let from = WorkspaceFolder(path: path), group = groups[row.id] ?? ""
                guard from.contains(group) else { return nil }
                return .init(workspace_id: row.id, group: WorkspaceFolder.normalize(
                    folder + "/" + from.name + group.dropFirst(from.path.count)))
            }
        }
        guard !moved.isEmpty else { return nil }
        if let joining { moved.insert(.init(workspace_id: joining, group: folder), at: 0) }

        let order = list.map(\.id), moving = Set(moved.map(\.workspace_id))
        let rest = order.filter { !moving.contains($0) }
        let index: Int?
        if let joining {
            let after = order.drop { $0 != joining }.first { !moving.contains($0) }
            index = after.flatMap(rest.firstIndex) ?? rest.count
        } else if target == nil {
            index = rest.count
        } else {
            // Taking a folder's only workspace out leaves nothing to stand beside.
            let at = rest.indices.filter { beside.contains(rest[$0]) }
            index = position == .before ? at.first : at.last.map { $0 + 1 }
        }
        var next = rest
        if let index { next.insert(contentsOf: moved.map(\.workspace_id), at: index) }
        if let index, next != order {
            // The end: Swift leaves a null out, which would keep the order.
            request = .init(workspaces: moved, before_workspace_id: rest.indices.contains(index) ? rest[index] : Self.standalone)
        } else {
            guard moved.contains(where: { groups[$0.workspace_id] != $0.group }) else { return nil }
            request = .init(workspaces: moved)
        }
    }
}

extension ThyraRPC.WorkspaceArrangeParams {
    /// The list as the server leaves it.
    func applied(to tree: [ThyraWorkspaceModel.Workspace]) -> [ThyraWorkspaceModel.Workspace] {
        let groups = Dictionary(workspaces.map { ($0.workspace_id, $0.group) }, uniquingKeysWith: { a, _ in a })
        let filed = tree.map { row in
            var row = row
            if let group = groups[row.id] { row.group = group.isEmpty ? nil : group }
            return row
        }
        guard let before = before_workspace_id else { return filed }
        var rest = filed.filter { groups[$0.id] == nil }
        let end = rest.firstIndex { $0.id == WorkspaceDropPlan.standalone } ?? rest.count
        rest.insert(contentsOf: workspaces.compactMap { each in filed.first { $0.id == each.workspace_id } },
                    at: rest.firstIndex { $0.id == before } ?? end)
        return rest
    }
}
