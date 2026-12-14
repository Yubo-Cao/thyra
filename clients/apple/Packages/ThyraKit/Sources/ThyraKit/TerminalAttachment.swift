import Foundation
import SessionKit

extension ThyraConnection {
    final class SharedAttachment {
        var viewers: Set<UUID>
        let display = PaneDisplay()
        var retiring: Task<Void, Never>?
        let attach: Task<Void, any Error>
        init(viewer: UUID, attach: Task<Void, any Error>) {
            viewers = [viewer]
            self.attach = attach
        }
    }

    func attach(viewer: UUID, terminal: String, pane: String?, size: TerminalSize, context: Context, refreshForNewViewer: Bool = true) async throws {
        guard try self.context() == context else { throw Failure.disconnected }
        if let existing = attachments[terminal] {
            if let retiring = existing.retiring {
                await retiring.value
                return try await attach(viewer: viewer, terminal: terminal, pane: pane, size: size,
                                        context: context, refreshForNewViewer: refreshForNewViewer)
            }
            existing.viewers.insert(viewer)
            try await existing.attach.value
            // A new local window needs its own complete base even when the server already has a viewer.
            if refreshForNewViewer { try await acknowledge(.init(resyncTerminalID: terminal), in: context) }
            return
        }
        let params = ThyraRPC.TerminalAttachParams(terminal_id: terminal, pane_id: pane, cols: size.columns, rows: size.rows,
                                                   preserve_size: true, frame_delta: true,
                                                   encoding: hello?.capabilities.terminal_stream_ansi == true ? .ansi : nil)
        let reply = try begin(.terminalAttach, params, in: context)
        let ready = Task {
            guard try await reply.value(ThyraRPC.TerminalAttachResult.self).ok else { throw Failure.unexpectedResponse }
        }
        let shared = SharedAttachment(viewer: viewer, attach: ready)
        shared.display.pane = pane
        shared.display.lastSize = parkedGrid(for: viewer, terminal: terminal, in: context)
        shared.display.provisionalGrid = shared.display.lastSize != nil
        attachments[terminal] = shared
        try await ready.value
    }

    func detach(viewer: UUID, terminal: String, context: Context) async {
        guard (try? self.context()) == context, let shared = attachments[terminal],
              shared.viewers.remove(viewer) != nil else { return }
        rememberGrid(shared.display.canResize ? shared.display.lastSize : nil, for: viewer, in: context)
        guard shared.viewers.isEmpty else {
            await withdraw(viewer, from: shared, terminal: terminal, scope: context)
            return
        }
        // Finish the handoff even when SwiftUI cancels the initiating task.
        let task = Task { await retire(shared, viewer: viewer, terminal: terminal, context: context) }
        shared.retiring = task
        await task.value
    }

    private func retire(_ shared: SharedAttachment, viewer: UUID, terminal: String, context: Context) async {
        // Input may acquire a writer claim. Flush it before releasing the pane.
        if let lane = inputs[terminal] {
            await lane.tail?.value
            for reply in lane.replies { await reply.value }
        }
        guard (try? self.context()) == context, attachments[terminal] === shared, shared.viewers.isEmpty else { return }
        await withdraw(viewer, from: shared, terminal: terminal, scope: context)
        guard attachments[terminal] === shared else { return }
        inputs.removeValue(forKey: terminal)
        _ = try? await call(.terminalDetach, ThyraRPC.TerminalDetachParams(terminal_id: terminal),
                            as: ThyraRPC.TerminalDetachResult.self, in: context)
        if attachments[terminal] === shared { attachments.removeValue(forKey: terminal) }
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
               onError: @escaping @Sendable (any Error) -> Void) {
        guard (try? self.context()) == context, attachments[terminal]?.viewers.contains(viewer) == true else { return }
        attachments[terminal]?.display.sentInput = true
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
                    catch { onError(error) }
                })
            } catch { onError(error) }
        }
    }
}

extension ThyraConnection {
    func voiceKey(_ terminal: String, in scope: Context, enqueued: @escaping @Sendable () -> Void) async throws {
        try await orderedInput(terminal, in: scope) { client in
            let params = ThyraRPC.TerminalKeyParams(keys: [.init(key: .f, fn: 12, mods: 0)], terminal_id: terminal)
            let reply = try client.begin(.terminalKey, params, in: scope)
            enqueued()
            let result = try await reply.value(ThyraRPC.TerminalKeyResult.self)
            guard result.ok else { throw Failure.unexpectedResponse }
        }
    }

    // Paste is addressed by pane, keys by terminal. The bridge orders those
    // queues independently, so fence both sides of a paste with actual replies.
    func orderedInput(_ terminal: String, in scope: Context,
                      perform: @escaping @Sendable (isolated ThyraConnection) async throws -> Void) async throws {
        guard try context() == scope, let attachment = attachments[terminal], !attachment.viewers.isEmpty else {
            throw Failure.disconnected
        }
        let lane = inputs[terminal] ?? InputLane()
        inputs[terminal] = lane
        let previous = lane.tail
        let task = Task {
            await previous?.value
            try Task.checkCancellation()
            guard inputs[terminal] === lane, !attachment.viewers.isEmpty else { throw Failure.disconnected }
            attachment.display.sentInput = true
            for reply in lane.replies { await reply.value }
            lane.replies.removeAll()
            try Task.checkCancellation()
            try await perform(self)
        }
        lane.tail = Task { _ = await task.result }
        try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
    }
}
