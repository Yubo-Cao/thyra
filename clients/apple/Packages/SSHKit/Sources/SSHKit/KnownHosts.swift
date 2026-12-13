import CryptoKit
import Foundation
import NIOCore
import NIOSSH
import Synchronization

/// OpenSSH host identities. A port other than 22 is part of the pinned identity.
public actor KnownHosts {
    public static let shared = KnownHosts(
        fileURL: URL.applicationSupportDirectory
            .appending(path: "Thyra/known_hosts.json"))

    private struct Entry: Codable, Equatable {
        let host: String
        let algorithm: String
        let fingerprint: String
        let revoked: Bool
        var patterns: [String]?

        func matches(_ endpoint: String) -> Bool {
            if let patterns {
                var matched = false
                for pattern in patterns {
                    let negated = pattern.first == "!"
                    let value = negated ? String(pattern.dropFirst()) : pattern
                    // OpenSSH recognizes * and ?. Brackets around nonstandard ports are literal.
                    let glob = value.replacingOccurrences(of: "\\", with: "\\\\")
                        .replacingOccurrences(of: "[", with: "\\[")
                    if fnmatch(glob, endpoint, 0) == 0 {
                        if negated { return false }
                        matched = true
                    }
                }
                return matched
            }
            if !host.hasPrefix("|1|") { return host == endpoint }
            let fields = host.split(separator: "|")
            guard fields.count == 3, let salt = Data(base64Encoded: String(fields[1])),
                let mac = Data(base64Encoded: String(fields[2]))
            else { return false }
            return HMAC<Insecure.SHA1>.isValidAuthenticationCode(
                mac, authenticating: Data(endpoint.utf8),
                using: SymmetricKey(data: salt))
        }
    }

    private let fileURL: URL
    private static let disk = Mutex(())
    public init(fileURL: URL) { self.fileURL = fileURL }

    private func read() throws -> [Entry] {
        do { return try JSONDecoder().decode([Entry].self, from: Data(contentsOf: fileURL)) } catch let error
            as CocoaError where error.code == .fileReadNoSuchFile
        { return [] }
    }

    private func save(_ updated: [Entry]) throws {
        try FileManager.default.createDirectory(
            at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(updated).write(to: fileURL, options: .atomic)
    }

    static func fingerprint(_ blob: Data) -> String {
        "SHA256:" + Data(SHA256.hash(data: blob)).base64EncodedString().replacingOccurrences(of: "=", with: "")
    }

    private static func validPublicKey(algorithm: Substring, base64: Substring, blob: Data) -> Bool {
        if algorithm == "ssh-rsa" {
            // Parsing an RSA pin does not require enabling SHA-1 host signatures during negotiation.
            var reader = ByteBuffer(bytes: blob)
            guard (try? reader.sshField()) == Data(algorithm.utf8),
                let exponent = try? reader.sshField(), let modulus = try? reader.sshField()
            else { return false }
            return !exponent.isEmpty && !modulus.isEmpty && reader.readableBytes == 0
        }
        return (try? NIOSSHPublicKey(openSSHPublicKey: "\(algorithm) \(base64)")) != nil
    }

    public func verify(
        host: String, port: Int, publicKey: String,
        confirm: @Sendable (HostKeyConfirmation) async -> Bool
    ) async throws {
        let parts = publicKey.split(separator: " ")
        guard parts.count >= 2, let blob = Data(base64Encoded: String(parts[1])),
            Self.validPublicKey(algorithm: parts[0], base64: parts[1], blob: blob)
        else { throw SSHError.invalidKey }
        let name = (host.first == "[" && host.last == "]" ? String(host.dropFirst().dropLast()) : host).lowercased()
        let endpoint = port == 22 ? name : "[\(name)]:\(port)"
        let entry = Entry(
            host: endpoint, algorithm: String(parts[0]), fingerprint: Self.fingerprint(blob), revoked: false)
        func trusted(_ candidates: [Entry]) throws -> Bool {
            if candidates.contains(where: { $0.revoked && $0.fingerprint == entry.fingerprint }) {
                throw SSHError.hostKeyRejected
            }
            let pins = candidates.filter { !$0.revoked && $0.algorithm == entry.algorithm }
            let exact = pins.filter { $0.patterns == nil }
            return (exact.isEmpty ? pins : exact).contains { $0.fingerprint == entry.fingerprint }
        }
        let previous = try Self.disk.withLock { _ in try read().filter { $0.matches(endpoint) } }
        if try trusted(previous) { return }
        let old = previous.first { !$0.revoked && $0.algorithm == entry.algorithm } ?? previous.first { !$0.revoked }
        guard
            await confirm(
                .init(
                    host: host, port: port, keyType: entry.algorithm, fingerprintSHA256: entry.fingerprint,
                    previousFingerprint: old?.fingerprint))
        else { throw SSHError.hostKeyRejected }
        try Task.checkCancellation()
        try Self.disk.withLock { _ in
            var updated = try read()
            let current = updated.filter { $0.matches(endpoint) }
            if try trusted(current) { return }
            guard previous == current else { throw SSHError.hostKeyRejected }
            updated.removeAll {
                $0.patterns == nil && $0.matches(endpoint) && !$0.revoked && $0.algorithm == entry.algorithm
            }
            updated.append(entry)
            try save(updated)
        }
    }

    /// Imports exact hosts, [host]:port, patterns, hashed hosts and @revoked entries.
    /// Certificate-authority records require a separate CA policy.
    @discardableResult
    public func importOpenSSH(_ text: String) throws -> Int {
        try Self.disk.withLock { _ in
            var updated = try read()
            let before = updated.count
            for line in text.split(whereSeparator: \.isNewline) {
                var fields = line.split(whereSeparator: \.isWhitespace)[...]
                let revoked = fields.first == "@revoked"
                if revoked { fields = fields.dropFirst() }
                guard fields.count >= 3, let hosts = fields.popFirst(), !hosts.hasPrefix("@"), !hosts.hasPrefix("#"),
                    let algorithm = fields.popFirst(), let key = fields.popFirst(),
                    let blob = Data(base64Encoded: String(key)),
                    Self.validPublicKey(algorithm: algorithm, base64: key, blob: blob)
                else { continue }
                let names = hosts.split(separator: ",")
                if names.contains(where: { $0.contains(where: { "*?!".contains($0) }) }) {
                    let entry = Entry(
                        host: hosts.lowercased(), algorithm: String(algorithm),
                        fingerprint: Self.fingerprint(blob), revoked: revoked,
                        patterns: names.map { $0.lowercased() })
                    if !updated.contains(entry) { updated.append(entry) }
                    continue
                }
                for name in names {
                    let entry = Entry(
                        host: name.hasPrefix("|1|") ? String(name) : name.lowercased(),
                        algorithm: String(algorithm), fingerprint: Self.fingerprint(blob), revoked: revoked)
                    if !updated.contains(entry) { updated.append(entry) }
                }
            }
            if updated.count != before { try save(updated) }
            return updated.count - before
        }
    }
}
