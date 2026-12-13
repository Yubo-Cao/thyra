import Foundation
import SessionKit

extension ThyraConnection {
    final class SharedAttachment {
        var viewers: Set<UUID>
        let attach: Task<Void, any Error>
        init(viewer: UUID, attach: Task<Void, any Error>) {
            viewers = [viewer]
            self.attach = attach
        }
    }

    func attach(viewer: UUID, terminal: String, pane: String?, size: TerminalSize, context: Context, resume: Int? = nil, refreshForNewViewer: Bool = true) async throws {
        guard try self.context() == context else { throw Failure.disconnected }
        if let existing = attachments[terminal] {
            existing.viewers.insert(viewer)
            try await existing.attach.value
            // A new local window needs its own complete base even when the server already has a viewer.
            if refreshForNewViewer { try await acknowledge(.init(resyncTerminalID: terminal), in: context) }
            return
        }
        let params = ThyraRPC.TerminalAttachParams(terminal_id: terminal, pane_id: pane, cols: size.columns, rows: size.rows,
                                                   preserve_size: true, frame_delta: true,
                                                   resume_seq: hello?.capabilities.terminal_frame_resume == true ? resume : nil,
                                                   encoding: hello?.capabilities.terminal_stream_ansi == true ? .ansi : nil)
        let reply = try begin(.terminalAttach, params, in: context)
        let ready = Task {
            guard try await reply.value(ThyraRPC.TerminalAttachResult.self).ok else { throw Failure.unexpectedResponse }
        }
        attachments[terminal] = SharedAttachment(viewer: viewer, attach: ready)
        try await ready.value
    }

    func detach(viewer: UUID, terminal: String, context: Context) async {
        guard (try? self.context()) == context, let shared = attachments[terminal],
              shared.viewers.remove(viewer) != nil, shared.viewers.isEmpty else { return }
        // Flush admitted keystrokes before detaching. A newly joined window can take over this attachment.
        if let lane = inputs[terminal] {
            await lane.tail?.value
            for reply in lane.replies { await reply.value }
        }
        guard (try? self.context()) == context, attachments[terminal] === shared, shared.viewers.isEmpty else { return }
        attachments.removeValue(forKey: terminal)
        inputs.removeValue(forKey: terminal)
        _ = try? await call(.terminalDetach, ThyraRPC.TerminalDetachParams(terminal_id: terminal),
                            as: ThyraRPC.TerminalDetachResult.self, in: context)
    }

    func focus(terminal: String, pane: String?, in context: Context) async throws {
        let viewer = UUID()
        do {
            try await attach(viewer: viewer, terminal: terminal, pane: pane, size: .default, context: context,
                             refreshForNewViewer: false)
            let result = try await call(.terminalFocus, ThyraRPC.TerminalFocusParams(terminal_id: terminal),
                                        as: ThyraRPC.TerminalFocusResult.self, in: context)
            guard result.ok else { throw Failure.unexpectedResponse }
        } catch {
            await detach(viewer: viewer, terminal: terminal, context: context)
            throw error
        }
        await detach(viewer: viewer, terminal: terminal, context: context)
    }

    enum Input: Sendable {
        case text(ThyraRPC.TerminalInputParams)
        case key(ThyraRPC.TerminalKeyParams)

        func start(on connection: isolated ThyraConnection, context: Context) throws -> Reply {
            switch self {
            case .text(let params): try connection.begin(.terminalInput, params, in: context)
            case .key(let params): try connection.begin(.terminalKey, params, in: context)
            }
        }
        func check(_ reply: Reply) async throws {
            let ok = switch self {
            case .text: try await reply.value(ThyraRPC.TerminalInputResult.self).ok
            case .key: try await reply.value(ThyraRPC.TerminalKeyResult.self).ok
            }
            guard ok else { throw Failure.unexpectedResponse }
        }
    }

    final class InputLane {
        var tail: Task<Void, Never>?
        var replies: [Task<Void, Never>] = []
    }

    /// Admission is ordered on this actor for both input methods and all windows sharing the terminal.
    func input(_ input: Input, terminal: String, viewer: UUID, context: Context,
               onError: @escaping @Sendable (String) -> Void) {
        guard (try? self.context()) == context, attachments[terminal]?.viewers.contains(viewer) == true else { return }
        let lane = inputs[terminal] ?? InputLane()
        inputs[terminal] = lane
        let window = hello?.capabilities.terminal_input_pipeline == true ? 8 : 1
        let previous = lane.tail
        lane.tail = Task {
            await previous?.value
            guard inputs[terminal] === lane else { return }
            if lane.replies.count >= window { await lane.replies.removeFirst().value }
            do {
                let reply = try input.start(on: self, context: context)
                lane.replies.append(Task {
                    do { try await input.check(reply) }
                    catch { onError(error.localizedDescription) }
                })
            } catch { onError(error.localizedDescription) }
        }
    }
}
