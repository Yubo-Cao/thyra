import Foundation
import OSLog
import SessionKit

/// A terminal exit code is not a WebSocket close code. The latter is
/// available only at the transport layer, never on SessionEvent.exited.
struct SessionExit {
    let message: String
    let category: String
    let side: String
    let code: Int32?

    init(kind: SessionDescriptor.Kind, code: Int32?, reason: String?) {
        self.code = code
        let reason = reason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        // A bridge may put arbitrary error text in terminal_closed.reason.
        // Keep the log vocabulary closed, even for locally generated errors.
        switch (kind, reason) {
        case (.thyra, "terminal_gone"):
            (message, category, side) = ("The pane was closed", "terminal_gone", "server")
        case (.thyra, "terminal_replaced"):
            (message, category, side) = ("The terminal was replaced", "terminal_replaced", "server")
        case (.thyra, "terminal_configuration_changed"):
            (message, category, side) = ("The terminal configuration changed", "terminal_configuration_changed", "server")
        case (.thyra, "stream_closed"):
            (message, category, side) = ("The server closed the terminal stream", "stream_closed", "server")
        case (.thyra, _) where reason.contains("taken over"):
            (message, category, side) = ("Another client took over the terminal stream", "taken_over", "server")
        default:
            side = kind == .local ? "local" : "unknown"
            category = reason.isEmpty ? (code == nil ? "unspecified" : "process_exit") : "other"
            message = !reason.isEmpty ? reason : code.map { "Exit code \($0)" } ?? "Session closed without a reason"
        }
    }

    func log() {
        let logger = Logger(subsystem: "fun.yubo.thyra", category: "terminal")
        let status = code.map(String.init) ?? "none"
        logger.notice("session.exited side=\(side, privacy: .public) reason=\(category, privacy: .public) exitCode=\(status, privacy: .public)")
    }
}
