import Observation
import SessionKit
import SwiftUI
import TerminalKit
import ThyraKit

/// One tab strip/archive identity, one local input target, one ordered session
/// per pane. Only committed selections reach this object. Previews read layouts.
@MainActor @Observable
final class TabStage {
    struct Key: Hashable {
        let server: UUID
        let tab: String
    }

    let key: Key
    let id: UUID
    weak var model: AppEnvironment?
    private(set) var members: [String: OpenTerminal] = [:]
    private(set) var active: String
    private(set) var layout: ThyraRPC.PaneLayout?
    private(set) var projection: StageLayout.Presentation?
    private(set) var container = CGSize.zero
    private(set) var cell = CGSize.zero
    private var presenter: UUID?
    private var opening = false
    private var removed = Set<String>()
    @ObservationIgnored private var lane: Task<Void, Never>?
    @ObservationIgnored private var pendingResize: Task<Void, Never>?
    @ObservationIgnored private var intervals: [UUID: Int] = [:]
    @ObservationIgnored private var previousLead: OpenTerminal?
    @ObservationIgnored private var sizingLead: String?
    @ObservationIgnored private var peerDisplays = Set<String>()
    @ObservationIgnored private var committedGrid: TerminalSize?
    @ObservationIgnored private var layoutRead: Task<Void, Never>?

    var tree: ThyraWorkspaceModel? { model?.workspaces[key.server] }
    var current: OpenTerminal? { members[active] }
    var mode: StageLayout.Mode { projection?.mode ?? .single(active) }
    var recording: OpenTerminal? { members.values.first { $0.recorder.phase != .idle } }
    var visible: [String: CGRect] { projection?.rects ?? [:] }
    var hasRepaint: Bool { !visible.isEmpty && visible.keys.allSatisfy { members[$0]?.binding?.hasRepaint == true } }
    var follows: Bool {
        guard let current else { return true }
        return !current.controlsPane || current.frameFollows == true
    }

    init(model: AppEnvironment, key: Key, tab: OpenTerminal, paneID: String) {
        self.model = model
        self.key = key
        id = tab.id
        active = paneID
        install(tab, as: paneID)
    }

    private func install(_ tab: OpenTerminal, as paneID: String) {
        members[paneID] = tab
        tab.stage = self
        if let pane = tab.session.backend as? ThyraSession {
            Task { [weak self, weak tab] in
                await pane.setFollowHandler { [weak self, weak tab] follows in
                    tab?.frameFollows = follows
                    self?.ownershipChanged(tab)
                }
                await pane.setPeerDisplayHandler { [weak self, weak tab] peers in
                    guard let self, self.current === tab else { return }
                    self.peerDisplays = peers
                    self.ownershipChanged(tab)
                }
            }
        }
        #if DEBUG
        if let fake = tab.session.backend as? FakeSession {
            tab.binding = PaneBinding(session: tab.session, onEvent: { [weak tab] in tab?.receive($0) },
                requestRepaint: { [weak fake] in fake?.repaint() })
        }
        #endif
    }

    // Remember the last real controller through the closing pane's final
    // mirrored frame and the removal of its ownership record. A peer taking
    // any sibling revokes the handoff, even if it later leaves the tab.
    func ownershipChanged(_ tab: OpenTerminal?) {
        guard let tab, tab === current, tab.presented else { return }
        if !follows { sizingLead = active }
        else if !peerDisplays.isDisjoint(with: members.keys) { sizingLead = nil }
    }

    func identityChanged() {
        guard let model, let server = model.settings.value.servers.first(where: { $0.id == key.server }) else { return }
        model.reconcileStages(server: server)
    }

