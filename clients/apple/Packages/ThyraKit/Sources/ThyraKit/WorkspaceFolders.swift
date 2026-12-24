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

/// Which workspace each nested one is in: the rule of `workspaceParents` on the
/// server. A parent that is not listed does not count, nor does a loop.
struct WorkspaceNesting {
    private(set) var parents: [String: String] = [:]
    private(set) var children: [String: [String]] = [:]

    init(_ list: [(id: String, parent: String?)]) {
        let listed = Set(list.map(\.id))
        var named: [String: String] = [:]
        for row in list {
            if let parent = row.parent, listed.contains(parent), parent != WorkspaceDropPlan.standalone,
               row.id != WorkspaceDropPlan.standalone { named[row.id] = parent }
        }
        func loops(_ id: String) -> Bool {
            var seen = Set<String>(), at = named[id]
            while let each = at, seen.insert(each).inserted {
                if each == id { return true }
                at = named[each]
            }
            return false
        }
        for row in list {
            guard let parent = named[row.id], !loops(row.id) else { continue }
            parents[row.id] = parent
            children[parent, default: []].append(row.id)
        }
    }

    func outermost(_ id: String) -> String {
        var id = id
        while let up = parents[id] { id = up }
        return id
    }
    /// Everything nested in it, at any depth.
    func inside(_ id: String) -> [String] { (children[id] ?? []).flatMap { [$0] + inside($0) } }
}

private final class OutlineNode<Item> {
    enum Child { case folder(String, OutlineNode), item(Int) }
    var count = 0
    var children: [Child] = []
    var folders: [String: OutlineNode] = [:]
}

/// A line of the workspace list: a folder, or an item under `depth` folders and
/// workspaces, with `nested` others anywhere inside it.
public enum WorkspaceFolderRow<Item> {
    case folder(WorkspaceFolder, count: Int)
    case item(Item, depth: Int, nested: Int)

    /// What `collapsed` calls a workspace whose nested ones are hidden. No
    /// folder's path starts with a slash.
    public static func key(nestedIn id: String) -> String { "/" + id }

