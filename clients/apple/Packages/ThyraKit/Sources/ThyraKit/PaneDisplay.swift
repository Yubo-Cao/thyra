import Foundation
import SessionKit

extension ThyraConnection {
    /// The bridge sees one viewer per socket, even when two scenes show the same pane.
    /// Only a focus transition may request a display. A skipped resize stays skipped.
    final class PaneDisplay {
        var windows: [UUID] = []
        var sizes: [UUID: TerminalSize] = [:]
        var pane: String?
        var tookDisplay = false
        var sentInput = false
        var canResize = false
        var receivedOwnFrame = false
        var lastSize: TerminalSize?
        var operation: Task<Void, Never>?
    }

    // Observe in wire order, before fan-out to individual scene consumers.
    func observeDisplay(_ push: ThyraRPC.ServerPush) {
        guard let scope = try? context(), scope.matches(push) else { return }
        switch push {
        case .frameMessage(let message):
            let frame = message.terminal
            guard let display = attachments[frame.terminal_id]?.display, display.lastSize != nil else { return }
            if frame.follow != true { display.receivedOwnFrame = true }
            else if display.receivedOwnFrame { display.canResize = false }
        case .herdrEventMsg(let event) where event.name == "collaboration.display":
            guard let owners = try? convert(event.data, to: ThyraRPC.CollaborationDisplayEvent.self) else { return }
            for shared in attachments.values where !shared.display.windows.isEmpty {
                let display = shared.display
                if !owners.display_owners.contains(where: {
                    $0.pane_id == display.pane && $0.participant_id == hello?.participant_id && !$0.pinned
                }) {
                    display.tookDisplay = false
                    // An empty owner list may also be a delayed presence
                    // snapshot. The sticky sizer can still resize unless the
                    // bridge makes it follow or explicitly skips a request.
                    if owners.display_owners.contains(where: { $0.pane_id == display.pane }) {
                        display.canResize = false
                    }
                }
            }
        default: break
        }
    }

    func present(viewer: UUID, terminal: String, pane: String?, size: TerminalSize, in scope: Context) async {
        guard (try? context()) == scope, let shared = attachments[terminal], shared.viewers.contains(viewer) else { return }
        let display = shared.display
        display.sizes[viewer] = size
        if display.windows.last == viewer {
            await resizeDisplay(shared, terminal: terminal, scope: scope)
            return
        }
        display.windows.removeAll { $0 == viewer }
        display.windows.append(viewer)
        display.pane = pane
        if display.windows.count == 1 && display.operation == nil {
            display.lastSize = nil
            display.receivedOwnFrame = false
            display.operation = Task {
                await acquire(shared, terminal: terminal, scope: scope)
                display.operation = nil
            }
        }
        await display.operation?.value
        await resizeDisplay(shared, terminal: terminal, scope: scope)
    }

    func resize(viewer: UUID, terminal: String, size: TerminalSize, in scope: Context) async {
        guard (try? context()) == scope, let shared = attachments[terminal],
              shared.display.sizes[viewer] != nil else { return }
        shared.display.sizes[viewer] = size
        guard shared.display.windows.last == viewer else { return }
        await resizeDisplay(shared, terminal: terminal, scope: scope)
    }

    private func acquire(_ shared: SharedAttachment, terminal: String, scope: Context) async {
        let display = shared.display
        func current() -> Bool { attachments[terminal] === shared && !display.windows.isEmpty }
        guard current(), let viewer = display.windows.last else { return }
        do {
            if let pane = display.pane, let participant = hello?.participant_id {
                // Unpinned displays expire with the participant. Never force a writer
                // claim or replace an explicit pin just because this scene appeared.
                let presence = try await updatePresence(pane, in: scope)
                guard current(), !(presence.snapshot.display_owners ?? []).contains(where: {
                    $0.pane_id == pane && $0.pinned
                }) else {
                    if current() { report(.init("session.resize", "pinned", size: display.sizes[viewer]), to: viewer) }
                    return
                }
                let result = try await call(.terminalDisplay, ThyraRPC.TerminalDisplayParams(action: .take, pane_id: pane),
                                            as: ThyraRPC.TerminalDisplayResult.self, in: scope)
                display.tookDisplay = result.display_owners.contains {
                    $0.pane_id == pane && $0.participant_id == participant && !$0.pinned
                }
                guard current() else { return }
                guard display.tookDisplay else {
                    report(.init("session.resize", "display unavailable", size: display.sizes[viewer]), to: viewer)
                    return
                }
            }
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
              let size = display.sizes[viewer], size != display.lastSize else { return }
        display.lastSize = size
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
        guard display.sizes.removeValue(forKey: viewer) != nil else { return }
        display.windows.removeAll { $0 == viewer }
        if !display.windows.isEmpty {
            await resizeDisplay(shared, terminal: terminal, scope: scope)
            return
        }
        display.canResize = false
        await display.operation?.value
        guard display.windows.isEmpty, let pane = display.pane else { return }
        if display.tookDisplay {
            display.tookDisplay = false
            _ = try? await call(.terminalDisplay, ThyraRPC.TerminalDisplayParams(action: .release, pane_id: pane),
                                as: ThyraRPC.TerminalDisplayResult.self, in: scope)
        }
        // Input can auto-claim an unclaimed pane. Leaving that claim in place
        // would prevent handOffSize from selecting the desktop at detach.
        if display.sentInput, display.windows.isEmpty {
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
