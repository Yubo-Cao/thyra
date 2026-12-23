import CryptoKit
import Foundation
import Observation

/// One copy per principal and terminal instance across all windows sharing
/// the socket. A pane move changes the RPC address, not the recovery file.
@MainActor @Observable public final class PromptDraftSync {
    private static let copies = NSMapTable<NSURL, PromptDraftSync>.strongToWeakObjects()
    private static let clientID = UUID().uuidString
    private let file: URL
    private var state: DraftMerge
    @ObservationIgnored private var route: Route?
    @ObservationIgnored private var timer: Task<Void, Never>?
    @ObservationIgnored private var lease = 0
    @ObservationIgnored private var writing = false
    @ObservationIgnored private var flushRequested = false

    public var content: DraftContent { state.content }
    public var composing: Bool {
        get { state.composing }
        set {
            guard state.composing != newValue else { return }
            state.composing = newValue
            if !newValue { schedule() }
        }
    }

    struct Route {
        let connection: ThyraConnection
        let scope: ThyraConnection.Context
        let workspace: String
        let target: ThyraRPC.DraftTarget
        let file: URL

        init(connection: ThyraConnection, scope: ThyraConnection.Context, profile: UUID,
             owner: String, workspace: String, target: ThyraRPC.DraftTarget, directory: URL) {
            self.connection = connection
            self.scope = scope
            self.workspace = workspace
            self.target = target
            let parts = [profile.uuidString, scope.id, owner, target.terminal_id,
                         String(target.terminal_created_ms), target.kind.rawValue]
            let key = parts.map { "\($0.utf8.count):\($0)" }.joined()
            let name = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
            file = directory.appending(component: name)
        }

        func matches(_ reply: ThyraRPC.PromptDraft) -> Bool {
            reply.kind == .terminal && reply.pane_id == target.pane_id &&
                reply.terminal_id == target.terminal_id && reply.terminal_created_ms == target.terminal_created_ms
        }
    }

    nonisolated static func owner(_ hello: ThyraRPC.BridgeHello?) -> String? {
        guard hello?.capabilities.prompt_drafts == true, let principal = hello?.principal else { return nil }
        if principal.kind == .local { return "local" }
        if principal.kind == .user, let id = principal.user?.id, !id.isEmpty { return "user:" + id }
        return nil
    }

    static func open(_ route: Route) -> PromptDraftSync {
        let copy = copies.object(forKey: route.file as NSURL) ?? PromptDraftSync(file: route.file)
        copies.setObject(copy, forKey: route.file as NSURL)
        copy.connect(route)
        return copy
    }

    private static var now: Int { Int(Date().timeIntervalSince1970 * 1000) }

    init(file: URL) {
        self.file = file
        if let data = try? Data(contentsOf: file),
           let saved = try? JSONDecoder().decode(DraftMerge.Pending.self, from: data) {
            state = DraftMerge(restoring: saved)
        } else {
            state = DraftMerge()
        }
    }

    // Commit before returning to the input loop, even for a pending clear.
    // The empty replacement contains no sent text or image paths.
    private func mirror() {
        guard let pending = state.pending else {
            try? FileManager.default.removeItem(at: file)
            return
        }
        do {
            var directory = file.deletingLastPathComponent()
            if !FileManager.default.fileExists(atPath: directory.path) {
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                var attributes = URLResourceValues()
                attributes.isExcludedFromBackup = true
                try? directory.setResourceValues(attributes)
            }
            try JSONEncoder().encode(pending).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            // Keep the in-memory edit and still try the bridge.
        }
    }

    public func edit(_ content: DraftContent) {
        state.edit(content, now: Self.now)
        mirror()
        schedule()
    }

