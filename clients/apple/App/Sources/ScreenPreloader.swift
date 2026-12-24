import SessionKit
import SwiftUI
import ThyraKit

/// Reads the screens a person is likely to open next, so that a tapped
/// terminal paints at once: the other sessions of the workspace on screen, or
/// on home and in the overview the rows closest to the middle of the display.
/// It only reads. No pane is resized, focused or claimed before it opens.
@MainActor
final class ScreenPreloader {
    struct Key: Hashable {
        let server: UUID
        let pane: String
    }
    typealias Target = (pane: ThyraWorkspaceModel.Pane, server: ThyraServerProfile)

    static let ahead = 6
    static let kept = 12
    private static let parallel = 3
    /// A busy agent repaints all the time. Reading it once in a while will do.
    private static let interval: TimeInterval = 30

    weak var model: AppEnvironment?
    /// Sessions fetched for panes that have no tab yet, least recent first.
    private var waiting: [(key: Key, session: WindowSession)] = []
    private var reads: [Key: Date] = [:]
    private var rows: [UUID: (target: Target, middle: CGFloat)] = [:]
    private var pass: Task<Void, Never>?
    /// When the scheduled pass starts.
    private var next: ContinuousClock.Instant?
    private var reading = false
    private var again = false

    /// Hand over a fetched session to the tab that opens it.
    func take(_ pane: String?, server: UUID?) -> WindowSession? {
        guard let pane, let server,
              let index = waiting.firstIndex(where: { $0.key == Key(server: server, pane: pane) }) else { return nil }
        return waiting.remove(at: index).session
    }

    /// Report where a row that opens `target` is on screen, or that it left.
    func place(_ target: Target?, middle: CGFloat, row: UUID) {
        rows[row] = target.map { ($0, middle) }
        if target != nil { wake() }
    }

    /// Scrolling and switching postpone the reads: the opened terminal goes first.
    func wake() { schedule(after: .milliseconds(400)) }

    /// The sessions changed, or their server just connected. Unlike a scroll
    /// this never postpones a pass that is about to start.
    func refresh() {
        if next.map({ $0 > .now + .milliseconds(400) }) ?? true { wake() }
    }