    func reconcile(_ row: ThyraWorkspaceModel.Tab, server: ThyraServerProfile) {
        guard let model, let lead = current else { return }
        let ids = Set(row.panes.map(\.paneID))
        for (old, member) in members where old != member.paneID {
            guard let new = member.paneID else { continue }
            members[old] = nil
            members[new] = member
            if active == old { active = new }
        }
        var moved = false
        for (id, tab) in members where !ids.contains(id) && id != active {
            // Missing from this tab is not proof of exit. A move is confirmed
            // by the destination row, a closure only by ThyraSession.
            if tree?.workspaces.flatMap(\.tabs).contains(where: { $0.panes.contains { $0.paneID == id } }) == true {
                retire(tab, id: id)
                moved = true
            }
        }
        for pane in row.panes where members[pane.paneID] == nil && !removed.contains(pane.paneID) {
            do {
                let ready = model.preloader.take(pane.paneID, server: server.id)
                let backend = try ready?.backend ?? model.registry.makeSession(for: .pane(pane, server: server))
                let tab = OpenTerminal(backend, id: id, settings: model.settings, restored: true,
                                       paneID: pane.paneID, preloaded: ready)
                tab.owner = model
                model.rememberWorkspace(tab)
                install(tab, as: pane.paneID)
            } catch { model.error = error.localizedDescription }
        }
        if moved, members.count == 1 {
            finish(with: lead, controlled: !follows || sizingLead != nil)
            return
        }
        if let cached = tree?.layout(forTab: key.tab), cached.zoomed || Set(cached.panes.map(\.pane_id)) == ids {
            update(cached)
        } else if !model.fake, layoutRead == nil {
            let target = active
            layoutRead = Task { [weak self, weak tree] in
                defer { self?.layoutRead = nil }
                guard let tree else { return }
                do {
                    let result = try await tree.fetchLayout(target)
                    self?.update(result)
                } catch {
                    if self?.layout == nil { self?.model?.error = error.localizedDescription }
                }
            }
        }
    }

    func update(_ next: ThyraRPC.PaneLayout) {
        guard next.tab_id == key.tab else { return }
        // A topology push can precede terminal_closed. Keep the departing
        // renderer until the closure hook has captured its geometry.
        guard next.zoomed ? members[next.focused_pane_id] != nil
                          : Set(next.panes.map(\.pane_id)) == Set(members.keys) else { return }
        layout = next
        if next.zoomed, next.focused_pane_id != active, let tab = members[next.focused_pane_id] {
            selectLocal(tab, id: next.focused_pane_id)
        }
        project()
    }

    func measure(_ size: CGSize, cell: CGSize) {
        guard size.width > 0, size.height > 0, size != container || cell != self.cell else { return }
        container = size
        self.cell = cell
        project(measured: true)
    }

    private func project(measured: Bool = false) {
        guard let layout, let model, container.width > 0 else { return }
        let next = StageLayout(layout).presentation(active: active, container: container, cell: cell,
            device: model.layout.phone ? .phone : .pad, width: model.layout.regular ? .regular : .compact)
        guard next != projection else { return }
        if next.mode != projection?.mode { log("stage.mode", projection: next) }
        let changed = projection?.rects != next.rects
        projection = next
        if measured || changed { synchronize(measured: measured) }
    }

    var scale: CGFloat? {
        guard follows else { return nil }
        var scale: CGFloat = 1
        for (id, rect) in visible {
            guard let size = members[id]?.remotePaneSize else { continue }
            scale = min(scale, container.width * rect.width / max(1, cell.width * CGFloat(size.columns)),
                        max(1, container.height * rect.height - 30) / max(1, cell.height * CGFloat(size.rows)))
        }
        return scale
    }

    func present(_ visible: Bool, from host: UUID) {
        guard visible ? presenter != host : presenter == host else { return }
        presenter = visible ? host : nil
        if visible {
            opening = true
            synchronize()
        } else {
            pendingResize?.cancel()
            recording?.recorder.cancel()
            for member in members.values { member.present(false, from: host) }
            intervals.removeAll()
            previousLead = nil
            sizingLead = nil
            peerDisplays.removeAll()
        }
    }

    /// Role changes and attach acknowledgements share one ordered lane.
    /// Recheck the committed host after each suspension before starting a sibling.
    @discardableResult
    private func enqueue(_ work: @escaping @MainActor (TabStage) async -> Void) -> Task<Void, Never> {
        let task = Task { [weak self, previous = lane] in
            await previous?.value
            guard let self, !Task.isCancelled else { return }
            await work(self)
        }
        lane = task
        return task
    }

