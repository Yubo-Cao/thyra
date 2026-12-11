import Foundation
import SessionKit

/// Where SSH providers look up profiles and secrets. The app implements it over settings.json + Keychain.
public protocol SSHProfileSource: Sendable {
    func profile(id: UUID) async -> SSHHostProfile?
    /// Ask the user (password, passphrase, keyboard-interactive prompt). nil = cancelled.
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
    public init(host: String, port: Int, keyType: String, fingerprintSHA256: String, previousFingerprint: String? = nil) {
        self.host = host
        self.port = port
        self.keyType = keyType
        self.fingerprintSHA256 = fingerprintSHA256
        self.previousFingerprint = previousFingerprint
    }
}

/// Builds `ssh` sessions. TODO(SSHKit agent): implement.
public struct SSHSessionProvider: SessionProvider {
    public let kind = SessionDescriptor.Kind.ssh
    public let source: any SSHProfileSource
    public init(source: any SSHProfileSource) { self.source = source }

    @MainActor public func makeSession(for descriptor: SessionDescriptor) throws -> any TerminalSession {
        throw SSHError.notImplemented
    }
}

public enum SSHError: Error, Equatable, Sendable {
    case notImplemented
    case unknownProfile
    case authenticationFailed(String)
    case hostKeyRejected
    case disconnected(String)
}

/// Port forwards and VS Code for one host, independent of any terminal. TODO(SSHKit agent): implement.
public actor SSHTunnels {
    public init(source: any SSHProfileSource) {}
    /// Starts `ssh -L` for the forward; returns the bound local port.
    public func start(_ forward: PortForward, profileID: UUID) async throws -> Int { throw SSHError.notImplemented }
    public func stop(localPort: Int) async {}
    /// Runs the profile's VS Code command (or the default) on the remote if nothing listens yet, forwards
    /// its port, waits until it answers HTTP, and returns the local URL.
    public func openVSCode(profileID: UUID) async throws -> URL { throw SSHError.notImplemented }
    public func activeForwards() async -> [(profileID: UUID, forward: PortForward)] { [] }
}