    private func schedule(after delay: Duration) {
        // A read under way finishes. The next pass follows it.
        guard !reading else { again = true; return }
        pass?.cancel()
        next = .now + delay
        pass = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            guard let self else { return }
            reading = true
            await run()
            reading = false
            guard !Task.isCancelled else { return }
            schedule(after: again ? .milliseconds(400) : .seconds(Self.interval))
            again = false
        }
    }

    func close() {
        pass?.cancel()
        for item in waiting { Task { await item.session.close() } }
        waiting = []
    }

    /// The closest first.
    static func nearest(_ rows: [(target: Target, middle: CGFloat)], to center: CGFloat) -> [Target] {
        rows.sorted { abs($0.middle - center) < abs($1.middle - center) }.map(\.target)
    }

    /// The rest of the current workspace, outwards from the tab on screen,
    /// then the two workspaces a swipe leads to.
    static func siblings(of current: SessionDescriptor, in item: WorkspaceDestination,
                         neighbors: [Target]) -> [Target] {
        let tabs = item.workspace.tabs
        guard let index = tabs.firstIndex(where: { $0.panes.contains { $0.id == current.target } }) else { return neighbors }
        let others = tabs.indices.filter { $0 != index }.sorted { abs($0 - index) < abs($1 - index) }
        return others.flatMap { tabs[$0].panes }.map { ($0, item.server) } + neighbors
    }

    private func targets(_ model: AppEnvironment) -> [Target] {
        var list: [Target]
        if model.showTerminal, !model.overview {
            guard let current = model.current, let item = model.destination(for: current) else { return [] }
            let descriptor = model.routingDescriptor(current)
            let recent = model.recent.map(model.routingDescriptor)
            let neighbors: [Target] = [true, false].compactMap { forward in
                WorkspaceDestination.neighbor(in: model.destinations, of: descriptor, forward: forward)
                    .flatMap { next in next.destination(recent: recent).map { ($0, next.server) } }
            }
            list = Self.siblings(of: descriptor, in: item, neighbors: neighbors)
        } else {
            list = Self.nearest(Array(rows.values), to: model.layout.height / 2)
        }
        var seen = Set<Key>()
        // A row keeps the pane it was drawn with. Its activity is in the tree.
        list = list.compactMap { target in
            model.workspaces[target.server.id]?.workspaces.lazy.flatMap(\.tabs).flatMap(\.panes)
                .first { $0.paneID == target.pane.paneID }.map { ($0, target.server) }
        }
        list = list.filter { seen.insert(Key(server: $0.server.id, pane: $0.pane.paneID)).inserted }
        return Array(list.prefix(Self.ahead))
    }

    private func run() async {
        guard let model, model.sceneActive, !model.fake, !model.settings.value.lowBandwidthMode else { return }
        // The pane on screen changes under its own viewer. Read it again once it is left.
        if model.showTerminal, let current = model.current, let server = current.session.descriptor.profileID {
            let shown = current.stage.map { Array($0.members.keys) } ?? [current.paneID].compactMap { $0 }
            for pane in shown { reads[Key(server: server, pane: pane)] = nil }
        }
        let now = Date()
        let due = targets(model).filter { target in
            guard model.workspaces[target.server.id]?.state == .connected else { return false }
            guard let read = reads[Key(server: target.server.id, pane: target.pane.paneID)] else { return true }
            guard now.timeIntervalSince(read) >= Self.interval - 1 else { return false }
            return target.pane.lastActivity.map { $0 > read } ?? true
        }
        await withTaskGroup(of: Void.self) { group in
            for (index, target) in due.enumerated() {
                if index >= Self.parallel { await group.next() }
                guard !Task.isCancelled else { break }
                group.addTask { await self.read(target) }
            }
        }
        trim()
    }

    private func read(_ target: Target) async {
        guard let model else { return }
        let key = Key(server: target.server.id, pane: target.pane.paneID)
        // Only a terminal that nobody ever sized takes this grid.
        let grid = model.tabs.lazy.compactMap(\.localPaneSize).first ?? .default
        let date = Date()
        if let open = model.stage(for: target.pane, server: target.server.id)?.members[target.pane.paneID]
            ?? model.openSession(for: target.pane, on: target.server) {
            if await open.preload(size: grid) { reads[key] = date }
            return
        }
        let session: WindowSession
        if let index = waiting.firstIndex(where: { $0.key == key }) {
            session = waiting[index].session
            waiting.append(waiting.remove(at: index))
        } else {
            guard let backend = try? model.registry.makeSession(for: .pane(target.pane, server: target.server)) else { return }
            session = WindowSession(backend, paneID: target.pane.paneID)
            waiting.append((key, session))
        }
        if await session.preload(size: grid) {
            reads[key] = date
        } else if let pane = session.backend as? ThyraSession, await pane.closure != nil {
            waiting.removeAll { $0.session === session }
        }
    }

    private func trim() {
        while waiting.count > Self.kept {
            let old = waiting.removeFirst()
            reads[old.key] = nil
            Task { await old.session.close() }
        }
    }
}

private struct PreloadRow: ViewModifier {
    let target: ScreenPreloader.Target?
    let model: AppEnvironment
    @State private var row = UUID()
    @State private var middle: CGFloat?

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGFloat.self) { ($0.frame(in: .global).midY / 20).rounded() * 20 } action: {
                middle = $0
                model.preloader.place(target, middle: $0, row: row)
            }
            .onChange(of: target?.pane.paneID) {
                if let middle { model.preloader.place(target, middle: middle, row: row) }
            }
            .onDisappear { model.preloader.place(nil, middle: 0, row: row) }
            .onAppear { if let middle { model.preloader.place(target, middle: middle, row: row) } }
    }
}

extension View {
    /// Read this pane's screen early while the row is near the middle of the display.
    func preloads(_ pane: ThyraWorkspaceModel.Pane?, on server: ThyraServerProfile, model: AppEnvironment,
                  enabled: Bool = true) -> some View {
        modifier(PreloadRow(target: enabled ? pane.map { ($0, server) } : nil, model: model))
    }
}
