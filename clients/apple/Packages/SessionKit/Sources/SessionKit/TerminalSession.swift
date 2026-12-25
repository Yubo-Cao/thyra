import Foundation

/// The size of a terminal grid in cells (and, when known, pixels).
public struct TerminalSize: Equatable, Hashable, Sendable, Codable {
    public var columns: Int
    public var rows: Int
    public var pixelWidth: Int
    public var pixelHeight: Int

    public init(columns: Int, rows: Int, pixelWidth: Int = 0, pixelHeight: Int = 0) {
        self.columns = columns
        self.rows = rows
        self.pixelWidth = pixelWidth
        self.pixelHeight = pixelHeight
    }

    public static let `default` = TerminalSize(columns: 80, rows: 24)
}

/// A wheel is routed according to the active application's terminal modes.
/// An explicit history gesture always browses scrollback.
public enum TerminalScrollTarget: Equatable, Sendable {
    case wheel(column: Int, row: Int)
    case history
}

public struct TerminalScrollPosition: Equatable, Sendable {
    public let top: Int
    public let maximum: Int

    public init(top: Int, maximum: Int) {
        self.maximum = max(0, maximum)
        self.top = min(max(0, top), self.maximum)
    }
}

/// What a session emits. Every backend ends up as a VT byte stream for the local terminal engine:
/// SSH and the local shell produce bytes directly; Thyra frames are converted to repaint sequences
/// (see the Windows client's `TerminalFrameAssembler`).
public enum SessionEvent: Sendable, Equatable {
    case output(Data)
    /// Earlier output includes the effects of input through this sequence.
    case inputEcho(Int)
    /// Throw away the local screen and scrollback before the next output (a full repaint follows).
    case reset
    /// Follows the output that moved the viewport. Nil drops a stale position.
    case scrollPosition(TerminalScrollPosition?)
    case title(String)
    /// A status line for the UI ("Connecting...", "Reconnecting in 2 s"). nil clears it.
    case status(String?)
    case bell
    /// A herdr agent state change for this pane (idle, working, blocked, done...), free-form.
    case agentState(String)
    case exited(code: Int32?, reason: String?)
}

/// A semantic key, delivered to backends that encode keys themselves (Thyra's `terminal.key`),
/// so chords like Ctrl+/ survive. Byte backends receive `KeyEncoder` output instead.
public struct TerminalKey: Equatable, Hashable, Sendable, Codable {
    public struct Modifiers: OptionSet, Hashable, Sendable, Codable {
        public let rawValue: UInt8
        public init(rawValue: UInt8) { self.rawValue = rawValue }
        public static let shift = Self(rawValue: 1 << 0)
        public static let control = Self(rawValue: 1 << 1)
        public static let option = Self(rawValue: 1 << 2)
        public static let command = Self(rawValue: 1 << 3)
    }

    /// DOM-style key value: "a", "/", "Enter", "ArrowUp", "F5", "Escape", "Tab", "Backspace".
    public var key: String
    /// DOM-style physical code when known ("KeyA", "Slash"), else nil.
    public var code: String?
    public var modifiers: Modifiers

    public init(key: String, code: String? = nil, modifiers: Modifiers = []) {
        self.key = key
        self.code = code
        self.modifiers = modifiers
    }
}

/// One live terminal backend: an SSH shell, a herdr pane through Thyra, or the local shell.
/// Implementations are actors or otherwise thread-safe. The UI owns exactly one engine per session.
public protocol TerminalSession: AnyObject, Sendable {
    /// Stable identifier for restoration and window routing.
    var id: UUID { get }
    var descriptor: SessionDescriptor { get }
    /// Events in order. The stream finishes after `.exited`.
    var events: AsyncStream<SessionEvent> { get }
    /// Whether the backend wants semantic keys (`send(key:)`) rather than encoded bytes.
    var prefersSemanticKeys: Bool { get }
    /// Whether the engine keeps this pane's main-screen scrollback and scrolls it itself.
    /// Thyra panes on herdr-core stream raw output, so their history is local as for SSH.
    var keepsLocalHistory: Bool { get }
    /// Cache key scoped to this live terminal incarnation so independent SSH/local
    /// sessions never collide and replacement Thyra terminals switch cleanly.
    var scrollCacheKey: String { get }

    func start(size: TerminalSize) async throws
    /// Text typed or pasted, or bytes from the engine's own key encoder.
    func send(_ data: Data) async
    func send(key: TerminalKey) async
    /// Reserve a number before previewing an edit. Nil for unacknowledged transports.
    func nextInputSequence() -> Int?
    func send(_ data: Data, seq: Int?) async
    func send(key: TerminalKey, seq: Int?) async
    func resize(_ size: TerminalSize) async
    /// Scroll the remote's scrollback (Thyra panes); byte sessions ignore it and scroll locally.
    func scroll(lines: Int) async
    func scroll(lines: Int, target: TerminalScrollTarget) async
    func close() async
}

public extension TerminalSession {
    var prefersSemanticKeys: Bool { false }
    var keepsLocalHistory: Bool { false }
    var scrollCacheKey: String { "\(descriptor.kind.rawValue):\(id.uuidString)" }
    func nextInputSequence() -> Int? { nil }
    func send(_ data: Data, seq: Int?) async { await send(data) }
    func send(key: TerminalKey, seq: Int?) async { await send(key: key) }
    func send(key: TerminalKey) async { await send(Data(KeyEncoder.xterm(key).utf8)) }
    func scroll(lines: Int) async {}
    func scroll(lines: Int, target: TerminalScrollTarget) async { await scroll(lines: lines) }
}

/// Serializable description of what a session connects to; enough to reopen it.
public struct SessionDescriptor: Equatable, Hashable, Sendable, Codable {
    public enum Kind: String, Sendable, Codable, CaseIterable {
        case ssh, thyra, local
    }

    public var kind: Kind
    /// Profile identifier (SSH host profile or Thyra server profile), nil for local.
    public var profileID: UUID?
    /// Backend-specific target: Thyra terminal/pane id, SSH startup command, local cwd.
    public var target: String?
    public var title: String

    public init(kind: Kind, profileID: UUID? = nil, target: String? = nil, title: String) {
        self.kind = kind
        self.profileID = profileID
        self.target = target
        self.title = title
    }
}

/// Builds sessions of one kind. New backends (mosh, serial, a container runtime) register a provider;
/// the app never switches on `Kind` outside `SessionRegistry`.
public protocol SessionProvider: Sendable {
    var kind: SessionDescriptor.Kind { get }
    @MainActor func makeSession(for descriptor: SessionDescriptor) throws -> any TerminalSession
}

@MainActor
public final class SessionRegistry {
    public enum Failure: Error, Equatable { case noProvider(SessionDescriptor.Kind) }

    private var providers: [SessionDescriptor.Kind: any SessionProvider] = [:]

    public init() {}

    public func register(_ provider: any SessionProvider) {
        providers[provider.kind] = provider
    }

    public func makeSession(for descriptor: SessionDescriptor) throws -> any TerminalSession {
        guard let provider = providers[descriptor.kind] else { throw Failure.noProvider(descriptor.kind) }
        return try provider.makeSession(for: descriptor)
    }
}
