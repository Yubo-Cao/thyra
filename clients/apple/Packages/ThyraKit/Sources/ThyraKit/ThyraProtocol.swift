import Foundation

public enum ThyraProtocol {
    /// Open-ended values in RPC payloads and advertised capabilities.
    public enum Value: Codable, Equatable, Sendable {
        case null, bool(Bool), number(Double), string(String), array([Value]), object([String: Value])

        public init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer()
            if value.decodeNil() { self = .null }
            else if let bool = try? value.decode(Bool.self) { self = .bool(bool) }
            else if let number = try? value.decode(Double.self) { self = .number(number) }
            else if let string = try? value.decode(String.self) { self = .string(string) }
            else if let array = try? value.decode([Value].self) { self = .array(array) }
            else { self = .object(try value.decode([String: Value].self)) }
        }

        public func encode(to encoder: any Encoder) throws {
            var value = encoder.singleValueContainer()
            switch self {
            case .null: try value.encodeNil()
            case .bool(let bool): try value.encode(bool)
            case .number(let number): try value.encode(number)
            case .string(let string): try value.encode(string)
            case .array(let array): try value.encode(array)
            case .object(let object): try value.encode(object)
            }
        }
    }

    public typealias Hello = ThyraRPC.BridgeHello
    public typealias Principal = ThyraRPC.BridgePrincipal
    public typealias RPCError = ThyraRPC.RpcError
    public typealias Push = ThyraRPC.ServerPush
    public typealias TerminalFrame = ThyraRPC.WireFrame
    public typealias ChangedRow = ThyraRPC.ChangedRow
    public typealias FrameAck = ThyraRPC.FrameAck
    public typealias Key = ThyraRPC.TerminalKey
    public typealias KeyInput = ThyraRPC.TerminalKeyParams
    typealias Attach = ThyraRPC.TerminalAttachParams

    /// A typed view of the generated request and notification envelopes for legacy clients.
    public struct Request<Params: Codable & Sendable>: Codable, Sendable {
        public let id: String?
        public let method: String
        public let params: Params
        public let connection_id: String?
        public let connection_generation: Int?

        public init(id: String?, method: String, params: Params, connectionID: String? = nil, generation: Int? = nil) {
            self.id = id
            self.method = method
            self.params = params
            connection_id = connectionID
            connection_generation = generation
        }

        public init(from decoder: any Decoder) throws {
            if let request = try? ThyraRPC.RpcRequest(from: decoder) {
                try self.init(id: request.id, method: request.method, params: convert(request.params ?? [:]),
                              connectionID: request.connection_id, generation: request.connection_generation)
            } else {
                let ack = try ThyraRPC.FrameAckNotification(from: decoder)
                try self.init(id: nil, method: ack.method, params: convert(ack.params),
                              connectionID: ack.connection_id, generation: ack.connection_generation)
            }
        }

        public func encode(to encoder: any Encoder) throws {
            if let id {
                try ThyraRPC.RpcRequest(id: id, method: method, params: convert(params), connection_id: connection_id,
                                        connection_generation: connection_generation).encode(to: encoder)
            } else {
                try ThyraRPC.FrameAckNotification(connection_id: connection_id, connection_generation: connection_generation,
                                                  method: method, params: convert(params)).encode(to: encoder)
            }
        }
    }

    public enum Response: Codable, Sendable {
        case success(ThyraRPC.RpcSuccess), failure(ThyraRPC.RpcFailure)

        public init(from decoder: any Decoder) throws {
            if let success = try? ThyraRPC.RpcSuccess(from: decoder) { self = .success(success) }
            else { self = .failure(try ThyraRPC.RpcFailure(from: decoder)) }
        }
        public func encode(to encoder: any Encoder) throws {
            switch self {
            case .success(let r): try r.encode(to: encoder)
            case .failure(let r): try r.encode(to: encoder)
            }
        }
        public var id: String { switch self { case .success(let r): r.id; case .failure(let r): r.id ?? "" } }
        public var result: Value? { if case .success(let r) = self { r.result } else { nil } }
        public var error: RPCError? { if case .failure(let r) = self { r.error } else { nil } }
        public var connection_id: String? { switch self { case .success(let r): r.connection_id; case .failure(let r): r.connection_id } }
        public var connection_generation: Int? { switch self { case .success(let r): r.connection_generation; case .failure(let r): r.connection_generation } }
    }
}

func convert<T: Decodable>(_ value: some Encodable, to: T.Type = T.self) throws -> T {
    try JSONDecoder().decode(T.self, from: JSONEncoder().encode(value))
}

extension ThyraRPC.RpcError: LocalizedError {
    public var errorDescription: String? { message }
}