    private func schedule() {
        timer?.cancel()
        guard state.pending != nil, !composing else { return }
        timer = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
            self?.flush()
        }
    }

    private func current(_ candidate: Route) -> Bool {
        route?.scope == candidate.scope && route?.target.pane_id == candidate.target.pane_id
    }

    private func connect(_ next: Route) {
        guard !current(next) else { route = next; return }
        timer?.cancel()
        route = next
        lease += 1
        let expected = lease
        writing = false
        flushRequested = false
        let edit = state.editNumber, revision = state.revision
        Task { [weak self] in
            guard let reply = try? await next.connection.call(.draftGet, next.target,
                as: ThyraRPC.PromptDraft.self, in: next.scope),
                let self, lease == expected, next.matches(reply),
                state.editNumber == edit, state.revision == revision else { return }
            state.load(reply)
            mirror()
            if !composing { flush() }
        }
    }

    func receive(_ event: ThyraRPC.DraftChangedEvent, in scope: ThyraConnection.Context) {
        guard let route, route.scope == scope, event.kind == .terminal,
              event.pane_id == route.target.pane_id, event.terminal_id == route.target.terminal_id,
              event.terminal_created_ms == route.target.terminal_created_ms else { return }
        let revision = state.revision
        state.receive(event, clientID: Self.clientID, now: Self.now)
        if state.revision != revision {
            mirror()
            schedule()
        }
    }

    /// Serialize writes so a delayed save cannot resurrect a submitted prompt.
    public func flush() {
        timer?.cancel()
        guard let route, state.pending != nil else { return }
        if writing { flushRequested = true; return }
        writing = true
        let edit = state.editNumber, expected = lease
        let params = ThyraRPC.DraftSetParams(text: content.text, images: content.images, client_id: Self.clientID,
            pane_id: route.target.pane_id, terminal_id: route.target.terminal_id,
            terminal_created_ms: route.target.terminal_created_ms, kind: .terminal)
        Task {
            let reply = try? await route.connection.call(.draftSet, params, as: ThyraRPC.PromptDraft.self, in: route.scope)
            guard lease == expected else { return }
            writing = false
            if let reply, route.matches(reply) {
                state.acknowledge(reply, edit: edit)
                mirror()
            }
            if flushRequested {
                flushRequested = false
                flush()
            }
        }
    }
}

extension PromptDraftSync {
    // Only the HTTP upload route records ownership for cross-device previews.
    public func uploadImage(_ data: Data) async throws -> String {
        guard let route else { throw ThyraClient.Failure.disconnected }
        var request = try await route.connection.draftImageRequest(in: route.scope)
        let ext = data.starts(with: [0xff, 0xd8]) ? "jpeg" : "png"
        request.httpMethod = "POST"
        request.setValue(ext, forHTTPHeaderField: "x-image-ext")
        request.setValue("image/" + ext, forHTTPHeaderField: "Content-Type")
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let (body, response) = try await session.upload(for: request, from: data, delegate: DownloadPolicy())
        guard (response as? HTTPURLResponse)?.statusCode == 200, current(route),
              try await route.connection.context() == route.scope,
              let image = try? JSONDecoder().decode(ThyraRPC.PaneAttachImageResult.self, from: body),
              image.path.hasPrefix("/"), image.path.rangeOfCharacter(from: .controlCharacters) == nil else {
            throw ThyraClient.Failure.unexpectedResponse
        }
        return image.path
    }

    public func previewImage(_ path: String) async throws -> Data {
        guard let route, content.images.contains(where: { $0.path == path }) else { throw ThyraClient.Failure.disconnected }
        let request = try await route.connection.draftImageRequest(path: path, workspace: route.workspace,
            pane: route.target.pane_id, in: route.scope)
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let (file, response) = try await session.download(for: request, delegate: DownloadPolicy())
        defer { try? FileManager.default.removeItem(at: file) }
        guard (response as? HTTPURLResponse)?.statusCode == 200, current(route),
              try await route.connection.context() == route.scope,
              let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= 25 * 1024 * 1024
        else { throw ThyraClient.Failure.unexpectedResponse }
        return try Data(contentsOf: file, options: .mappedIfSafe)
    }
}
