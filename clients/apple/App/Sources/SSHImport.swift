import Foundation
import SessionKit

/// Imports literal Host aliases, applying OpenSSH's first-value-wins rule and wildcard defaults.
/// Match, Include, commands and filesystem identity paths need review on the device.
enum SSHImport {
    struct Result {
        var hosts: [SSHHostProfile]
        var skipped: [String]
    }
    private struct Block {
        var patterns: [String]
        var options: [(String, [String])] = []
        func matches(_ alias: String) -> Bool {
            var positive = false
            for pattern in patterns {
                let negated = pattern.hasPrefix("!")
                let glob = String(negated ? String(pattern.dropFirst()) : pattern).lowercased()
                if fnmatch(glob, alias.lowercased(), 0) == 0 {
                    if negated { return false }
                    positive = true
                }
            }
            return positive
        }
    }

    static func parse(_ text: String) throws -> Result {
        var blocks = [Block(patterns: ["*"])]
        var aliases: [String] = []
        var skipped = Set<String>()
        for (index, line) in text.components(separatedBy: .newlines).enumerated() {
            var parts = try tokenize(line, number: index + 1)
            guard !parts.isEmpty else { continue }
            let keyword = parts.removeFirst().lowercased()
            if keyword == "host" {
                blocks.append(.init(patterns: parts))
                for alias in parts where !alias.contains(where: { "*?!".contains($0) }) && !aliases.contains(alias) {
                    aliases.append(alias)
                }
            } else if keyword == "match" {
                blocks.append(.init(patterns: []))
                skipped.insert("Match")
            } else if ["hostname", "user", "port", "remotecommand", "localforward"].contains(keyword) {
                guard !parts.isEmpty else { throw SettingsFailure.invalid("Missing \(keyword) on line \(index + 1).") }
                blocks[blocks.count - 1].options.append((keyword, parts))
            } else {
                skipped.insert(keyword)
            }
        }
        let hosts = try aliases.map { alias in
            var options: [String: [String]] = [:]
            var forwards: [PortForward] = []
            for block in blocks where block.matches(alias) {
                for (key, words) in block.options {
                    if key == "localforward" {
                        if let f = forward(words) {
                            forwards.append(f)
                        } else {
                            skipped.insert("LocalForward \(words.joined(separator: " "))")
                        }
                    } else if options[key] == nil {
                        options[key] = words
                    }
                }
            }
            let portText = options["port"]?.first ?? "22"
            guard let port = Int(portText), (1...65535).contains(port) else {
                throw SettingsFailure.invalid("Invalid port for \(alias).")
            }
            return SSHHostProfile(
                name: alias, host: (options["hostname"]?.first ?? alias).replacingOccurrences(of: "%h", with: alias),
                port: port, user: options["user"]?.first ?? "",
                startupCommand: options["remotecommand"]?.joined(separator: " "),
                localForwards: forwards)
        }
        return Result(hosts: hosts, skipped: skipped.sorted())
    }

    private static func forward(_ words: [String]) -> PortForward? {
        guard words.count == 2, let local = Int(words[0]), (0...65535).contains(local),
            let split = words[1].lastIndex(of: ":"),
            let remote = Int(words[1].suffix(from: words[1].index(after: split))),
            (1...65535).contains(remote)
        else { return nil }
        let host = String(words[1][..<split]).trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        return host.isEmpty ? nil : .init(localPort: local, remoteHost: host, remotePort: remote)
    }

    private static func tokenize(_ line: String, number: Int) throws -> [String] {
        var words: [String] = []
        var token = ""
        var quote: Character?
        var escaped = false
        var hasToken = false
        for c in line {
            if escaped {
                token.append(c)
                escaped = false
                hasToken = true
            } else if c == "\\" {
                escaped = true
            } else if let delimiter = quote {
                if c == delimiter { quote = nil } else { token.append(c) }
            } else if c == "\"" || c == "'" {
                quote = c
                hasToken = true
            } else if c == "#" {
                break
            } else if c.isWhitespace || (c == "=" && words.count <= 1 && (!hasToken || words.isEmpty)) {
                if hasToken {
                    words.append(token)
                    token = ""
                    hasToken = false
                }
            } else {
                token.append(c)
                hasToken = true
            }
        }
        guard quote == nil, !escaped else {
            throw SettingsFailure.invalid("Unfinished quote or escape on line \(number).")
        }
        if hasToken { words.append(token) }
        return words
    }
}
