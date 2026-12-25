import SessionKit
import SwiftUI
import TerminalKit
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
    /// A busy agent repaints all the time. Reading it once in a while will do.
    private static let interval: TimeInterval = 30
    /// Minimum cooldown before re-preloading a pane even when new activity arrives.
    private static let minActivityInterval: TimeInterval = 10
    /// Base backoff after a failed or empty preload attempt (doubles up to 300 s).
    private static let baseFailureBackoff: TimeInterval = 15
    private static let maxFailureBackoff: TimeInterval = 300

    weak var model: AppEnvironment?
    /// Sessions fetched for panes that have no tab yet, least recent first.
    internal private(set) var waiting: [(key: Key, session: WindowSession)] = []
    internal private(set) var reads: [Key: Date] = [:]
    internal private(set) var attempts: [Key: Date] = [:]
    internal private(set) var firstEligible: [Key: Date] = [:]
    internal private(set) var failures: [Key: Int] = [:]
    private var rows: [UUID: (target: Target, middle: CGFloat)] = [:]
    private var pass: Task<Void, Never>?
    /// When the scheduled pass starts.
    private var next: ContinuousClock.Instant?
    /// Do not launch new background preloads while the user is actively scrolling or switching.
    private var busyUntil: ContinuousClock.Instant = .now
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
    func wake() {
        busyUntil = max(busyUntil, .now + .milliseconds(400))
        schedule(after: .milliseconds(400))
    }

    /// Pause background preloads during active foreground scrolling so they
    /// never compete with live scroll latency.
    func pauseForForegroundActivity() {
        busyUntil = max(busyUntil, .now + .milliseconds(1500))
        schedule(after: .milliseconds(1500))
    }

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
        // Return ALL deduplicated candidates so eligibility filtering, failure
        // backoff, and fairness aging run across the entire workspace before
        // applying the per-pass batch limit (`Self.ahead`).
        return list
    }

    internal func isKeyEligible(_ key: Key, lastActivity: Date?, now: Date) -> Bool {
        // Exponential failure backoff so failing/empty panes never monopolize ticks.
        let failCount = failures[key] ?? 0
        if failCount > 0, let lastAttempt = attempts[key] {
            let backoff = min(Self.maxFailureBackoff, Self.baseFailureBackoff * pow(2.0, Double(min(5, failCount - 1))))
            if now.timeIntervalSince(lastAttempt) < backoff { return false }
        }
        guard let read = reads[key] else { return true }
        let elapsed = now.timeIntervalSince(read)
        if elapsed < Self.minActivityInterval { return false }
        if elapsed < Self.interval - 1 {
            return lastActivity.map { $0 > read } ?? false
        }
        return lastActivity.map { $0 > read } ?? true
    }

    private func isTargetEligible(_ target: Target, in model: AppEnvironment, now: Date) -> Bool {
        guard model.active, !model.fake, !model.settings.value.lowBandwidthMode else { return false }
        guard model.workspaces[target.server.id]?.state == .connected else { return false }
        let key = Key(server: target.server.id, pane: target.pane.paneID)
        // Skip any pane currently shown on screen.
        if model.showTerminal, let current = model.current, current.session.descriptor.profileID == target.server.id {
            let shown = current.stage.map { Set($0.members.keys) } ?? Set([current.paneID].compactMap { $0 })
            if shown.contains(target.pane.paneID) { return false }
        }
        return isKeyEligible(key, lastActivity: target.pane.lastActivity, now: now)
    }

    /// Select up to `limit` due candidates with unbounded wait-age fairness
    /// (so distant panes never plateau behind nearby ones), failure-count
    /// demotion, and a dedicated slot for the globally stalest eligible key
    /// across all visited and unvisited panes.
    static func selectDue<Item>(
        candidates: [(key: Key, item: Item)],
        reads: [Key: Date],
        attempts: [Key: Date],
        firstEligible: [Key: Date],
        failures: [Key: Int],
        now: Date,
        limit: Int = ahead
    ) -> [Item] {
        guard limit > 0, !candidates.isEmpty else { return [] }
        let scored = candidates.enumerated().sorted { lhs, rhs in
            let lhsKey = lhs.element.key
            let rhsKey = rhs.element.key
            let lhsFailPenalty = min(300.0, Double(failures[lhsKey] ?? 0) * 60.0)
            let rhsFailPenalty = min(300.0, Double(failures[rhsKey] ?? 0) * 60.0)
            let lhsAge: TimeInterval = reads[lhsKey].map { max(0.0, now.timeIntervalSince($0)) }
                ?? (120.0 + max(0.0, now.timeIntervalSince(firstEligible[lhsKey] ?? now)))
            let rhsAge: TimeInterval = reads[rhsKey].map { max(0.0, now.timeIntervalSince($0)) }
                ?? (120.0 + max(0.0, now.timeIntervalSince(firstEligible[rhsKey] ?? now)))
            let lhsProximity = Double(max(0, limit - lhs.offset)) * 25.0
            let rhsProximity = Double(max(0, limit - rhs.offset)) * 25.0
            let lhsScore = lhsProximity + lhsAge - lhsFailPenalty
            let rhsScore = rhsProximity + rhsAge - rhsFailPenalty
            if lhsScore != rhsScore { return lhsScore > rhsScore }
            return lhs.offset < rhs.offset
        }
        var due = Array(scored.prefix(limit))
        // Reserve one slot for the globally stalest eligible candidate
        // (lowest effective last-attempt timestamp, penalized by failure count)
        // across both visited and unvisited panes so no eligible pane can
        // starve indefinitely behind busier neighbors.
        if scored.count > limit {
            let effectiveAttempt: ((offset: Int, element: (key: Key, item: Item))) -> Date = { entry in
                let key = entry.element.key
                let base = attempts[key] ?? reads[key] ?? Date.distantPast
                let penalty = min(300.0, Double(failures[key] ?? 0) * 60.0)
                return base.addingTimeInterval(penalty)
            }
            if let stalest = scored.min(by: { lhs, rhs in
                let l = effectiveAttempt(lhs)
                let r = effectiveAttempt(rhs)
                if l != r { return l < r }
                return lhs.offset < rhs.offset
            }),
               !due.contains(where: { $0.element.key == stalest.element.key }) {
                due[due.count - 1] = stalest
            }
        }
        return due.map(\.element.item)
    }

    private func run() async {
        guard let model, model.active, !model.fake, !model.settings.value.lowBandwidthMode else { return }
        // The pane on screen changes under its own viewer. Read it again once it is left.
        if model.showTerminal, let current = model.current, let server = current.session.descriptor.profileID {
            let shown = current.stage.map { Array($0.members.keys) } ?? [current.paneID].compactMap { $0 }
            for pane in shown {
                let k = Key(server: server, pane: pane)
                reads[k] = nil
                failures[k] = nil
            }
        }
        let now = Date()
        let rawCandidates = targets(model)
        let candidateKeys = Set(rawCandidates.map { Key(server: $0.server.id, pane: $0.pane.paneID) })
        var liveKeys = candidateKeys
        var connectedServers = Set<UUID>()
        for (serverID, tree) in model.workspaces {
            if tree.state == .connected { connectedServers.insert(serverID) }
            for workspace in tree.workspaces {
                for tab in workspace.tabs {
                    for pane in tab.panes {
                        liveKeys.insert(Key(server: serverID, pane: pane.paneID))
                    }
                }
            }
        }
        for item in rows.values {
            liveKeys.insert(Key(server: item.target.server.id, pane: item.target.pane.paneID))
        }
        // Close and drop cached waiting sessions for panes that no longer exist
        // on a connected server (or removed server); only preserve entries whose
        // server is transiently disconnected without an authoritative tree yet.
        let knownServers = Set(model.workspaces.keys)
        var keptWaiting: [(key: Key, session: WindowSession)] = []
        keptWaiting.reserveCapacity(waiting.count)
        for item in waiting {
            let serverDisconnected = knownServers.contains(item.key.server) && !connectedServers.contains(item.key.server)
            if liveKeys.contains(item.key) || serverDisconnected {
                keptWaiting.append(item)
                if serverDisconnected { liveKeys.insert(item.key) }
            } else {
                Task { await item.session.close() }
            }
        }
        waiting = keptWaiting
        pruneMetadata(liveKeys: liveKeys)
        // Prune first-eligibility timestamps for panes no longer in the candidate set.
        for key in Array(firstEligible.keys) where !candidateKeys.contains(key) {
            firstEligible[key] = nil
        }
        // Filter eligibility across ALL candidates BEFORE prioritization and batch capping.
        let eligible = rawCandidates.filter { isTargetEligible($0, in: model, now: now) }
        for target in eligible {
            let key = Key(server: target.server.id, pane: target.pane.paneID)
            if firstEligible[key] == nil { firstEligible[key] = now }
        }
        let due = Self.selectDue(
            candidates: eligible.map { (key: Key(server: $0.server.id, pane: $0.pane.paneID), item: $0) },
            reads: reads,
            attempts: attempts,
            firstEligible: firstEligible,
            failures: failures,
            now: now,
            limit: Self.ahead
        )
        // Use shared termglide concurrency cap so background preloads never
        // saturate slow/high-RTT links or hurt foreground scroll smoothness.
        let rttMs = model.current?.linkQuality.rttMs ?? 60
        let maxConcurrent = TerminalCore.maxRefreshConcurrency(
            lowBandwidth: model.settings.value.lowBandwidthMode,
            rttMs: rttMs
        )
        await withTaskGroup(of: Void.self) { group in
            var index = 0
            var active = 0
            while index < due.count {
                if Task.isCancelled || ContinuousClock.now < busyUntil
                    || !model.active || model.settings.value.lowBandwidthMode {
                    again = true
                    break
                }
                if active >= maxConcurrent {
                    await group.next()
                    active = max(0, active - 1)
                    if Task.isCancelled || ContinuousClock.now < busyUntil
                        || !model.active || model.settings.value.lowBandwidthMode {
                        again = true
                        break
                    }
                }
                let target = due[index]
                index += 1
                // Recheck eligibility immediately before dispatching this target.
                guard isTargetEligible(target, in: model, now: Date()) else { continue }
                active += 1
                group.addTask { await self.read(target) }
            }
            await group.waitForAll()
        }
        trim()
    }

    private func read(_ target: Target) async {
        guard let model else { return }
        let date = Date()
        guard ContinuousClock.now >= busyUntil, isTargetEligible(target, in: model, now: date) else { return }
        let key = Key(server: target.server.id, pane: target.pane.paneID)
        attempts[key] = date
        // Only a terminal that nobody ever sized takes this grid.
        let grid = model.tabs.lazy.compactMap(\.localPaneSize).first ?? .default
        let rttMs = model.current?.linkQuality.rttMs
        let historyLines = min(
            250,
            TerminalCore.historyBudget(
                viewportRows: grid.rows,
                lowBandwidth: model.settings.value.lowBandwidthMode,
                rttMs: rttMs
            )
        )
        if let open = model.stage(for: target.pane, server: target.server.id)?.members[target.pane.paneID]
            ?? model.openSession(for: target.pane, on: target.server) {
            if await open.preload(size: grid, historyLines: historyLines) {
                reads[key] = date
                failures[key] = nil
            } else {
                failures[key] = (failures[key] ?? 0) + 1
            }
            return
        }
        let session: WindowSession
        if let index = waiting.firstIndex(where: { $0.key == key }) {
            session = waiting[index].session
            waiting.append(waiting.remove(at: index))
        } else {
            guard let backend = try? model.registry.makeSession(for: .pane(target.pane, server: target.server)) else {
                failures[key] = (failures[key] ?? 0) + 1
                return
            }
            session = WindowSession(backend, paneID: target.pane.paneID)
            waiting.append((key, session))
        }
        if await session.preload(size: grid, historyLines: historyLines) {
            reads[key] = date
            failures[key] = nil
        } else {
            failures[key] = (failures[key] ?? 0) + 1
            if let pane = session.backend as? ThyraSession, await pane.closure != nil {
                waiting.removeAll { $0.session === session }
            }
        }
    }

    /// Drop scheduling metadata only when panes actually leave the live
    /// workspace inventory (never merely because their cached session was
    /// evicted from `waiting`).
    internal func pruneMetadata(liveKeys: Set<Key>) {
        for key in Array(reads.keys) where !liveKeys.contains(key) { reads[key] = nil }
        for key in Array(attempts.keys) where !liveKeys.contains(key) { attempts[key] = nil }
        for key in Array(firstEligible.keys) where !liveKeys.contains(key) { firstEligible[key] = nil }
        for key in Array(failures.keys) where !liveKeys.contains(key) { failures[key] = nil }
    }

    internal func recordOutcomeForTest(
        key: Key,
        session: WindowSession,
        succeeded: Bool,
        at date: Date
    ) {
        attempts[key] = date
        if let index = waiting.firstIndex(where: { $0.key == key }) {
            waiting.append(waiting.remove(at: index))
        } else {
            waiting.append((key, session))
        }
        if succeeded {
            reads[key] = date
            failures[key] = nil
        } else {
            failures[key] = (failures[key] ?? 0) + 1
        }
        trim()
    }

    internal func trim() {
        while waiting.count > Self.kept {
            let old = waiting.removeFirst()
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
