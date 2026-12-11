import Foundation
import SessionKit

public enum SSHConfigParser {
    /// IdentityFile is a filename hint for matching a key imported into KeyStore.
    public static func parse(_ text: String, defaultUser: String = NSUserName()) -> [SSHHostProfile] {
        var sections: [(hosts: [String], directives: [(String, [String])])] = [(["*"], [])]
        var aliases: [String] = []
        var seen = Set<String>()
        for line in text.split(whereSeparator: \.isNewline) {
            guard let start = line.firstIndex(where: { !$0.isWhitespace }) else { continue }
            let content = line[start...]
            let keyword = content.prefix { !$0.isWhitespace && $0 != "=" }
            let remainder = content.dropFirst(keyword.count).drop(while: \.isWhitespace)
            let value = (remainder.first == "=" ? remainder.dropFirst() : remainder).drop(while: \.isWhitespace)
            // RemoteCommand is shell source. Keep its quoting, backslashes and redirections intact.
            let args = keyword.lowercased() == "remotecommand" ? [String(value)] : tokenize(value)
            guard let args, !args.isEmpty else { continue }
            switch keyword.lowercased() {
            case "host":
                sections.append((args, []))
                for alias in args where !alias.contains(where: { "*?!".contains($0) }) {
                    if seen.insert(alias.lowercased()).inserted { aliases.append(alias) }
                }
            case "match":
                sections.append(([], []))
            default:
                sections[sections.count - 1].directives.append((keyword.lowercased(), args))
            }
        }
        let ids = Dictionary(uniqueKeysWithValues: aliases.map { ($0.lowercased(), UUID()) })
        var jumps: [UUID: String] = [:]
        func makeProfile(_ alias: String, id: UUID) -> SSHHostProfile {
            var options: [String: [String]] = [:]
            var forwards: [PortForward] = []
            var env: [String: String] = [:]
            for section in sections {
                let patterns = section.hosts.map { $0.lowercased() }
                let name = alias.lowercased()
                guard !patterns.contains(where: { $0.first == "!" && fnmatch(String($0.dropFirst()), name, 0) == 0 }),
                    patterns.contains("*") || patterns.contains(name)
                else { continue }
                for (key, args) in section.directives {
                    switch key {
                    case "localforward":
                        if let forward = parseForward(args), !forwards.contains(forward) { forwards.append(forward) }
                    case "setenv":
                        for arg in args {
                            let parts = arg.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
                            if parts.count == 2, !parts[0].isEmpty, env[String(parts[0])] == nil {
                                env[String(parts[0])] = String(parts[1])
                            }
                        }
                    default:
                        if options[key] == nil { options[key] = args }
                    }
                }
            }
            var profile = SSHHostProfile(
                id: id, name: alias,
                host: (options["hostname"]?.first ?? alias).replacingOccurrences(of: "%h", with: alias),
                port: options["port"]?.first.flatMap(validPort) ?? 22,
                user: options["user"]?.first ?? defaultUser, localForwards: forwards, environment: env)
            if let path = options["identityfile"]?.first, path.lowercased() != "none" {
                profile.auth = .key(id: (path as NSString).lastPathComponent)
            }
            if let jump = options["proxyjump"]?.first, jump.lowercased() != "none" {
                jumps[profile.id] = jump
            }
            if let cmd = options["remotecommand"]?.joined(separator: " "), cmd.lowercased() != "none" {
                profile.startupCommand = cmd
            }
            return profile
        }
        // A jump can be a literal endpoint or a chain. Materialize those hops so a descriptor
        // always routes through its declared bastion, including when only the destination had a Host block.
        var resolved: [String: UUID] = [:]
        var profiles = aliases.map { makeProfile($0, id: ids[$0.lowercased()]!) }
        var index = 0
        while index < profiles.count {
            defer { index += 1 }
            guard let spec = jumps[profiles[index].id] else { continue }
            var previous: UUID?
            for part in spec.split(separator: ",") {
                let (user, host, port) = jumpEndpoint(String(part))
                if let id = ids[host.lowercased()], user == nil, port == nil, previous == nil {
                    previous = id
                    continue
                }
                let name = String(part)
                let route = (previous?.uuidString ?? "") + "/" + name
                if let id = resolved[route] {
                    previous = id
                    continue
                }
                var hop = makeProfile(host, id: UUID())
                hop.name = name
                if let user { hop.user = user }
                if let port { hop.port = port }
                if let previous {
                    hop.jumpHostID = previous
                    jumps.removeValue(forKey: hop.id)
                }
                profiles.append(hop)
                resolved[route] = hop.id
                previous = hop.id
            }
            profiles[index].jumpHostID = previous
        }
        return profiles
    }

    private static func jumpEndpoint(_ text: String) -> (String?, String, Int?) {
        let components = text.split(separator: "@", maxSplits: 1)
        let user = components.count == 2 ? String(components[0]) : nil
        let address = components.last.map(String.init) ?? text
        if address.first == "[", let close = address.firstIndex(of: "]") {
            let tail = address[address.index(after: close)...]
            let port = tail.first == ":" ? validPort(String(tail.dropFirst())) : nil
            return (user, String(address[address.index(after: address.startIndex)..<close]), port)
        }
        let parts = address.split(separator: ":")
        if parts.count == 2, let port = validPort(String(parts[1])) { return (user, String(parts[0]), port) }
        return (user, address, nil)
    }

    private static func tokenize(_ text: Substring) -> [String]? {
        var words: [String] = []
        var word = ""
        var quote: Character?
        var escaped = false
        var started = false
        for ch in text {
            if escaped {
                word.append(ch)
                escaped = false
                started = true
            } else if ch == "\\" {
                escaped = true
            } else if let q = quote {
                if ch == q { quote = nil } else { word.append(ch) }
            } else if ch == "\"" || ch == "'" {
                quote = ch
                started = true
            } else if ch == "#" && !started {
                break
            } else if ch.isWhitespace {
                if started {
                    words.append(word)
                    word = ""
                    started = false
                }
            } else {
                word.append(ch)
                started = true
            }
        }
        guard quote == nil, !escaped else { return nil }
        if started { words.append(word) }
        return words
    }

    private static func validPort(_ text: String) -> Int? {
        UInt16(text).flatMap { $0 > 0 ? Int($0) : nil }
    }

    private static func parseForward(_ args: [String]) -> PortForward? {
        guard args.count == 2, let local = args[0].split(separator: ":").last,
            let localPort = UInt16(local), let colon = args[1].lastIndex(of: ":"),
            let remotePort = validPort(String(args[1][args[1].index(after: colon)...]))
        else { return nil }
        var host = String(args[1][..<colon])
        if host.first == "[", host.last == "]" { host = String(host.dropFirst().dropLast()) }
        guard !host.isEmpty else { return nil }
        return PortForward(localPort: Int(localPort), remoteHost: host, remotePort: remotePort)
    }
}
