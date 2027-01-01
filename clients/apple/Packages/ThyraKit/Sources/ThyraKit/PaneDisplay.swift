import Foundation
import SessionKit

extension ThyraConnection {
    /// The bridge sees one viewer per socket, even when two scenes show the same pane.
    /// Only visible CONTROL windows participate in the sizing order.
    /// Passive viewers share the stream, never a place in this list.
    final class PaneDisplay {
        var windows: [UUID] = []
        var followers: Set<UUID> = []
        var sizes: [UUID: TerminalSize] = [:]
        var pane: String?
        var registered = false
        var tookDisplay = false
        var sentInput = false
        var canResize = false
        var following: Bool?
        var foreignOwner = false
        /// Nobody controlled the pane when this viewer attached.
        var vacant = false
        var pinnedElsewhere = false
        var revision = 0
        var takes = 0
        var focuses = 0
        var resizes = 0
        var announced: UUID?
        var lastSize: TerminalSize?
        var frameSize: TerminalSize?
        var operation: Task<Void, Never>?
    }

    private func announce(_ display: PaneDisplay, in scope: Context) {
        let leader = display.canResize ? display.windows.last : nil
        guard display.announced != leader else { return }
        if let old = display.announced { displayChanged(old, controls: false, in: scope) }
        display.announced = leader
        if let leader { displayChanged(leader, controls: true, in: scope) }
    }

    // Observe in wire order, before fan-out to individual scene consumers.
    func observeDisplay(_ push: ThyraRPC.ServerPush) {
        guard let scope = try? context(), scope.matches(push) else { return }
        switch push {
        case .frameMessage(let message):
            let frame = message.terminal
            observeGrid(terminal: frame.terminal_id, width: frame.width, height: frame.height,
                        following: frame.follow == true, in: scope)
        case .herdrEventMsg(let event) where event.name == "collaboration.display":
            guard let owners = try? convert(event.data, to: ThyraRPC.CollaborationDisplayEvent.self) else { return }
            for (terminal, shared) in attachments where !shared.display.windows.isEmpty || shared.display.registered {
                let display = shared.display
                let owner = owners.display_owners.first { $0.pane_id == display.pane }
                let ours = owner != nil && owner?.participant_id == hello?.participant_id
                display.foreignOwner = owner != nil && !ours
                display.pinnedElsewhere = owner != nil && !ours && owner?.pinned == true
                if ours {
                    display.tookDisplay = true
                    if !display.windows.isEmpty && !display.canResize && display.operation == nil {
                        handedBack(shared, terminal: terminal, in: scope)
                    }
                } else {
                    // A snapshot emitted before an in-flight take settles (either
                    // an empty snapshot or the previous owner's snapshot under
                    // high latency) cannot revoke a grant we have not received yet.
                    if !display.tookDisplay, display.operation != nil { continue }
                    relinquish(display, in: scope)
                }
            }
        default: break
        }
    }

    func observeGrid(terminal: String, width: Int, height: Int, following: Bool, in scope: Context) {
        guard let shared = attachments[terminal] else { return }
        let display = shared.display
        // An attach can replay its current grid before its RPC returns. While
        // sizing, remember the last request so a delayed frame can't re-arm it.
        if width > 0, height > 0 {
            display.frameSize = TerminalSize(columns: width, rows: height)
            if !display.canResize { display.lastSize = display.frameSize }
        }
        guard !display.windows.isEmpty else { return }
        let previous = display.following
        display.following = following
        // Initial preserve-size frames are not grants. On older bridges
        // the transition out of follow is the only handoff notification.
        guard let previous, previous != following, display.operation == nil else { return }
        if following {
            relinquish(display, in: scope)
        } else if !display.foreignOwner && !display.canResize {
            handedBack(shared, terminal: terminal, in: scope)
        }
    }

    func displayActivity(_ viewer: UUID, terminal: String) -> (controls: Bool, takes: Int, focuses: Int, resizes: Int) {
        let display = attachments[terminal]?.display
        return (controlsGrid(viewer, terminal: terminal), display?.takes ?? 0, display?.focuses ?? 0, display?.resizes ?? 0)
    }

    func controlsGrid(_ viewer: UUID, terminal: String) -> Bool {
        guard let display = attachments[terminal]?.display else { return false }
        return display.windows.last == viewer && display.canResize
    }

    private func relinquish(_ display: PaneDisplay, in scope: Context) {
        display.revision += 1
        display.tookDisplay = false
        display.canResize = false
        announce(display, in: scope)
    }

    private func handedBack(_ shared: SharedAttachment, terminal: String, in scope: Context) {
        // The server already picked this socket. Compare against the live grid.
        shared.display.canResize = true
        announce(shared.display, in: scope)
        Task { await resizeDisplay(shared, terminal: terminal, scope: scope) }
    }

    func isVacant(terminal: String) -> Bool { attachments[terminal]?.display.vacant == true }

    func isPinnedElsewhere(terminal: String) -> Bool {
        attachments[terminal]?.display.pinnedElsewhere == true
    }

