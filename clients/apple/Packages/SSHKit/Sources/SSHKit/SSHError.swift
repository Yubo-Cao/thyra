import Foundation

public enum SSHError: Error, Equatable, Sendable {
    case notImplemented
    case invalidKey
    case passphraseRequired
    case keychain(Int32)
    case unsupported(String)
    case configuration(String)
    case timeout(String)
    case requestFailed(String)
    case unknownProfile
    case authenticationFailed(String)
    case hostKeyRejected
    case disconnected(String)
}

extension SSHError: LocalizedError {
    public var errorDescription: String? {
        switch self {
        case .notImplemented: "SSH operation unavailable"
        case .unknownProfile: "The SSH profile could not be found."
        case .authenticationFailed(let message), .configuration(let message), .requestFailed(let message),
            .disconnected(let message):
            message
        case .hostKeyRejected: "The SSH host key was rejected."
        case .invalidKey: "Invalid SSH key or incorrect passphrase."
        case .passphraseRequired: "A passphrase is required to import this key."
        case .keychain(let status): "Keychain error \(status)"
        case .unsupported(let feature): "Unsupported \(feature)"
        case .timeout(let operation): "Timed out: \(operation)"
        }
    }
}
