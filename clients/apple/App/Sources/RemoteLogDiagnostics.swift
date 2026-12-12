import Foundation
import MetricKit
import OSLog

/// MetricKit supplies crash diagnostics out of process, including crashes where
/// in-process exception handling could not safely run. Never copy a reason or stack.
final class RemoteLogDiagnostics: NSObject, MXMetricManagerSubscriber, Sendable {
    private static let subscriber = RemoteLogDiagnostics()

    static func start() {
        MXMetricManager.shared.add(subscriber)
        guard let subsystem = Bundle.main.bundleIdentifier else { return }
        Task.detached(priority: .background) {
            UncaughtExceptionMarker.install()
            var since = Date.now
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(60)) } catch { break }
                let until = Date.now
                readLogs(subsystem: subsystem, from: max(since, until - 300), until: until)
                since = until
            }
        }
    }

    func didReceive(_ payloads: [MXDiagnosticPayload]) {
        for payload in payloads {
            for crash in payload.crashDiagnostics ?? [] {
                Logger.events.continuation.yield(.init(name: "app.crash", date: payload.timeStampEnd,
                    level: .fault, code: crash.signal?.intValue))
            }
        }
    }

    /// Filter in-process as well as in the predicate. OSLog messages can carry
    /// public interpolations, so retain only timestamp and severity.
    private static func readLogs(subsystem: String, from: Date, until: Date) {
        guard let store = try? OSLogStore(scope: .currentProcessIdentifier),
            let entries = try? store.getEntries(at: store.position(date: from),
                matching: NSPredicate(format: "subsystem == %@", subsystem))
        else { return }
        var remaining = 32
        for case let entry as OSLogEntryLog in entries where entry.subsystem == subsystem {
            guard entry.date >= from, entry.date < until else { continue }
            let level: RemoteLogEvent.Level = switch entry.level {
            case .fault: .fault
            case .error: .error
            default: .info
            }
            Logger.events.continuation.yield(.init(name: "os_log", date: entry.date, level: level,
                code: Int(entry.level.rawValue)))
            remaining -= 1
            if remaining == 0 { break }
        }
    }
}

/// Leave a one-byte marker for the next launch even if MetricKit is unavailable.
/// Open it ahead of time. Never inspect the exception or touch SQLite in a dying process.
private enum UncaughtExceptionMarker {
    private static let file = URL.cachesDirectory.appending(path: "thyra-uncaught")
    private static let descriptor = open(file.path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
    private static let previous = NSGetUncaughtExceptionHandler()

    static func install() {
        guard descriptor >= 0 else { return }
        var info = stat()
        if fstat(descriptor, &info) == 0, info.st_size > 0 {
            let date = Date(timeIntervalSince1970: TimeInterval(info.st_mtimespec.tv_sec))
            Logger.events.continuation.yield(.init(name: "app.uncaught", date: date, level: .fault))
            ftruncate(descriptor, 0)
        }
        _ = previous
        NSSetUncaughtExceptionHandler { exception in
            var marker: UInt8 = 1
            _ = pwrite(UncaughtExceptionMarker.descriptor, &marker, 1, 0)
            UncaughtExceptionMarker.previous?(exception)
        }
    }
}
