import Foundation

/// A saved SSH destination. Secrets never live here: passwords and private keys are in the Keychain,
/// referenced by `keyID`.
public struct SSHHostProfile: Identifiable, Equatable, Hashable, Sendable, Codable {
    public enum Auth: Equatable, Hashable, Sendable, Codable {
        /// A key from `KeyStore` (generated on device or imported).
        case key(id: String)
        /// Password kept in the Keychain under the profile id; asked for if missing.
        case password
        /// Try keys, then password, then keyboard-interactive.
        case automatic
    }

    public var id: UUID
    public var name: String
    public var host: String
    public var port: Int
    public var user: String
    public var auth: Auth
    /// Run instead of a login shell, e.g. "herdr" or "tmux new -A -s main".
    public var startupCommand: String?
    /// Hop through another profile (ProxyJump).
    public var jumpHostID: UUID?
    public var localForwards: [PortForward]
    public var environment: [String: String]
    /// Remote command that serves VS Code in a browser; nil uses `VSCodeLaunch.defaultCommand`.
    public var vscodeCommand: String?

    public init(
        id: UUID = UUID(), name: String, host: String, port: Int = 22, user: String, auth: Auth = .automatic,
        startupCommand: String? = nil, jumpHostID: UUID? = nil, localForwards: [PortForward] = [],
        environment: [String: String] = [:], vscodeCommand: String? = nil
    ) {
        self.id = id
        self.name = name
        self.host = host
        self.port = port
        self.user = user
        self.auth = auth
        self.startupCommand = startupCommand
        self.jumpHostID = jumpHostID
        self.localForwards = localForwards
        self.environment = environment
        self.vscodeCommand = vscodeCommand
    }
}

/// `ssh -L localPort:remoteHost:remotePort`.
public struct PortForward: Equatable, Hashable, Sendable, Codable {
    public var localPort: Int
    public var remoteHost: String
    public var remotePort: Int

    public init(localPort: Int, remoteHost: String = "127.0.0.1", remotePort: Int) {
        self.localPort = localPort
        self.remoteHost = remoteHost
        self.remotePort = remotePort
    }
}

/// A Thyra server (the herdr bridge) reached over HTTPS + WebSocket.
public struct ThyraServerProfile: Identifiable, Equatable, Hashable, Sendable, Codable {
    public var id: UUID
    public var name: String
    /// HTTP(S) origin, e.g. https://thyra.yubo.fun
    public var origin: URL
    /// Optional `name=value` session cookie for servers that require one (same as the Windows client).
    /// Stored in the Keychain by the app; this flag only says one is expected.
    public var usesAuthCookie: Bool

    public init(id: UUID = UUID(), name: String, origin: URL, usesAuthCookie: Bool = false) {
        self.id = id
        self.name = name
        self.origin = origin
        self.usesAuthCookie = usesAuthCookie
    }
}

public enum VSCodeLaunch {
    /// Started on the remote over SSH, then reached through a local forward of `port`.
    public static func defaultCommand(port: Int) -> String {
        "code serve-web --host 127.0.0.1 --port \(port) --without-connection-token --accept-server-license-terms"
    }
}
