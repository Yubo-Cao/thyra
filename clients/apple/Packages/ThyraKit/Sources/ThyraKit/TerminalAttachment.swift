import Foundation
import SessionKit

extension ThyraConnection {
    final class SharedAttachment {
        var viewers: Set<UUID>
        let display: PaneDisplay
        let passiveOnly: Bool
        var ended = false
        var attachFailed = false
        var retiring: Task<Void, Never>?
        let attach: Task<Void, any Error>
        init(viewer: UUID, display: PaneDisplay, passiveOnly: Bool = false, attach: Task<Void, any Error>) {
            self.display = display
            self.passiveOnly = passiveOnly
            viewers = [viewer]
            self.attach = attach
        }
    }

    func streamEnded(terminal: String, in scope: Context) -> Bool {
        (try? context()) != scope || attachments[terminal]?.ended == true
    }

    func hasActiveAttachment(terminal: String) -> Bool {
        guard let shared = attachments[terminal] else { return false }
        return !shared.ended && !shared.attachFailed && shared.retiring == nil
    }

    @discardableResult
    func attach(viewer: UUID, terminal: String, pane: String?, size: TerminalSize, context: Context, display: ThyraRPC.TerminalAttachParamsDisplay? = nil,
                surface: TerminalSize? = nil, refreshForNewViewer: Bool = true, resumeSeq: Int? = nil, lowBandwidth: Bool = false,
                historyLines: Int? = nil, theme: ThyraRPC.HostTheme? = nil, passiveOnly: Bool = false) async throws -> Bool {
        guard try self.context() == context else { throw Failure.disconnected }
        // Atomic guard for background preloads: never join, resync, or attach
        // when any live or retiring attachment owns this terminal.
        if passiveOnly, let existing = attachments[terminal], !existing.attachFailed {
            throw Failure.alreadyAttached
        }
        let caps = hello?.capabilities
        let intent = hello?.participant_id == nil ? nil : display
        if let intent {
            report(.init(intent == .take ? "display.take" : "display.join", "attach", size: size), to: viewer)
        }
        func applyGrant(_ result: ThyraRPC.TerminalAttachResult, to state: PaneDisplay) -> Bool {
            guard let granted = result.controls_display, intent != nil else { return false }
            state.registered = true
            state.tookDisplay = granted
            state.canResize = granted
            state.foreignOwner = !granted
            if granted { state.lastSize = size }
            report(.init("display.attach", granted ? "controlled" : "follow", size: size), to: viewer)
            return true
        }
        while let existing = attachments[terminal],
              existing.retiring != nil || existing.ended || existing.attachFailed || (!passiveOnly && existing.passiveOnly) {
            if let retiring = existing.retiring {
                await retiring.value
            } else {
                // The close belongs to every viewer of this stream. Another
                // scene can still be processing its push when we retry. Drain
                // only this generation before opening the replacement.
                for stale in existing.viewers where attachments[terminal] === existing {
                    await detach(viewer: stale, terminal: terminal, context: context)
                }
            }
            try Task.checkCancellation()
            guard try self.context() == context else { throw Failure.disconnected }
        }
        let bundled = !passiveOnly && caps?.terminal_attach_host_theme == true ? theme : nil
        let canResume = caps?.terminal_frame_resume == true || caps?.terminal_stream_delta_v2 == true
        let params = ThyraRPC.TerminalAttachParams(
            terminal_id: terminal, pane_id: pane, cols: size.columns, rows: size.rows,
            surface_cols: passiveOnly ? nil : surface?.columns,
            surface_rows: passiveOnly ? nil : surface?.rows,
            preserve_size: passiveOnly || intent == nil,
            display: passiveOnly ? nil : intent,
            follow: passiveOnly ? true : nil,
            host_theme: bundled, frame_delta: true,
            resume_seq: canResume && attachments[terminal] == nil ? resumeSeq : nil,
            encoding: caps?.terminal_stream_ansi == true ? .ansi : nil,
            delta_v2: caps?.terminal_stream_delta_v2 == true ? true : nil,
            chunk_bytes: caps?.terminal_stream_chunked == true ? (lowBandwidth ? 1536 : 2048) : nil,
            binary: caps?.terminal_binary_frames == true ? true : nil,
            adaptive: caps?.terminal_stream_adaptive == true ? true : nil,
            // Seeds SwiftTerm's own scrollback in every full paint.
            history_lines: caps?.terminal_local_history == true ? historyLines ?? (lowBandwidth ? 300 : 1000) : nil)
        if !passiveOnly, let theme, bundled == nil { reportTheme(theme, viewer: viewer, in: context) }
        if let existing = attachments[terminal] {
            if passiveOnly { throw Failure.alreadyAttached }
            existing.viewers.insert(viewer)
            var joined = false
            defer {
                if !joined {
                    existing.viewers.remove(viewer)
                    routeFrames(for: viewer, to: nil)
                }
            }
            try await existing.attach.value
            // Other scenes keep receiving their stream. Gate this scene's first
            // base until a fresh take has established the new geometry.
            guard attachments[terminal] === existing, !existing.ended else { throw Failure.disconnected }
            let state = existing.display
            var negotiated = false
            if intent == .take || (intent == .join && state.windows.isEmpty) {
                if let bundled { rememberTheme(bundled, in: context) }
                let result = try await call(.terminalAttach, params, as: ThyraRPC.TerminalAttachResult.self, in: context)
                guard result.ok, attachments[terminal] === existing, !existing.ended else { throw Failure.disconnected }
                negotiated = applyGrant(result, to: state)
                if negotiated && intent == .take {
                    state.windows.removeAll { $0 == viewer }
                    state.windows.append(viewer)
                }
            } else if let bundled { reportTheme(bundled, viewer: viewer, in: context) }
            routeFrames(for: viewer, to: terminal)
            if refreshForNewViewer { try await acknowledge(.init(resyncTerminalID: terminal), in: context) }
            guard attachments[terminal] === existing, !existing.ended else { throw Failure.disconnected }
            joined = true
            return negotiated
        }
        routeFrames(for: viewer, to: terminal)
        var registered = false
        defer {
            if !registered {
                routeFrames(for: viewer, to: nil)
            }
        }
        let reply = try begin(.terminalAttach, params, in: context)
        if let bundled { rememberTheme(bundled, in: context) }
        let state = PaneDisplay()
        state.pane = pane
        let ready = Task {
            let result = try await reply.value(ThyraRPC.TerminalAttachResult.self)
            guard result.ok, let current = attachments[terminal], current.display === state, !current.ended else {
                throw Failure.unexpectedResponse
            }
            _ = applyGrant(result, to: state)
        }
        let shared = SharedAttachment(viewer: viewer, display: state, passiveOnly: passiveOnly, attach: ready)
        attachments[terminal] = shared
        do {
            try await ready.value
        } catch {
            shared.attachFailed = true
            if passiveOnly, !shared.ended {
                // The attach RPC was already dispatched onto the wire and may
                // have opened a server-side observer before timing out or
                // failing to decode. Keep `shared` registered under `retiring`
                // until `terminal.detach` completes so neither the server
                // stream leaks nor a subsequent foreground attach races it.
                shared.viewers.remove(viewer)
                routeFrames(for: viewer, to: nil)
                if shared.viewers.isEmpty, attachments[terminal] === shared, shared.retiring == nil {
                    let task = Task { await self.retire(shared, viewer: viewer, terminal: terminal, context: context) }
                    shared.retiring = task
                }
            }
            throw error
        }
        registered = true
        if intent != nil, let pane, attachments[terminal] === shared, !shared.ended {
            if shared.display.canResize {
                // Control is already granted on attach: announce presence
                // without stalling first paint or initial resize for an extra RTT.
                Task { [weak self] in
                    await self?.refreshPresence(terminal: terminal, pane: pane, in: context)
                }
            } else {
                let presence = try? await updatePresence(pane, in: context)
                state.vacant = presence?.snapshot.display_owners?.contains { $0.pane_id == pane } == false
            }
        }
        guard attachments[terminal] === shared, !shared.ended, shared.retiring == nil else { throw Failure.disconnected }
        return shared.display.registered
    }

