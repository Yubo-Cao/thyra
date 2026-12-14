import Foundation
import SessionKit

extension ThyraConnection {
    /// The bridge sees one viewer per socket, even when two scenes show the same pane.
    /// Only visible CONTROL windows participate in the sizing order.
    /// Passive viewers share the stream, never a place in this list.
    final class PaneDisplay {
        var windows: [UUID] = []
        var sizes: [UUID: TerminalSize] = [:]
        var pane: String?
        var registered = false
        var tookDisplay = false
        var sentInput = false
        var canResize = false
        var following: Bool?
        var foreignOwner = false
        var revision = 0
        var announced: UUID?
        var lastSize: TerminalSize?
        var provisionalGrid = false
        var operation: Task<Void, Never>?
        var lastRejoin: ContinuousClock.Instant?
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
            guard let shared = attachments[frame.terminal_id] else { return }
            let display = shared.display
            // An attach can replay its current grid before its RPC returns,
            // before there is a local leader. Keep this evidence across a take.
            if frame.width > 0, frame.height > 0 {
                display.lastSize = TerminalSize(columns: frame.width, rows: frame.height)
                if display.provisionalGrid {
                    display.provisionalGrid = false
                    if display.canResize {
                        Task { await resizeDisplay(shared, terminal: frame.terminal_id, scope: scope) }
                    }
                }
            }
            guard !display.windows.isEmpty else { return }
            let previous = display.following
            display.following = frame.follow == true
            // Initial preserve-size frames are not grants. On older bridges
            // the transition out of follow is the only handoff notification.
            guard let previous, previous != display.following, display.operation == nil else { return }
            if frame.follow == true {
                relinquish(display, in: scope)
            } else if !display.foreignOwner && !display.canResize {
                handedBack(shared, terminal: frame.terminal_id, in: scope)
            }
        case .herdrEventMsg(let event) where event.name == "collaboration.display":
            guard let owners = try? convert(event.data, to: ThyraRPC.CollaborationDisplayEvent.self) else { return }
            for (terminal, shared) in attachments where !shared.display.windows.isEmpty {
                let display = shared.display
                let owner = owners.display_owners.first { $0.pane_id == display.pane }
                let ours = owner != nil && owner?.participant_id == hello?.participant_id
                display.foreignOwner = owner != nil && !ours
                if ours {
                    display.tookDisplay = true
                    if !display.canResize && display.operation == nil {
                        handedBack(shared, terminal: terminal, in: scope)
                    }
                } else {
                    // A snapshot for a different pane can race our first
                    // take. An absent owner cannot revoke a pending grant.
                    if owner == nil, !display.registered, !display.tookDisplay, display.operation != nil { continue }
                    let participating = display.registered || display.tookDisplay
                    relinquish(display, in: scope)
                    // An expired presence lease can remove a live controller.
                    // Only rejoin a vacant pane, never retake it from another
                    // device or keep retrying against a rejected lease.
                    if owner == nil, participating,
                       display.lastRejoin.map({ $0.duration(to: .now) > .seconds(2) }) ?? true {
                        display.lastRejoin = .now
                        Task {
                            await display.operation?.value
                            guard attachments[terminal] === shared, !display.tookDisplay, !display.foreignOwner,
                                  let viewer = display.windows.last, let size = display.sizes[viewer] else { return }
                            display.registered = false
                            await present(viewer: viewer, terminal: terminal, pane: display.pane, size: size, take: false, in: scope)
                        }
                    }
                }
            }
        default: break
        }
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

    func present(viewer: UUID, terminal: String, pane: String?, size: TerminalSize,
                 take: Bool = true, in scope: Context) async {
        guard (try? context()) == scope, let shared = attachments[terminal], shared.viewers.contains(viewer) else { return }
        let display = shared.display
        display.sizes[viewer] = size
        display.pane = pane
        // A lease refresh must preserve the ordering of local windows.
        if take {
            display.windows.removeAll { $0 == viewer }
            display.windows.append(viewer)
        } else if !display.windows.contains(viewer) {
            display.windows.insert(viewer, at: 0)
        }
        if !display.canResize && display.operation == nil && (take || !display.registered) {
            display.operation = Task {
                await acquire(shared, terminal: terminal, scope: scope, take: take)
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

    private func acquire(_ shared: SharedAttachment, terminal: String, scope: Context, take: Bool) async {
        let display = shared.display
        func current() -> Bool {
            attachments[terminal] === shared && display.windows.last.map(shared.viewers.contains) == true
        }
        guard current(), let viewer = display.windows.last else { return }
        do {
            if let pane = display.pane, let participant = hello?.participant_id {
                // Unpinned displays expire with the participant. Never force a writer
                // claim or replace an explicit pin just because this scene appeared.
                let presence = try await updatePresence(pane, in: scope)
                guard current() else { return }
                let pinned = (presence.snapshot.display_owners ?? []).contains { $0.pane_id == pane && $0.pinned }
                let revision = display.revision
                let action: ThyraRPC.TerminalDisplayParamsAction = take && !pinned ? .take : .join
                let params = ThyraRPC.TerminalDisplayParams(action: action, automatic: true, pane_id: pane)
                report(.init(action == .take ? "display.take" : "display.join", "automatic", size: display.lastSize), to: viewer)
                let result = try await call(.terminalDisplay, params, as: ThyraRPC.TerminalDisplayResult.self, in: scope)
                display.registered = true
                guard revision == display.revision else { return }
                let owner = result.display_owners.first { $0.pane_id == pane }
                display.tookDisplay = owner?.participant_id == participant
                display.foreignOwner = owner != nil && !display.tookDisplay
                guard current() else { return }
                guard display.tookDisplay else {
                    report(.init("session.resize", pinned ? "pinned" : "display unavailable", size: display.sizes[viewer]), to: viewer)
                    return
                }
            }
            report(.init("display.focus", "acquire"), to: viewer)
            let focus = try await call(.terminalFocus, ThyraRPC.TerminalFocusParams(terminal_id: terminal),
                                       as: ThyraRPC.TerminalFocusResult.self, in: scope)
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
        display.provisionalGrid = false
        display.lastSize = size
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

    func withdraw(_ viewer: UUID, from shared: SharedAttachment, terminal: String, scope: Context) async {
        let display = shared.display
        display.sizes.removeValue(forKey: viewer)
        display.windows.removeAll { $0 == viewer }
        announce(display, in: scope)
        if !display.windows.isEmpty {
            await resizeDisplay(shared, terminal: terminal, scope: scope)
            return
        }
        display.canResize = false
        display.following = nil
        await display.operation?.value
        guard display.windows.isEmpty, let pane = display.pane else { return }
        // A joined follower must withdraw too, or it can inherit while hidden.
        if display.registered {
            display.registered = false
            display.tookDisplay = false
            report(.init("display.release", "withdraw"), to: viewer)
            _ = try? await call(.terminalDisplay, ThyraRPC.TerminalDisplayParams(action: .release, automatic: true, pane_id: pane),
                                as: ThyraRPC.TerminalDisplayResult.self, in: scope)
        }
        // Input can auto-claim an unclaimed pane. Leaving that claim in place
        // would prevent handOffSize from selecting the desktop at detach.
        if display.sentInput, display.windows.isEmpty {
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
