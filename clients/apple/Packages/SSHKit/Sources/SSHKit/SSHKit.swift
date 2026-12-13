import Foundation
import SessionKit

/// Where SSH providers look up profiles and secrets. The app implements it over settings.json + Keychain.
public protocol SSHProfileSource: Sendable {
    func profile(id: UUID) async -> SSHHostProfile?
    /// Ask for a password, passphrase or keyboard-interactive answer. Return nil to cancel the login.
    /// Interactive prompts arrive in server order. An empty string is a valid answer.
    func prompt(_ request: SSHPrompt) async -> String?
    /// First connection or changed key. Return true to trust (and remember) the key.
    func confirmHostKey(_ request: HostKeyConfirmation) async -> Bool
}

public struct SSHPrompt: Sendable, Equatable {
    public var profileName: String
    public var message: String
    public var isSecret: Bool
    public init(profileName: String, message: String, isSecret: Bool) {
        self.profileName = profileName
        self.message = message
        self.isSecret = isSecret
    }
}

public struct HostKeyConfirmation: Sendable, Equatable {
    public var host: String
    public var port: Int
    public var keyType: String
    public var fingerprintSHA256: String
    /// The previously trusted fingerprint when the key changed.
    public var previousFingerprint: String?
    public init(host: String, port: Int, keyType: String, fingerprintSHA256: String, previousFingerprint: String? = nil)
    {
        self.host = host
        self.port = port
        self.keyType = keyType
        self.fingerprintSHA256 = fingerprintSHA256
        self.previousFingerprint = previousFingerprint
    }
}

/// Builds SSH sessions using the same credential and trust stores as tunnels and SFTP.
/// Automatic authentication tries stored keys, then keyboard-interactive, then password as the server permits.
public struct SSHSessionProvider: SessionProvider {
    public let kind = SessionDescriptor.Kind.ssh
    public let source: any SSHProfileSource
    public let keys: KeyStore
    public let knownHosts: KnownHosts
    public init(source: any SSHProfileSource) { self.init(source: source, keys: .shared, knownHosts: .shared) }
    public init(source: any SSHProfileSource, keys: KeyStore, knownHosts: KnownHosts) {
        self.source = source
        self.keys = keys
        self.knownHosts = knownHosts
    }

    @MainActor public func makeSession(for descriptor: SessionDescriptor) throws -> any TerminalSession {
        guard descriptor.kind == .ssh, descriptor.profileID != nil else { throw SSHError.unknownProfile }
        return SSHShellSession(descriptor: descriptor, source: source, keys: keys, knownHosts: knownHosts)
    }
}
