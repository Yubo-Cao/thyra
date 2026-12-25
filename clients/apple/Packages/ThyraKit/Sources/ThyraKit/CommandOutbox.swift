import Foundation
import Observation

public struct OutboxEntry: Identifiable, Sendable, Equatable {
    public enum State: Sendable, Equatable {
        case queued
        case sending(startedAt: Date)
        case delivered
        case failed(String)
        case partial
    }

    public enum DeliveryKind: String, Sendable, Equatable {
        case textLine, paste, rawData
    }

    public let id: UUID
    public let text: String
    public let kind: DeliveryKind
    public let createdAt: Date
    public var state: State
    public var attempt: Int
}

enum DeliveryRetry {
    static let delays: [Duration] = [.milliseconds(1500), .seconds(3), .seconds(6)]

    static func isTransient(_ error: any Error) -> Bool {
        if let failure = error as? ThyraClient.Failure {
            return failure == .disconnected || failure == .timedOut
        }
        if let voice = error as? VoiceError { return voice.retryable }
        if let url = error as? URLError {
            switch url.code {
            case .timedOut, .cannotFindHost, .cannotConnectToHost, .networkConnectionLost,
                 .dnsLookupFailed, .notConnectedToInternet, .dataNotAllowed, .internationalRoamingOff:
                return true
            default: return false
            }
        }
        return !(error is ThyraRPC.RpcError || error is CancellationError || error is DecodingError)
    }
}

/// Keep ownership of a prompt independent of the socket. A failed head must be
/// resolved before subsequent commands can run against a possibly different shell state.
@MainActor @Observable
public final class CommandOutbox {
    public private(set) var entries: [OutboxEntry] = []
    // A queued paste echoes when delivery starts, possibly long after Send.
    @ObservationIgnored public private(set) var lastAttempt: ContinuousClock.Instant?
    public var pendingCount: Int { entries.count { $0.state != .delivered } }

    private let deliver: @Sendable (OutboxEntry) async throws -> Void
    @ObservationIgnored private var worker: Task<Void, Never>?
    @ObservationIgnored private var backoff: Task<Void, Never>?
    @ObservationIgnored private var recoverable: UUID?
    @ObservationIgnored private var cancelling: UUID?

    public init(deliver: @escaping @Sendable (OutboxEntry) async throws -> Void) {
        self.deliver = deliver
    }

    @discardableResult
    public func enqueue(_ text: String, kind: OutboxEntry.DeliveryKind = .textLine) -> OutboxEntry {
        let item = OutboxEntry(id: UUID(), text: text, kind: kind, createdAt: Date(), state: .queued, attempt: 0)
        entries.append(item)
        drain()
        return item
    }

    public func retry(_ id: UUID) {
        guard let i = entries.firstIndex(where: { $0.id == id }) else { return }
        switch entries[i].state {
        case .failed, .queued:
            if recoverable == id { stopWaiting() }
            entries[i].attempt = 0
            entries[i].state = .queued
            drain()
        case .sending, .partial, .delivered: break
        }
    }

    public func cancel(_ id: UUID) {
        guard let i = entries.firstIndex(where: { $0.id == id }) else { return }
        if recoverable == id { stopWaiting() }
        if case .sending = entries[i].state {
            // Keep the entry blocking subsequent queued commands until the
            // active worker finishes and reports whether text already landed.
            cancelling = id
            worker?.cancel()
            return
        }
        entries.remove(at: i)
        drain()
    }

    public func takeForEdit(_ id: UUID) -> String? {
        guard let entry = entries.first(where: { $0.id == id }) else { return nil }
        switch entry.state {
        case .queued, .failed:
            cancel(id)
            return entry.text
        case .sending, .partial, .delivered: return nil
        }
    }

    public func clearDelivered() { entries.removeAll { $0.state == .delivered } }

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
              let i = entries.firstIndex(where: { $0.state != .delivered }), entries[i].state == .queued else { return }
        let id = entries[i].id
        worker = Task { [weak self, deliver] in
            guard let item = self?.start(id) else {
                self?.finished(id, error: nil)
                return
            }
            do {
                try await deliver(item)
                self?.finished(id, error: nil)
            } catch { self?.finished(id, error: error) }
        }
    }

    private func start(_ id: UUID) -> OutboxEntry? {
        guard let i = entries.firstIndex(where: { $0.id == id }) else { return nil }
        entries[i].attempt += 1
        lastAttempt = .now
        entries[i].state = .sending(startedAt: Date())
        return entries[i]
    }

    private func finished(_ id: UUID, error: (any Error)?) {
        let wasCancelled = cancelling == id
        if wasCancelled { cancelling = nil }
        worker = nil
        defer { drain() }
        guard let i = entries.firstIndex(where: { $0.id == id }) else { return }
        guard let error else {
            entries[i].state = .delivered
            if i >= 4 { entries.removeFirst(i - 3) }
            return
        }
        if error is PartialSubmission {
            // Text may already be in the terminal; keep blocking queued prompts
            // even if cancel() was pressed mid-flight.
            entries[i].state = .partial
            return
        }
        if wasCancelled {
            entries.remove(at: i)
            return
        }
        let attempt = entries[i].attempt
        if DeliveryRetry.isTransient(error) {
            recoverable = id
            if attempt <= DeliveryRetry.delays.count {
                entries[i].state = .queued
                backoff = Task { [weak self] in
                    do { try await Task.sleep(for: DeliveryRetry.delays[attempt - 1]) } catch { return }
                    self?.backoff = nil
                    self?.recoverable = nil
                    self?.drain()
                }
                return
            }
        }
        entries[i].state = .failed(error.localizedDescription)
    }
}
