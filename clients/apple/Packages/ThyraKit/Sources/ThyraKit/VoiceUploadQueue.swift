import Foundation
import Observation

/// Serial delivery preserves spoken order. Retain PCM, not the authenticated
/// voice client, so an upload closure can acquire a fresh client on every try.
@MainActor @Observable
public final class VoiceUploadQueue {
    public struct Entry: Identifiable, Sendable, Equatable {
        public enum State: Sendable, Equatable {
            case uploading(bytes: Int)
            case transcribing
            case completed(String)
            case failed(String)
        }
        public let id: UUID
        public fileprivate(set) var state: State
        public fileprivate(set) var attempt: Int
    }

    public private(set) var entries: [Entry] = []
    @ObservationIgnored public var onTranscript: (@MainActor (String) -> Void)?
    private let upload: @Sendable (Data) async throws -> String
    @ObservationIgnored private var recordings: [UUID: Data] = [:]
    @ObservationIgnored private var worker: Task<Void, Never>?
    @ObservationIgnored private var backoff: Task<Void, Never>?
    @ObservationIgnored private var active: UUID?
    @ObservationIgnored private var recoverable: UUID?

    public init(upload: @escaping @Sendable (Data) async throws -> String) {
        self.upload = upload
    }

    @discardableResult
    public func enqueue(pcm: Data) -> Entry {
        let entry = Entry(id: UUID(), state: .uploading(bytes: pcm.count), attempt: 0)
        recordings[entry.id] = pcm
        entries.append(entry)
        drain()
        return entry
    }

    public func retry(_ id: UUID) {
        guard active != id, let data = recordings[id], let i = entries.firstIndex(where: { $0.id == id }) else { return }
        if recoverable == id { stopWaiting() }
        entries[i].state = .uploading(bytes: data.count)
        entries[i].attempt = 0
        drain()
    }

    public func discard(_ id: UUID) {
        if active == id { worker?.cancel() }
        if recoverable == id { stopWaiting() }
        recordings[id] = nil
        entries.removeAll { $0.id == id }
        drain()
    }

    public func connectionRecovered() {
        if let recoverable { retry(recoverable) }
        else { drain() }
    }

    private func stopWaiting() {
        backoff?.cancel()
        backoff = nil
        recoverable = nil
    }

    private func drain() {
        guard worker == nil, backoff == nil,
              let next = entries.first(where: { recordings[$0.id] != nil }),
              case .uploading = next.state, let pcm = recordings[next.id] else { return }
        let id = next.id
        active = id
        worker = Task { [weak self, upload] in
            defer {
                self?.active = nil
                self?.worker = nil
                self?.drain()
            }
            guard !Task.isCancelled, let index = self?.entries.firstIndex(where: { $0.id == id }) else { return }
            self?.entries[index].attempt += 1
            self?.entries[index].state = .transcribing
            do {
                let text = try await upload(pcm)
                guard !Task.isCancelled, let self, let i = entries.firstIndex(where: { $0.id == id }) else { return }
                recordings[id] = nil
                entries[i].state = .completed(text)
                if i >= 4 { entries.removeFirst(i - 3) }
                onTranscript?(text)
            } catch {
                guard !Task.isCancelled else { return }
                self?.failed(id, error: error)
            }
        }
    }

    private func failed(_ id: UUID, error: any Error) {
        guard let i = entries.firstIndex(where: { $0.id == id }), let pcm = recordings[id] else { return }
        entries[i].state = .failed(error.localizedDescription)
        guard DeliveryRetry.isTransient(error) else { return }
        recoverable = id
        let attempt = entries[i].attempt
        guard attempt <= DeliveryRetry.delays.count else { return }
        let count = pcm.count
        backoff = Task { [weak self] in
            do { try await Task.sleep(for: DeliveryRetry.delays[attempt - 1]) } catch { return }
            guard let self, let i = entries.firstIndex(where: { $0.id == id }) else { return }
            backoff = nil
            recoverable = nil
            entries[i].state = .uploading(bytes: count)
            drain()
        }
    }
}
