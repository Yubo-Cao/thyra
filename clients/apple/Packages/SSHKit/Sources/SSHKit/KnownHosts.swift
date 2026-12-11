import CryptoKit
import Foundation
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

        func matches(_ endpoint: String) -> Bool {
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

    public func verify(
        host: String, port: Int, publicKey: String,
        confirm: @Sendable (HostKeyConfirmation) async -> Bool
    ) async throws {
        let parts = publicKey.split(separator: " ")
        guard parts.count >= 2, let blob = Data(base64Encoded: String(parts[1])) else { throw SSHError.invalidKey }
        let name = (host.first == "[" && host.last == "]" ? String(host.dropFirst().dropLast()) : host).lowercased()
        let endpoint = port == 22 ? name : "[\(name)]:\(port)"
        let entry = Entry(
            host: endpoint, algorithm: String(parts[0]), fingerprint: Self.fingerprint(blob), revoked: false)
        func trusted(_ candidates: [Entry]) throws -> Bool {
            if candidates.contains(where: { $0.revoked && $0.fingerprint == entry.fingerprint }) {
                throw SSHError.hostKeyRejected
            }
            return candidates.contains { !$0.revoked && $0.fingerprint == entry.fingerprint }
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
            updated.removeAll { $0.matches(endpoint) && !$0.revoked && $0.algorithm == entry.algorithm }
            updated.append(entry)
            try save(updated)
        }
    }

    /// Imports exact hosts, [host]:port, aliases, hashed hosts and @revoked entries.
    /// Wildcard patterns and certificate-authority records require a separate CA policy.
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
                    (try? NIOSSHPublicKey(openSSHPublicKey: "\(algorithm) \(key)")) != nil
                else { continue }
                let names = hosts.split(separator: ",")
                guard !names.contains(where: { $0.contains(where: { "*?!".contains($0) }) }) else { continue }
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
