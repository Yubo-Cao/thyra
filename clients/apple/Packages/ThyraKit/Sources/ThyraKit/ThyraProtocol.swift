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

    // Thyra server/src/app/websocket.ts:118–142, server/src/auth/principal.ts:94–132,
    // and web/src/api.ts:190–214 (some hello fields are optional on older bridges).
    public struct Hello: Codable, Equatable, Sendable {
        public let hello: Bool
        public let bridge_protocol_version: Int
        public let default_connection_id: String
        public let participant_id: String?
        public let principal: Principal?
        public let capabilities: [String: Value]
        public let socket: String?
        public let web_entry: String?
        public let direct_origin: String?
        public let rtc: Bool?
        public let rtc_ice_servers: [String]?

        public func supports(_ name: String) -> Bool { capabilities[name] == .bool(true) }
    }

    public struct Principal: Codable, Equatable, Sendable {
        public let kind: String
        public let role: String
        public let user: User?
        public let session_id: String?
        public let share: Share?
        public let capabilities: [String: Value]?

        public struct User: Codable, Equatable, Sendable {
            public let id: String
            public let name: String
            public let display_name: String
            public let role: String
            public let avatar_url: String?
        }

        public struct Share: Codable, Equatable, Sendable {
            public let connection_id: String
            public let workspace_id: String
            public let pane_id: String?
            public let label: String?
            public let shared_by: String?
            public let shared_by_avatar: String?
            // JavaScript timestamp in milliseconds.
            public let expires_at: Int64
        }
    }

    // Thyra server/src/rpc/dispatch.ts:143–197, :239–285 and
    // server/src/connections/protocol.ts:126–151. Only notifications omit the request ID.
    public struct Request<Params: Codable & Sendable>: Codable, Sendable {
        public let id: String?
        public let method: String
        public let params: Params
        public let connection_id: String?
        public let connection_generation: Int?

        public init(
            id: String?, method: String, params: Params, connectionID: String? = nil, generation: Int? = nil
        ) {
            self.id = id
            self.method = method
            self.params = params
            connection_id = connectionID
            connection_generation = generation
        }
    }

    public struct Response: Codable, Equatable, Sendable {
        public let id: String
        public let result: Value?
        public let error: RPCError?
        public let connection_id: String?
        public let connection_generation: Int?

        enum CodingKeys: String, CodingKey {
            case id, result, error, connection_id, connection_generation
        }

        public init(from decoder: any Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            id = try values.decode(String.self, forKey: .id)
            result = values.contains(.result) ? try values.decode(Value.self, forKey: .result) : nil
            error = try values.decodeIfPresent(RPCError.self, forKey: .error)
            connection_id = try values.decodeIfPresent(String.self, forKey: .connection_id)
            connection_generation = try values.decodeIfPresent(Int.self, forKey: .connection_generation)
        }
    }

    public struct RPCError: Codable, Equatable, LocalizedError, Sendable {
        public let message: String
        public let code: Value?
        public var errorDescription: String? { message }
    }

    // Thyra web/src/api.ts:216–245 and server/src/bridge/terminal-bridge.ts:1362–1369.
    // The connection fields are on the envelope, alongside event/data or terminal.
    public struct Push: Codable, Equatable, Sendable {
        public let connection_id: String
        public let connection_generation: Int?
        public let event: String?
        public let data: Value?
        public let terminal: TerminalFrame?
    }

    // Thyra server/src/bridge/terminal-frame-stream.ts:166–200 and
    // server/src/bridge/terminal-bridge.ts:865–883. "full" describes the underlying
    // Herdr repaint and can be true on either row-update form. "rows" distinguishes them.
    public struct TerminalFrame: Codable, Equatable, Sendable {
        public let terminal_id: String
        public let width: Int
        public let height: Int
        public let full: Bool
        public let mouse_reporting: Bool?
        public let frame_seq: Int?
        public let rows: [String]?
        public let base_seq: Int?
        public let changed: [ChangedRow]?
        public let tail: String?
    }

    public struct ChangedRow: Codable, Equatable, Sendable {
        public let index: Int
        public let row: String

        public init(from decoder: any Decoder) throws {
            var values = try decoder.unkeyedContainer()
            index = try values.decode(Int.self)
            row = try values.decode(String.self)
            guard values.isAtEnd else {
                throw DecodingError.dataCorruptedError(in: values, debugDescription: "Expected [index, row]")
            }
        }

        public func encode(to encoder: any Encoder) throws {
            var values = encoder.unkeyedContainer()
            try values.encode(index)
            try values.encode(row)
        }
    }

    // Thyra web/src/terminalFrameAck.ts:11–36 and server/src/rpc/methods.ts:44–53.
    public struct FrameAck: Codable, Equatable, Sendable {
        public let terminal_id: String
        public let seq: Int?
        public let resync: Bool?

        public init(terminalID: String, sequence: Int) {
            terminal_id = terminalID
            seq = sequence
            resync = nil
        }

        public init(resyncTerminalID: String) {
            terminal_id = resyncTerminalID
            seq = nil
            resync = true
        }
    }

    // Thyra server/src/bridge/terminal-bridge.ts:1276–1279, :1300–1317, :1345–1357.
    struct Attach: Codable, Sendable {
        let terminal_id: String
        let cols: Int
        let rows: Int
        var frame_delta = true
        var preserve_size = true
    }

    // Thyra shared/terminalKey.ts:8–48 and server/src/bridge/terminal-bridge.ts:1639–1654.
    public struct Key: Codable, Equatable, Sendable {
        public enum Name: String, Codable, Sendable {
            case backspace = "Backspace", enter = "Enter", left = "Left", right = "Right", up = "Up", down = "Down"
            case home = "Home", end = "End", pageUp = "PageUp", pageDown = "PageDown", tab = "Tab", backTab = "BackTab"
            case delete = "Delete", insert = "Insert", escape = "Esc", character = "Char", function = "F"
        }

        public enum Kind: String, Codable, Sendable {
            case press, `repeat`, release
        }

        public let key: Name
        public var char: String? = nil
        public var fn: Int? = nil
        public var shifted: String? = nil
        public var text: String? = nil
        public let mods: Int
        public let kind: Kind
    }

    public struct KeyInput: Codable, Equatable, Sendable {
        public let terminal_id: String
        public let keys: [Key]

        public init(terminalID: String, keys: [Key]) {
            terminal_id = terminalID
            self.keys = keys
        }
    }
}
