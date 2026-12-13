import Foundation

/// Decode the generated types first. Older Herdr builds can return numeric IDs,
/// omit counters, or send fractional stat.mtimeMs in the integer last_activity_at.
/// Only repair display metadata on list reads. Never guess a missing routing ID,
/// runtime generation, acknowledgement, or mutation parameter.
enum ListCompatibility {
    typealias Value = ThyraProtocol.Value

    static func decode<T: Decodable>(_ type: T.Type, from value: Value) throws -> T {
        do { return try convert(value) }
        catch let error as DecodingError {
            let key: String
            switch type {
            case is ThyraRPC.AgentListResult.Type: key = "agents"
            case is ThyraRPC.PaneListResult.Type: key = "panes"
            case is ThyraRPC.TabListResult.Type: key = "tabs"
            case is ThyraRPC.WorkspaceListResult.Type: key = "workspaces"
            default: throw error
            }
            guard case .object(var body) = value, case .array(let items) = body[key] else {
                throw error
            }
            body[key] = .array(items.map { normalize($0, in: key) })
            return try convert(body)
        }
    }

    private static func normalize(_ item: Value, in list: String) -> Value {
        guard case .object(var fields) = item else { return item }
        for key in ["workspace_id", "tab_id", "pane_id", "terminal_id", "label", "title", "agent_status"] {
            if case .number(let value) = fields[key], let integer = Int(exactly: value) {
                fields[key] = .string(String(integer))
            }
        }
        for key in ["last_activity_at", "revision", "number", "pane_count", "tab_count", "state_change_seq", "completion_seq"] {
            if case .string(let text) = fields[key], let number = Double(text), number.isFinite {
                fields[key] = .number(number)
            }
        }
        if case .number(let time) = fields["last_activity_at"] {
            fields["last_activity_at"] = .number(time.rounded(.towardZero))
        }
        if case .number(let flag) = fields["focused"] { fields["focused"] = .bool(flag == 1) }
        if fields["focused"] == nil || fields["focused"] == .null { fields["focused"] = .bool(false) }
        if fields["agent_status"] == nil || fields["agent_status"] == .null { fields["agent_status"] = .string("unknown") }
        if list == "workspaces" || list == "tabs" {
            if fields["label"] == nil || fields["label"] == .null {
                fields["label"] = fields[list == "tabs" ? "tab_id" : "workspace_id"]
            }
            for key in ["number", "pane_count", "tab_count"] where fields[key] == nil || fields[key] == .null {
                fields[key] = .number(0)
            }
        } else if fields["revision"] == nil || fields["revision"] == .null {
            fields["revision"] = .number(0)
        }
        return .object(fields)
    }
}
