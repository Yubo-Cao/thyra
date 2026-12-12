import Foundation
import OSLog
import SessionKit

/// Only app-defined operations and server-independent error descriptions are
/// safe to forward. Never serialize userInfo, RPC messages, or socket close text.
public struct ThyraDiagnostic: Sendable {
    public let name: StaticString
    public let reason: StaticString
    public let failure: Failure?
    public let delay: Duration?
    public let size: TerminalSize?
    public let closeCode: Int?

    public struct Failure: Sendable {
        public let domain: String
        public let code: Int
        public let description: String

        public init(_ error: any Error) {
            let ns = error as NSError
            domain = ns.domain
            code = ns.code
            switch error {
            case let known as ThyraClient.Failure: description = known.localizedDescription
            case let rpc as ThyraRPC.RpcError:
                switch rpc.message {
                case "no terminal attached": description = "No terminal attached"
                case "connection changed during request": description = "Runtime changed during request"
                default: description = "The bridge rejected the request"
                }
            case is DecodingError: description = "Unsupported bridge reply"
            case is CancellationError: description = "Cancelled"
            case TailnetSignIn.Failure.rejected(let status): description = "Sign-in HTTP \(status)"
            default:
                // Reconstruct without any failing URLs, filenames or peer-supplied strings.
                description = NSError(domain: ns.domain, code: ns.code).localizedDescription
            }
        }
    }

    init(_ name: StaticString, _ reason: StaticString, error: (any Error)? = nil,
         delay: Duration? = nil, size: TerminalSize? = nil, closeCode: Int? = nil) {
        self.name = name
        self.reason = reason
        failure = error.map(Failure.init)
        self.delay = delay
        self.size = size
        self.closeCode = closeCode
    }

    static func exitReason(_ reason: String?) -> StaticString {
        switch reason {
        case "terminal_gone": "terminal_gone"
        case "terminal_replaced": "terminal_replaced"
        case "terminal_configuration_changed": "terminal_configuration_changed"
        case "stream_closed": "stream_closed"
        case let text? where text.contains("taken over"): "taken_over"
        default: "server closed terminal"
        }
    }
}


/// No response bodies, session IDs, URLs, terminal contents or arbitrary RPC
/// error strings cross into the unified log or the sidebar.
enum BridgeDiagnostics {
    private static let logger = Logger(subsystem: "fun.yubo.thyra", category: "bridge")

    static func report(_ error: any Error, operation: String) -> String {
        let failure = error as NSError
        var detail = "\(operation) \(String(describing: type(of: error))) \(failure.domain) \(failure.code)"
        let message: String
        switch error {
        case let decoding as DecodingError:
            detail += " " + path(decoding)
            message = "This server sent an unsupported reply. Check the Thyra version."
        case TailnetSignIn.Failure.signInRequired:
            message = "Sign-in required. Check the server's session cookie."
        case TailnetSignIn.Failure.rejected(let status):
            detail += " HTTP \(status)"
            message = status == 429 ? "Too many sign-in attempts. Wait a minute and retry."
                : "Tailnet sign-in failed. Connect to Tailscale and retry."
        case TailnetSignIn.Failure.invalidReply:
            message = "The server could not complete tailnet sign-in."
        case let known as ThyraClient.Failure:
            message = known.errorDescription ?? "The connection closed."
        case let network as URLError:
            switch network.code {
            case .timedOut: message = "The server took too long to respond."
            case .notConnectedToInternet: message = "This device is offline."
            case .serverCertificateUntrusted, .serverCertificateHasBadDate, .secureConnectionFailed:
                message = "Could not verify the server's secure connection."
            case .badServerResponse, .userAuthenticationRequired:
                message = "The server refused the connection. Check your sign-in."
            default: message = "Can't reach the server. Check your network and Tailscale."
            }
        case is ThyraRPC.RpcError:
            message = "The server could not load the workspace list. Check herdr and your access."
        default:
            message = "Could not connect. Check your network and server settings."
        }
        let description = ThyraDiagnostic.Failure(error).description
        logger.error("\(detail, privacy: .public) \(description, privacy: .public)")
        return message
    }

    private static func path(_ error: DecodingError) -> String {
        let context: DecodingError.Context
        switch error {
        case .keyNotFound(let key, let c): return "missing " + (c.codingPath + [key]).map(\.stringValue).joined(separator: ".")
        case .dataCorrupted(let c), .typeMismatch(_, let c), .valueNotFound(_, let c): context = c
        @unknown default: return "unknown"
        }
        return context.codingPath.map(\.stringValue).joined(separator: ".")
    }
}