    func present(viewer: UUID, terminal: String, pane: String?, size: TerminalSize,
                 take: Bool = true, explicit: Bool = false, stagePanes: Set<String> = [], in scope: Context) async {
        guard (try? context()) == scope, let shared = attachments[terminal], shared.viewers.contains(viewer) else { return }
        let display = shared.display
        display.followers.remove(viewer)
        display.sizes[viewer] = size
        display.pane = pane
        // A lease refresh must preserve the ordering of local windows.
        if take {
            display.windows.removeAll { $0 == viewer }
            display.windows.append(viewer)
        } else if !display.windows.contains(viewer) {
            display.windows.insert(viewer, at: 0)
        }
        // Never drop an explicit Take control or higher-priority take behind an
        // in-flight automatic join/acquire. Wait for the previous op, then re-evaluate.
        if let pending = display.operation {
            await pending.value
            guard (try? context()) == scope, attachments[terminal] === shared, shared.viewers.contains(viewer) else { return }
            display.sizes[viewer] = size
            if take {
                display.windows.removeAll { $0 == viewer }
                display.windows.append(viewer)
            }
        }
        if (!display.canResize || explicit && !stagePanes.isEmpty) && display.operation == nil && (take || !display.registered) {
            display.operation = Task {
                await acquire(shared, terminal: terminal, scope: scope, take: take, explicit: explicit, stagePanes: stagePanes)
                display.operation = nil
            }
        }
        await display.operation?.value
        announce(display, in: scope)
        await resizeDisplay(shared, terminal: terminal, scope: scope)
    }

    func resize(viewer: UUID, terminal: String, size: TerminalSize, in scope: Context) async {
        guard (try? context()) == scope, let shared = attachments[terminal],
              shared.display.sizes[viewer] != nil else { return }
        shared.display.sizes[viewer] = size
        guard shared.display.windows.last == viewer else { return }
        await resizeDisplay(shared, terminal: terminal, scope: scope)
    }

    private func acquire(_ shared: SharedAttachment, terminal: String, scope: Context, take: Bool, explicit: Bool,
                         stagePanes: Set<String>) async {
        let display = shared.display
        func current() -> Bool {
            attachments[terminal] === shared && display.windows.last.map(shared.viewers.contains) == true
        }
        guard current(), let viewer = display.windows.last else { return }
        do {
            if let pane = display.pane, let participant = hello?.participant_id {
                // Only the explicit Control action may override a device pin.
                let presence = try await updatePresence(pane, in: scope)
                guard current() else { return }
                // A sibling pin wins tab geometry over a newer automatic
                // claim. Only a deliberate Take control on the lead may
                // clear it. Claim the active pane last to make it the source.
                if explicit {
                    for owner in presence.snapshot.display_owners ?? []
                        where owner.pinned && owner.pane_id != pane && owner.participant_id != participant && stagePanes.contains(owner.pane_id) {
                        let claim = ThyraRPC.TerminalDisplayParams(action: .take, pane_id: owner.pane_id)
                        _ = try await call(.terminalDisplay, claim, as: ThyraRPC.TerminalDisplayResult.self, in: scope)
                        guard current(), display.windows.last == viewer else { return }
                    }
                }
                let pinned = (presence.snapshot.display_owners ?? []).contains {
                    $0.pane_id == pane && $0.pinned && $0.participant_id != participant
                }
                let revision = display.revision
                let action: ThyraRPC.TerminalDisplayParamsAction = take && (!pinned || explicit) ? .take : .join
                let params = ThyraRPC.TerminalDisplayParams(action: action, automatic: explicit ? nil : true, pane_id: pane)
                report(.init(action == .take ? "display.take" : "display.join", explicit ? "control" : "interaction", size: display.sizes[viewer]), to: viewer)
                // A following viewer sends no resizes. Pipeline this screen's
                // viewport directly ahead of `take` on the ordered WebSocket so
                // taking the display completes in one round trip under high
                // latency and moves the grid once, to this screen.
                let pendingResize: Reply? = if action == .take, let size = display.sizes[viewer] {
                    try? begin(.terminalResize,
                        ThyraRPC.TerminalResizeParams(cols: size.columns, rows: size.rows, terminal_id: terminal),
                        in: scope)
                } else { nil }
                let result = try await call(.terminalDisplay, params, as: ThyraRPC.TerminalDisplayResult.self, in: scope)
                if let pendingResize { _ = try? await pendingResize.value(ThyraRPC.TerminalResizeResult.self) }
                display.registered = true
                guard revision == display.revision else { return }
                let owner = result.display_owners.first { $0.pane_id == pane }
                display.tookDisplay = owner?.participant_id == participant
                if action == .take && display.tookDisplay { display.takes += 1 }
                display.foreignOwner = owner != nil && !display.tookDisplay
                display.pinnedElsewhere = owner != nil && !display.tookDisplay && owner?.pinned == true
                guard current() else { return }
                guard display.tookDisplay else {
                    // A passive join follows whoever sizes the grid.
                    let reason: StaticString = pinned ? "pinned" : action == .join && !take ? "following" : "display unavailable"
                    report(.init("session.resize", reason, size: display.sizes[viewer]), to: viewer)
                    return
                }
            }
            report(.init("display.focus", "acquire"), to: viewer)
            let focus = try await call(.terminalFocus, ThyraRPC.TerminalFocusParams(terminal_id: terminal),
                                       as: ThyraRPC.TerminalFocusResult.self, in: scope)
            if focus.ok && focus.skipped != true { display.focuses += 1 }
            let permitted = display.tookDisplay || hello?.participant_id == nil || display.pane == nil
            display.canResize = current() && permitted && focus.ok && focus.skipped != true
            if current(), !display.canResize {
                report(.init("session.resize", "focus skipped", size: display.sizes[viewer]), to: viewer)
            }
        } catch {
            report(.init("session.resize", "acquire failed", error: error, size: display.sizes[viewer]), to: viewer)
            // A view-only grant or a foreign claim still permits the original stream.
            display.canResize = false
        }
    }