    /// The list in the web sidebar's order: a folder stands where its first
    /// workspace does, a workspace is followed by those nested in it, and a
    /// collapsed row hides what it holds.
    public static func outline(_ items: [Item], collapsed: Set<String> = [], group: (Item) -> String,
                               id: (Item) -> String, parent: (Item) -> String?) -> [Self] {
        typealias Node = OutlineNode<Item>
        let root = Node()
        let ids = items.map(id)
        let nesting = WorkspaceNesting(items.map { (id($0), parent($0)) })
        let places = Dictionary(ids.enumerated().map { ($1, $0) }, uniquingKeysWith: { a, _ in a })
        for (index, item) in items.enumerated() where nesting.parents[ids[index]] == nil {
            let size = 1 + nesting.inside(ids[index]).count
            var node = root, path = ""
            for name in WorkspaceFolder.normalize(group(item)).split(separator: "/") {
                path += path.isEmpty ? String(name) : "/" + name
                if let next = node.folders[path] { node = next } else {
                    let next = Node()
                    node.folders[path] = next
                    node.children.append(.folder(path, next))
                    node = next
                }
                node.count += size
            }
            node.children.append(.item(index))
        }
        func rows(_ index: Int, depth: Int) -> [Self] {
            let id = ids[index], row = Self.item(items[index], depth: depth, nested: nesting.inside(id).count)
            if collapsed.contains(key(nestedIn: id)) { return [row] }
            return [row] + (nesting.children[id] ?? []).compactMap { places[$0] }.flatMap { rows($0, depth: depth + 1) }
        }
        func flatten(_ node: Node, depth: Int) -> [Self] {
            node.children.flatMap { child -> [Self] in
                switch child {
                case .item(let index): return rows(index, depth: depth)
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

    /// File a workspace in a folder, out of any workspace it is nested in; "" is the top level.
    public func file(_ workspace: String, in folder: String) async throws {
        try await arrange(.init(workspaces: [.init(workspace_id: workspace, group: WorkspaceFolder.normalize(folder),
                                                   parent: nests ? "" : nil)]))
    }

    /// Everything nested in it, at any depth.
    public func nested(in workspace: String) -> [String] {
        WorkspaceNesting(workspaceRows.map { ($0.id, $0.parent) }).inside(workspace)
    }

    /// The workspace it is nested in.
    public func parent(of workspace: String) -> Workspace? { parents(of: workspace).last }

    /// The workspaces around it, outermost first.
    public func parents(of workspace: String) -> [Workspace] {
        let nesting = WorkspaceNesting(workspaceRows.map { ($0.id, $0.parent) })
        var found: [Workspace] = [], id = workspace
        while let up = nesting.parents[id] {
            if let row = workspaceRows.first(where: { $0.id == up }) { found.insert(row.value, at: 0) }
            id = up
        }
        return found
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
        .init(workspaces, dropping: item, position, target, nests: nests)
    }
}

/// A row that can be dragged: a workspace or a whole folder.
public enum WorkspaceTreeItem: Hashable, Sendable { case workspace(String), folder(String) }
public enum WorkspaceDropPosition: Sendable { case before, after, into }

/// The web's drop rules (`dropInTree`). Dropping into a workspace nests there;
/// servers that cannot nest get a new folder for both.
public struct WorkspaceDropPlan: Sendable {
    /// Terminals outside any workspace: always last, never filed.
    public static let standalone = "hc-terminals"
    public let request: ThyraRPC.WorkspaceArrangeParams
    /// The folder this makes, to offer its name for editing.
    public private(set) var newFolder: WorkspaceFolder?

    /// A nil target is the end of the top level.
    init?(_ list: [ThyraWorkspaceModel.Workspace], dropping item: WorkspaceTreeItem,
          _ position: WorkspaceDropPosition, _ target: WorkspaceTreeItem?, nests: Bool) {
        guard item != target, item != .workspace(Self.standalone) else { return nil }
        let groups = Dictionary(list.map { ($0.id, WorkspaceFolder.normalize($0.group ?? "")) }, uniquingKeysWith: { a, _ in a })
        let nesting = WorkspaceNesting(nests ? list.map { ($0.id, $0.parent) } : [])
        var parent: String?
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
            if !nests {
                if position == .into { joining = id }
                break
            }
            switch item {
            case .folder:
                // A folder stands beside workspaces, never inside one.
                if position == .into || nesting.parents[id] != nil { return nil }
            case .workspace(let moving):
                if nesting.inside(moving).contains(id) { return nil }
                guard position == .into else { parent = nesting.parents[id]; break }
                if id == Self.standalone || nesting.parents[moving] == id { return nil }
                parent = id
                beside.formUnion(nesting.inside(id))
            }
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
            case .workspace(let id): 
                return id == row.id ? .init(workspace_id: id, group: folder, parent: nests ? parent ?? "" : nil) : nil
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
            let changes = moved.contains { row in
                if groups[row.workspace_id] != row.group { return true }
                guard let parent = row.parent else { return false }
                return parent != nesting.parents[row.workspace_id] ?? ""
            }
            guard changes else { return nil }
            request = .init(workspaces: moved)
        }
    }
}

extension ThyraRPC.WorkspaceArrangeParams {
    /// The list as the server leaves it.
    func applied(to tree: [ThyraWorkspaceModel.Workspace]) -> [ThyraWorkspaceModel.Workspace] {
        let groups = Dictionary(workspaces.map { ($0.workspace_id, $0.group) }, uniquingKeysWith: { a, _ in a })
        let named = Dictionary(workspaces.map { ($0.workspace_id, $0.parent) }, uniquingKeysWith: { a, _ in a })
        var filed = tree.map { row in
            var row = row
            if let group = groups[row.id] { row.group = group.isEmpty ? nil : group }
            if let parent = named[row.id] ?? nil { row.parent = parent.isEmpty ? nil : parent }
            return row
        }
        // What is nested is filed where the outermost workspace is.
        let nesting = WorkspaceNesting(filed.map { ($0.id, $0.parent) })
        let folders = Dictionary(filed.map { ($0.id, $0.group) }, uniquingKeysWith: { a, _ in a })
        for index in filed.indices where nesting.parents[filed[index].id] != nil {
            filed[index].group = folders[nesting.outermost(filed[index].id)] ?? nil
        }
        guard let before = before_workspace_id else { return filed }
        var rest = filed.filter { groups[$0.id] == nil }
        let end = rest.firstIndex { $0.id == WorkspaceDropPlan.standalone } ?? rest.count
        rest.insert(contentsOf: workspaces.compactMap { each in filed.first { $0.id == each.workspace_id } },
                    at: rest.firstIndex { $0.id == before } ?? end)
        return rest
    }
}