    private func refreshPresence(terminal: String, pane: String, in context: Context) async {
        let presence = try? await updatePresence(pane, in: context)
        guard let current = attachments[terminal], !current.ended, current.display.pane == pane else { return }
        current.display.vacant = presence?.snapshot.display_owners?.contains { $0.pane_id == pane } == false
    }

    func setLowBandwidth(_ enabled: Bool, terminal: String, in scope: Context) async {
        guard (try? context()) == scope, let caps = hello?.capabilities, caps.terminal_stream_chunked == true,
              attachments[terminal] != nil else { return }
        let params = ThyraRPC.TerminalStreamParams(chunk_bytes: enabled ? 1536 : 2048, terminal_id: terminal)
        _ = try? await call(.terminalStream, params, as: ThyraRPC.TerminalStreamResult.self, in: scope)
    }

    func detach(viewer: UUID, terminal: String, context: Context) async {
        guard (try? self.context()) == context, let shared = attachments[terminal],
              shared.viewers.remove(viewer) != nil else { return }
        routeFrames(for: viewer, to: nil)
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
        // Wait for any in-flight attach RPC of this generation to settle before
        // detaching so an outstanding passive attach can never complete out of
        // order and replace a subsequent foreground writable stream.
        _ = try? await shared.attach.value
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

    func setMinimumFrameInterval(milliseconds: Int, terminal: String, in context: Context) async throws {
        let params = ThyraRPC.TerminalStreamParams(min_frame_interval_ms: milliseconds, terminal_id: terminal)
        let result = try await call(.terminalStream, params, as: ThyraRPC.TerminalStreamResult.self, in: context)
        guard result.ok else { throw Failure.unexpectedResponse }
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
        case text(Data)
        case key([ThyraRPC.TerminalKey])

        func start(on connection: isolated ThyraConnection, terminal: String, context: Context, seq: Int?) throws -> Reply {
            let seq = connection.hello?.capabilities.terminal_input_echo == true ? seq : nil
            switch self {
            case .text(let data):
                let params = ThyraRPC.TerminalInputParams(seq: seq, data: data.base64EncodedString(), terminal_id: terminal)
                return try connection.begin(.terminalInput, params, in: context, timeout: connection.inputTimeout)
            case .key(let keys):
                let params = ThyraRPC.TerminalKeyParams(seq: seq, keys: keys, terminal_id: terminal)
                return try connection.begin(.terminalKey, params, in: context, timeout: connection.inputTimeout)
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
        final class Batch {
            private var keys: [ThyraRPC.TerminalKey]?
            private var data = Data()
            // A merged call acknowledges every edit through the last one.
            var seq: Int?
            var errors: [UUID: @Sendable (any Error) -> Void] = [:]
            var input: Input {
                if let keys { return .key(keys) }
                return .text(data)
            }

            init(_ input: Input) {
                switch input {
                case .key(let keys): self.keys = keys
                case .text(let bytes): data = bytes
                }
            }

            // Mutate the unique storage directly. Copying a growing Data value
            // for every byte would make a burst quadratic while the pipe is full.
            func append(_ next: Input) -> Bool {
                switch next {
                case .key(let more):
                    guard let count = keys?.count, count + more.count <= 64 else { return false }
                    keys?.append(contentsOf: more)
                case .text(let more):
                    guard keys == nil, data.count + more.count <= 32_768 else { return false }
                    data.append(more)
                }
                return true
            }
        }
        var open: Batch?
        var tail: Task<Void, Never>?
        var replies: [Task<Void, Never>] = []
    }

    /// Admission is ordered on this actor for both input methods and all windows sharing the terminal.
    func input(_ input: Input, seq: Int? = nil, terminal: String, viewer: UUID, context: Context,
               onError: @escaping @Sendable (any Error) -> Void) {
        guard (try? self.context()) == context, attachments[terminal]?.viewers.contains(viewer) == true else { return }
        attachments[terminal]?.display.sentInput = true
        let lane = inputs[terminal] ?? InputLane()
        inputs[terminal] = lane
        let seq = seq ?? nextInputSequence()
        if let open = lane.open, open.append(input) {
            open.seq = seq
            open.errors[viewer] = onError
            return
        }
        let batch = InputLane.Batch(input)
        batch.seq = seq
        batch.errors[viewer] = onError
        lane.open = batch
        let deadline = ContinuousClock.now + .milliseconds(3)
        let window = hello?.capabilities.terminal_input_pipeline == true ? 8 : 1
        let previous = lane.tail
        lane.tail = Task {
            await previous?.value
            guard inputs[terminal] === lane else { return }
            if lane.replies.count >= window { await lane.replies.removeFirst().value }
            if lane.open === batch, ContinuousClock.now < deadline {
                try? await ContinuousClock().sleep(until: deadline)
            }
            guard inputs[terminal] === lane else { return }
            if lane.open === batch { lane.open = nil }
            let input = batch.input
            let handlers = Array(batch.errors.values)
            do {
                let reply = try input.start(on: self, terminal: terminal, context: context, seq: batch.seq)
                lane.replies.append(Task {
                    do { try await input.check(reply) }
                    catch { for handler in handlers { handler(error) } }
                })
            } catch { for handler in handlers { handler(error) } }
        }
    }
}

extension ThyraConnection {
    func voiceKey(_ terminal: String, in scope: Context, enqueued: @escaping @Sendable () -> Void) async throws {
        let seq = nextInputSequence()
        try await orderedInput(terminal, in: scope) { client in
            let params = ThyraRPC.TerminalKeyParams(seq: seq, keys: [.init(key: .f, fn: 12, mods: 0)], terminal_id: terminal)
            let reply = try client.begin(.terminalKey, params, in: scope, timeout: client.inputTimeout)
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
        lane.open = nil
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
