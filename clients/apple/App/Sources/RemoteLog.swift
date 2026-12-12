import Foundation
import SessionKit

struct RemoteLogEvent: Sendable {
    enum Level: String, Encodable { case info, warning, error, fault }
    let name: StaticString
    var date = Date.now
    var level = Level.info
    var session: UUID?
    var kind: SessionDescriptor.Kind?
    var code: Int?
    var duration: Duration?
}

/// Only literal event names and typed fields. Never pass terminal contents, targets,
/// exception reasons, or localized errors through the log pipeline.
enum Logger {
    static let events = AsyncStream.makeStream(of: RemoteLogEvent.self, bufferingPolicy: .bufferingNewest(256))

    static func log(_ name: StaticString, level: RemoteLogEvent.Level = .info, session: UUID? = nil,
        code: Int? = nil, duration: Duration? = nil) {
        events.continuation.yield(.init(name: name, level: level, session: session, code: code, duration: duration))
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
                code: (error as NSError).code, duration: start.duration(to: .now)))
            throw error
        }
    }

    static func receive(_ event: SessionEvent, session: UUID) {
        switch event {
        case .status(nil): log("session.connected", session: session)
        case .status(let status?):
            if status.hasPrefix("Reconnecting") || status == "Reconnect requested" {
                log("session.reconnecting", session: session)
            } else if status.hasPrefix("Connecting") {
                log("session.connecting", session: session)
            } else {
                log("session.status", level: .warning, session: session)
            }
        case .exited(let code, let reason):
            log("session.exited", level: reason == nil && code == 0 ? .info : .warning, session: session,
                code: code.map(Int.init))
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
    }

    func encode(_ event: RemoteLogEvent) throws -> Data {
        let record = Record(
            timestamp: event.date.ISO8601Format(.init(includingFractionalSeconds: true)),
            device: String(device.unicodeScalars.prefix(128)), build: String(build.prefix(64)),
            launch: launch, session: event.session ?? launch, kind: event.kind,
            level: event.level, event: String(String(describing: event.name).unicodeScalars.prefix(128)), code: event.code,
            duration_ms: event.duration.map { $0 / .milliseconds(1) })
        return try JSONEncoder().encode(record)
    }
}