extension ThyraRPC.BridgeHello {
    public func supports(_ name: String) -> Bool {
        let values = try? convert(capabilities, to: [String: Bool].self)
        return values?[name] == true
    }
}

extension ThyraRPC.FrameAck: Equatable {
    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.terminal_id == rhs.terminal_id && lhs.seq == rhs.seq && lhs.resync == rhs.resync
    }

    public init(terminalID: String, sequence: Int) { self.init(terminal_id: terminalID, seq: sequence) }
    public init(resyncTerminalID: String) { self.init(terminal_id: resyncTerminalID, resync: true) }
}

extension ThyraRPC.TerminalKey {
    public typealias Kind = ThyraRPC.TerminalKeyKind
    public typealias Name = ThyraRPC.TerminalKeyName
}

extension ThyraRPC.TerminalKeyName {
    public static let escape = Self.esc
    public static let character = Self.char
    public static let function = Self.f
}

extension ThyraRPC.TerminalKeyParams {
    public init(terminalID: String, keys: [ThyraRPC.TerminalKey]) { self.init(keys: keys, terminal_id: terminalID) }
}

extension ThyraRPC.HerdrEventMsg {
    /// Older Herdr versions used layout_updated and similar names. Only the family separator changes.
    var name: String {
        guard !event.contains("."), let separator = event.firstIndex(of: "_") else { return event }
        return String(event[..<separator]) + "." + event[event.index(after: separator)...]
    }
}

extension ThyraRPC.ServerPush {
    public var event: String? { if case .herdrEventMsg(let e) = self { e.event } else { nil } }
    public var data: ThyraProtocol.Value? { if case .herdrEventMsg(let e) = self { .object(e.data) } else { nil } }
    public var terminal: ThyraRPC.WireFrame? { if case .frameMessage(let m) = self { m.terminal } else { nil } }
    var scope: ThyraRPC.Scope? {
        switch self {
        case .herdrEventMsg(let m): .init(connection_id: m.connection_id, connection_generation: m.connection_generation)
        case .frameMessage(let m): .init(connection_id: m.connection_id, connection_generation: m.connection_generation)
        case .closedMessage(let m): .init(connection_id: m.connection_id, connection_generation: m.connection_generation)
        case .clipboardMessage(let m): .init(connection_id: m.connection_id, connection_generation: m.connection_generation)
        default: nil
        }
    }
    public var connection_id: String { scope?.connection_id ?? "" }
    public var connection_generation: Int? { scope?.connection_generation }
}

private protocol FrameDimensions {
    var terminal_id: String { get }
    var width: Int { get }
    var height: Int { get }
    var full: Bool { get }
    var mouse_reporting: Bool? { get }
    var history: ThyraRPC.TerminalHistoryViewport? { get }
    var link_frame: String? { get }
    var follow: Bool? { get }
}

extension ThyraRPC.ByteFrame: FrameDimensions {}
extension ThyraRPC.RowFrame: FrameDimensions {}
extension ThyraRPC.DeltaFrame: FrameDimensions {}

extension ThyraRPC.WireFrame {
    private var dimensions: any FrameDimensions {
        switch self {
        case .byteFrame(let frame): frame
        case .rowFrame(let frame): frame
        case .deltaFrame(let frame): frame
        }
    }
    public var terminal_id: String { dimensions.terminal_id }
    public var width: Int { dimensions.width }
    public var height: Int { dimensions.height }
    public var full: Bool { dimensions.full }
    var linkFrame: String? { dimensions.link_frame }
    var history: ThyraRPC.TerminalHistoryViewport? { dimensions.history }
    public var mouse_reporting: Bool? { dimensions.mouse_reporting }
    public var follow: Bool? { dimensions.follow }
    public var frame_seq: Int? {
        switch self {
        case .byteFrame(let frame): frame.frame_seq
        case .rowFrame(let frame): frame.frame_seq
        case .deltaFrame(let frame): frame.frame_seq
        }
    }
    public var base_seq: Int? {
        switch self {
        case .byteFrame(let frame): frame.base_seq
        case .deltaFrame(let frame): frame.base_seq
        case .rowFrame: nil
        }
    }
    public var rows: [String]? { if case .rowFrame(let frame) = self { frame.rows } else { nil } }
    public var changed: [ThyraRPC.ChangedRow]? { if case .deltaFrame(let frame) = self { frame.changed } else { nil } }
    public var tail: String? {
        switch self {
        case .rowFrame(let frame): frame.tail
        case .deltaFrame(let frame): frame.tail
        case .byteFrame: nil
        }
    }
}

extension ThyraRPC.ChangedRow {
    public var index: Int { item0 }
    public var row: String { item1 }
}
