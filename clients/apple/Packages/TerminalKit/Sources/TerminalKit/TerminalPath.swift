import Foundation

/// A printed path is remote. Only a verified absolute path may become a file URL.
public struct TerminalPath: Equatable, Sendable {
    public let path: String
    public let line: Int?
    public let col: Int?
    public let endLine: Int?
    public let endCol: Int?

    public init?(_ token: String) {
        guard !token.isEmpty, token.utf8.count <= 4096, !token.hasPrefix("//"),
              !token.contains("\\"), token.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
        var path = token
        var values = [Int?](repeating: nil, count: 4)
        if let range = path.range(of: #"(?:#L[1-9]\d*(?:C[1-9]\d*)?(?:[-\x{2013}]L?[1-9]\d*(?:C[1-9]\d*)?)?|:[1-9]\d*(?::[1-9]\d*)?(?:[-\x{2013}][1-9]\d*(?::[1-9]\d*)?)?)$"#, options: .regularExpression) {
            let suffix = path[range].dropFirst()
            for (i, pair) in suffix.split(whereSeparator: { $0 == "-" || $0 == "\u{2013}" }).enumerated() {
                for (j, string) in pair.split(whereSeparator: { !$0.isNumber }).enumerated() {
                    guard let n = Int(string), n <= Int32.max else { return nil }
                    values[i * 2 + j] = n
                }
            }
            path.removeSubrange(range)
        }
        guard !path.isEmpty, path != ".", path != "..", !path.contains("://"),
              path.hasPrefix("/") || (!path.contains(":") && (path.contains("/") || path.contains(".") || (values[0] != nil && path != "localhost"))) else { return nil }
        self.path = path
        line = values[0]
        col = values[1]
        endLine = values[2]
        endCol = values[3]
    }

    public func url(resolved: String) -> URL? {
        guard resolved.hasPrefix("/"), !resolved.hasPrefix("//"), !resolved.contains("\\"),
              resolved.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
        var parts = URLComponents(url: URL(filePath: resolved, directoryHint: .notDirectory), resolvingAgainstBaseURL: false)
        if let line {
            var fragment = "L\(line)"
            if let col { fragment += "C\(col)" }
            if let endLine { fragment += "-L\(endLine)" }
            if let endCol { fragment += "C\(endCol)" }
            parts?.fragment = fragment
        }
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
