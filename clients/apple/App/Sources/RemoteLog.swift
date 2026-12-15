import Foundation
import SessionKit
import ThyraKit

struct RemoteLogEvent: Sendable {
    enum Level: String, Encodable { case info, warning, error, fault }
    let name: StaticString
    var date = Date.now
    var level = Level.info
    var session: UUID?
    var kind: SessionDescriptor.Kind?
    var code: Int?
    var duration: Duration?
    var reason: StaticString?
    var failure: ThyraDiagnostic.Failure?
    var retry: Duration?
    var grid: TerminalSize?
    var closeCode: Int?
    struct Stage: Encodable, Sendable {
        let tab: UUID
        let from: UUID?
        let to: UUID?
        let took: Bool?
        let focused: Bool?
        let resized: Bool?
    }
    struct Snip: Encodable, Sendable {
        enum Kind: String, Encodable, Sendable { case pdf, image, code }
        enum Action: String, Encodable, Sendable { case insert, copy, share }
        let kind: Kind
        let page: Int?
        let bytes: Int
        let action: Action
    }
    var snip: Snip?
    var stage: Stage?
    var pane: UUID?
}

/// Only literal event names and typed fields. Never pass terminal contents, targets,
/// exception reasons, or arbitrary localized error strings through the log pipeline.
enum Logger {
    static let events = AsyncStream.makeStream(of: RemoteLogEvent.self, bufferingPolicy: .bufferingNewest(256))

    static func log(_ name: StaticString, level: RemoteLogEvent.Level = .info, session: UUID? = nil,
        code: Int? = nil, duration: Duration? = nil, reason: StaticString? = nil) {
        events.continuation.yield(.init(name: name, level: level, session: session, code: code, duration: duration, reason: reason))
    }

    static func bridge(_ session: UUID, _ diagnostic: ThyraDiagnostic) {
        let level: RemoteLogEvent.Level = diagnostic.failure == nil
            && String(describing: diagnostic.name) != "session.status" ? .info : .warning
        events.continuation.yield(.init(name: diagnostic.name, level: level, session: session, kind: .thyra,
            code: diagnostic.failure?.code, reason: diagnostic.reason, failure: diagnostic.failure,
            retry: diagnostic.delay, grid: diagnostic.size, closeCode: diagnostic.closeCode))
    }

    static func start(_ backend: any TerminalSession, size: TerminalSize) async throws {
        let start = ContinuousClock.now
        let kind = backend.descriptor.kind
        events.continuation.yield(.init(name: "session.start", session: backend.id, kind: kind))
        do {
            try await backend.start(size: size)
            events.continuation.yield(.init(name: "session.ready", session: backend.id, kind: kind,
                duration: start.duration(to: .now)))
        } catch {
            events.continuation.yield(.init(name: "session.failed", level: .error, session: backend.id, kind: kind,
                code: (error as NSError).code, duration: start.duration(to: .now), reason: "startup",
                failure: .init(error)))
            throw error
        }
    }

    static func receive(_ event: SessionEvent, session: UUID) {
        switch event {
        case .status(nil): log("session.connected", session: session, reason: "ready")
        case .status(let status?):
            if status.hasPrefix("Reconnecting") || status == "Reconnect requested" {
                log("session.reconnecting", session: session, reason: status == "Reconnect requested" ? "manual" : "connection lost")
            } else if status.hasPrefix("Connecting") {
                log("session.connecting", session: session, reason: "start")
            } else {
                log("session.status", level: .warning, session: session,
                    reason: status.hasPrefix("Forward to ") ? "port forwarding failed" : "backend warning")
            }
        case .exited(let code, let reason):
            log("session.exited", level: reason == nil && code == 0 ? .info : .warning, session: session,
                code: code.map(Int.init), reason: reason == "terminal_gone" ? "terminal_gone" :
                    reason == "stream_closed" ? "stream_closed" : reason != nil ? "backend error" : code != nil ? "process exit" : "closed")
        default: break
        }
    }
}

struct RemoteLogContext: Sendable {
    let device: String
    let build: String
    let launch = UUID()

    private struct Record: Encodable {
        let id = UUID()
        let timestamp: String
        let device: String
        let build: String
        let launch: UUID
        let session: UUID
        let kind: SessionDescriptor.Kind?
        let level: RemoteLogEvent.Level
        let event: String
        let code: Int?
        let duration_ms: Double?
        let reason: String?
        let error_domain: String?
        let error_description: String?
        let retry_ms: Double?
        let columns: Int?
        let rows: Int?
        let websocket_close: Int?
        let snip: RemoteLogEvent.Snip?
        let stage: RemoteLogEvent.Stage?
        let pane: UUID?
    }

    func encode(_ event: RemoteLogEvent) throws -> Data {
        let record = Record(
            timestamp: event.date.ISO8601Format(.init(includingFractionalSeconds: true)),
            device: String(device.unicodeScalars.prefix(128)), build: String(build.prefix(64)),
            launch: launch, session: event.session ?? launch, kind: event.kind,
            level: event.level, event: String(String(describing: event.name).unicodeScalars.prefix(128)), code: event.code,
            duration_ms: event.duration.map { $0 / .milliseconds(1) },
            reason: event.reason.map { String(describing: $0) },
            error_domain: event.failure.map { String($0.domain.prefix(128)) },
            error_description: event.failure.map { String($0.description.prefix(256)) },
            retry_ms: event.retry.map { $0 / .milliseconds(1) }, columns: event.grid?.columns, rows: event.grid?.rows,
            websocket_close: event.closeCode, snip: event.snip, stage: event.stage, pane: event.pane)
        return try JSONEncoder().encode(record)
    }
}

/// Monotonic elapsed times are comparable across the UI, audio and transport tasks.
/// The collector adds a wall timestamp for correlation with server events.
struct MicTrace: Sendable {
    let session: UUID
    private let start = ContinuousClock.now

    // Use the same anonymous per-pane UUID as stage.activate, never a
    // remote target or a pane label.
    var target: RemoteLogEvent {
        .init(name: "mic.target", session: session, duration: start.duration(to: .now), pane: session)
    }

    func mark(_ event: StaticString) {
        Logger.log(event, session: session, duration: start.duration(to: .now))
    }
}