    private func resizeDisplay(_ shared: SharedAttachment, terminal: String, scope: Context) async {
        let display = shared.display
        guard attachments[terminal] === shared, display.canResize, let viewer = display.windows.last,
              shared.viewers.contains(viewer), let size = display.sizes[viewer], size != display.lastSize else { return }
        display.lastSize = size
        display.resizes += 1
        defer { announce(display, in: scope) }
        do {
            let reply = try await call(.terminalResize,
                ThyraRPC.TerminalResizeParams(cols: size.columns, rows: size.rows, terminal_id: terminal),
                as: ThyraRPC.TerminalResizeResult.self, in: scope)
            if !reply.ok || reply.skipped == true {
                display.canResize = false
                let reason: StaticString = switch reply.reason {
                case .follow: "follow"
                case .displayOwner: "display owner"
                default: "skipped"
                }
                report(.init("session.resize", reason, size: size), to: viewer)
            } else {
                report(.init("session.resize", "applied", size: size), to: viewer)
            }
        } catch {
            display.canResize = false
            report(.init("session.resize", "failed", error: error, size: size), to: viewer)
        }
    }

    func releaseDisplay(viewer: UUID, terminal: String, in scope: Context) async {
        guard let shared = attachments[terminal], let pane = shared.display.pane else { return }
        let display = shared.display
        if display.windows.last == viewer, display.windows.count > 1 {
            // Explicit VIEW hands the shared socket to the previous local controller.
            display.windows.removeLast()
            announce(display, in: scope)
            await resizeDisplay(shared, terminal: terminal, scope: scope)
            return
        }
        guard display.windows.allSatisfy({ $0 == viewer }) else { return }
        await display.operation?.value
        guard attachments[terminal] === shared, !display.followers.contains(viewer), display.windows.allSatisfy({ $0 == viewer }) else { return }
        relinquish(display, in: scope)
        display.registered = false
        report(.init("display.release", "view"), to: viewer)
        _ = try? await call(.terminalDisplay, ThyraRPC.TerminalDisplayParams(action: .release, pane_id: pane),
                            as: ThyraRPC.TerminalDisplayResult.self, in: scope)
    }

    /// Relinquish local sizing only. The viewer remains attached, the
    /// server-side display stays sticky and no input claim is released.
    func demote(viewer: UUID, terminal: String, in scope: Context) {
        guard (try? context()) == scope, let shared = attachments[terminal], shared.viewers.contains(viewer) else { return }
        let display = shared.display
        display.followers.insert(viewer)
        display.windows.removeAll { $0 == viewer }
        display.sizes[viewer] = nil
        if display.windows.isEmpty {
            display.canResize = false
            display.following = nil
            display.lastSize = display.frameSize
        }
        announce(display, in: scope)
    }

    func withdraw(_ viewer: UUID, from shared: SharedAttachment, terminal: String, scope: Context) async {
        let display = shared.display
        let follower = display.followers.remove(viewer) != nil
        display.sizes.removeValue(forKey: viewer)
        // A parked leader leaves the other scenes watching at the same grid.
        // A local interaction or the returning leader can resume sizing.
        if display.windows.last == viewer { display.windows.removeAll() }
        else { display.windows.removeAll { $0 == viewer } }
        announce(display, in: scope)
        guard display.windows.isEmpty else { return }
        display.canResize = false
        display.following = nil
        await display.operation?.value
        guard display.windows.isEmpty, let pane = display.pane else { return }
        // Demotion leaves the input claim intact. The last viewer must
        // release it even if the writer has since become a follower.
        if display.sentInput && (!follower || shared.viewers.isEmpty) {
            display.sentInput = false
            _ = try? await call(.collaborationRelease, ThyraRPC.CollaborationReleaseParams(pane_id: pane),
                                as: ThyraRPC.CollaborationReleaseResult.self, in: scope)
        }
    }

    func updatePresence(_ pane: String, in scope: Context) async throws -> ThyraRPC.CollaborationUpdateResult {
        let params = ThyraRPC.CollaborationUpdateParams(display_name: "Thyra", color: "#3979D8",
                                                        activity: .active, surface: "terminal", pane_id: pane)
        return try await call(.collaborationUpdate, params, as: ThyraRPC.CollaborationUpdateResult.self, in: scope)
    }
}
