import Foundation

/// A printed path is remote. Only a verified absolute path may become a file URL.
public struct TerminalPath: Equatable, Sendable {
    public let path: String
    public let line: Int?

    public init?(_ token: String) {
        guard !token.isEmpty, token.utf8.count <= 4096, !token.hasPrefix("//"),
              !token.contains("\\"), token.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
        var path = token
        var line: Int?
        if let range = path.range(of: #"(?:#L|:)[0-9]+(?::[0-9]+)?$"#, options: .regularExpression) {
            let suffix = path[range].drop { $0 == "#" || $0 == "L" || $0 == ":" }
            line = suffix.split(separator: ":").first.flatMap { Int($0) }.flatMap { $0 > 0 ? $0 : nil }
            path.removeSubrange(range)
        }
        guard !path.isEmpty, path != ".", path != "..", !path.contains("://"),
              path.hasPrefix("/") || (!path.contains(":") && (path.contains("/") || path.contains("."))) else { return nil }
        self.path = path
        self.line = line
    }

    public func url(resolved: String) -> URL? {
        guard resolved.hasPrefix("/"), !resolved.hasPrefix("//"), !resolved.contains("\\"),
              resolved.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
        var parts = URLComponents(url: URL(filePath: resolved, directoryHint: .notDirectory), resolvingAgainstBaseURL: false)
        if let line { parts?.fragment = "L" + String(line) }
        return parts?.url
    }

    static func token(in text: String, column: Int) -> (value: String, range: Range<Int>)? {
        let chars = Array(text)
        func boundary(_ c: Character) -> Bool { c.isWhitespace || "<>\"'`|()[]{}".contains(c) }
        guard chars.indices.contains(column), !boundary(chars[column]) else { return nil }
        var start = column
        var end = column + 1
        while start > 0 && !boundary(chars[start - 1]) { start -= 1 }
        while end < chars.count && !boundary(chars[end]) { end += 1 }
        while end > start && ",.;:!?".contains(chars[end - 1]) { end -= 1 }
        guard column < end else { return nil }
        let token = String(chars[start..<end])
        guard TerminalLink.url(token) != nil || TerminalPath(token) != nil else { return nil }
        return (token, start..<end)
    }
}