    private func synchronize(measured: Bool = false, take: Bool = false, from: String? = nil) {
        guard let host = presenter, let projection, let lead = current,
              let request = projection.requests[active] else { return }
        let grid = projection.surface ?? request
        let resize = measured && committedGrid != nil && grid != committedGrid && !opening
        if opening { log("stage.open", projection: projection); opening = false }
        if grid != committedGrid { log("stage.surface", projection: projection); committedGrid = grid }
        let target = active
        enqueue { stage in
            guard stage.presenter == host, stage.current === lead else { return }
            let old = stage.previousLead
            let wasControlling = old != nil && old?.controlsPane == true && old?.frameFollows != true
            if old !== lead { await old?.pane?.setRole(.follower) }
            stage.previousLead = lead
            let pane = lead.pane
            await pane?.setSurface(projection.surface, members: Set(stage.members.keys))
            // Keep Herdr's current tile grid when switching within a stage we
            // already own; when taking over from a remote peer or opening fresh,
            // adopt this device's projected tile size so control resizes cleanly.
            if old !== lead, let pane {
                let adopted = wasControlling ? (await pane.frameSize ?? request) : request
                await pane.adoptRequest(size: adopted)
            }
            await pane?.setRole(.lead)
            guard stage.presenter == host, stage.current === lead else { return }
            await stage.start(lead, host: host, size: request)
            guard stage.presenter == host, stage.current === lead else { return }
            let before = await pane?.displayActivity()
            if take {
                await pane?.focus()
            }
            if let from {
                let after = await pane?.displayActivity()
                stage.log("stage.activate", projection: projection, from: from,
                          took: before?.takes != after?.takes, focused: before?.focuses != after?.focuses,
                          resized: before?.resizes != after?.resizes)
            }
            for (id, member) in stage.members where member !== lead {
                guard stage.presenter == host, stage.current === lead else { return }
                await member.pane?.setRole(.follower)
                if let size = projection.requests[id] {
                    await stage.start(member, host: host, size: size)
                } else {
                    member.present(false, from: host)
                    stage.intervals[member.session.id] = nil
                }
            }
            await stage.throttle()
        }
        if resize {
            pendingResize?.cancel()
            pendingResize = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
                guard let self, presenter == host, active == target, recording == nil,
                      let size = self.projection?.requests[target] else { return }
                await lead.session.resize(size)
            }
        }
    }

    private func start(_ member: OpenTerminal, host: UUID, size: TerminalSize) async {
        guard !member.ended, !member.presented, presenter == host else { return }
        member.present(true, from: host)
        await member.presentationTask?.value
        guard member.presented, presenter == host else { return }
        do { try await member.session.start(size: size) }
        catch { member.receive(.exited(code: nil, reason: error.localizedDescription)) }
    }

    func throttle() async {
        for member in members.values where member.presented {
            let interval = member === current || member.recorder.phase != .idle ? 0 : 100
            let id = member.session.id
            guard intervals[id] != interval, let pane = member.pane else { continue }
            do {
                try await pane.setMinimumFrameInterval(milliseconds: interval)
                intervals[id] = interval
            } catch { intervals[id] = nil }
        }
    }

    func takeControl(explicit: Bool) async {
        guard let host = presenter, let projection, let lead = current,
              let request = projection.requests[active] else { return }
        let task = enqueue { stage in
            guard stage.presenter == host, stage.current === lead, let pane = lead.pane else { return }
            await pane.setSurface(projection.surface, members: Set(stage.members.keys))
            await pane.adoptRequest(size: request)
            await pane.setRole(.lead)
            await pane.focus(explicit: explicit)
        }
        await task.value
    }

    /// Activating a split only moves local focus. This device keeps sizing
    /// the tab if it already did; otherwise typing or Fit to Screen takes it.
    func activate(_ id: String) {
        guard let tab = members[id], !tab.ended, id != active else { return }
        guard layout?.zoomed != true else { return }
        let from = active
        let controlled = !follows
        selectLocal(tab, id: id)
        project()
        synchronize(take: controlled, from: from)
    }

    private func selectLocal(_ tab: OpenTerminal, id: String) {
        guard let model, let index = model.tabs.firstIndex(where: { $0.id == self.id }) else { return }
        sizingLead = nil
        active = id
        tab.lastSelected = .now
        model.tabs[index] = tab
    }

    private func retire(_ member: OpenTerminal, id: String) {
        member.draftSync?.flush()
        member.recorder.cancel()
        members[id] = nil
        if let presenter { member.present(false, from: presenter) }
        member.stage = nil
        intervals[member.session.id] = nil
        Task { await member.session.close() }
    }

    /// Sole handoff for confirmed split member loss. A transport interruption
    /// or a pane disappearing from a zoomed surface never reaches this hook.
    @discardableResult
    func memberClosed(paneID: String) -> Bool {
        guard let dead = members[paneID], members.count > 1 else { return false }
        let retake = (!follows || sizingLead != nil) && (presenter != nil || dead.presented || current?.presented == true)
        removed.insert(paneID)
        if let controller = model?.paneController, model?.current?.stage === self {
            controller.closeQuietly(dead.session)
        }
        dead.markGone()
        let pending = dead.outbox.entries.filter { $0.state != .delivered }
        for item in pending { model?.stash(item.text, for: dead.id) }
        for item in pending.reversed() { dead.outbox.cancel(item.id) }
        model?.stash(dead.expandedDraft, for: dead.id)
        dead.recorder.paneClosed { [weak model, id = dead.id] text in
            model?.stash(text, for: id, transcript: true)
        }
        if active == paneID {
            let focus = tree?.layout(forTab: key.tab)?.focused_pane_id ?? layout?.focused_pane_id
            let next = focus.flatMap { $0 != paneID && members[$0] != nil ? $0 : nil } ?? members.keys.sorted().first { $0 != paneID }
            if let next, let survivor = members[next] { selectLocal(survivor, id: next) }
        }
        retire(dead, id: paneID)
        if members.count == 1, let survivor = current {
            finish(with: survivor, controlled: retake)
        } else if let fresh = tree?.layout(forTab: key.tab), !fresh.panes.contains(where: { $0.pane_id == paneID }) {
            update(fresh)
            synchronize(take: retake)
        } else {
            Task { [weak self] in
                guard let self, let next = try? await tree?.fetchLayout(active) else { return }
                update(next)
                synchronize(take: retake)
            }
        }
        return true
    }

    func finish(with survivor: OpenTerminal, controlled: Bool) {
        pendingResize?.cancel()
        model?.stages[key] = nil
        survivor.stage = nil
        for (id, member) in members where member !== survivor { retire(member, id: id) }
        let visible = presenter != nil
        presenter = nil
        Task {
            guard let pane = survivor.pane else { return }
            await pane.setFollowHandler(nil)
            await pane.setPeerDisplayHandler(nil)
            await pane.setSurface(nil)
            // The survivor may already have expanded. Take at its live grid
            // and leave the single-pane renderer to commit the local size.
            if let frame = await pane.frameSize { await pane.adoptRequest(size: frame) }
            await pane.setRole(.lead)
            if controlled && visible { await pane.focus() }
            try? await pane.setMinimumFrameInterval(milliseconds: 0)
        }
    }

    private func log(_ event: StaticString, projection: StageLayout.Presentation, from: String? = nil,
                     took: Bool? = nil, focused: Bool? = nil, resized: Bool? = nil) {
        let mode: StaticString = switch projection.mode {
        case .single: "single"
        case .split: "split"
        case .stacked: "stacked"
        }
        Logger.events.continuation.yield(.init(name: event, session: current?.session.id, kind: .thyra,
            code: members.count, reason: mode, grid: projection.surface ?? projection.requests[active],
            stage: .init(tab: id, from: from.flatMap { members[$0]?.session.id }, to: from == nil ? nil : current?.session.id,
                         took: took, focused: focused, resized: resized)))
    }
}
