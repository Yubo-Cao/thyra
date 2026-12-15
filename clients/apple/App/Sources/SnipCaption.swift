import Foundation

enum SnipCaption {
    static func format(path: String, checkout: String, page: Int?, note: String) -> String {
        let root = checkout.hasSuffix("/") ? checkout : checkout + "/"
        let name = !checkout.isEmpty && path.hasPrefix(root) ? String(path.dropFirst(root.count)) : path
        let suffix = page.map { " p.\($0)" } ?? ""
        let message = singleLine(note).trimmingCharacters(in: .whitespaces)
        return "(\(singleLine(name))\(suffix))" + (message.isEmpty ? "" : " " + message)
    }

    // A filename or pasted note must not send Return or terminal control sequences.
    private static func singleLine(_ value: String) -> String {
        value.components(separatedBy: CharacterSet.controlCharacters.union(.newlines)).joined(separator: " ")
    }
}
