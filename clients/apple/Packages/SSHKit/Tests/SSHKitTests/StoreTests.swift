import CryptoKit
import Foundation
import NIOCore
import NIOSSH
import SessionKit
import Synchronization
import Testing

@testable import SSHKit

final class MemorySecrets: SSHSecretStorage {
    let values = Mutex([String: Data]())
    func data(for account: String) -> Data? { values.withLock { $0[account] } }
    func accounts() -> [String] { values.withLock { Array($0.keys) } }
    func put(_ data: Data, account: String, userPresence: Bool) { values.withLock { $0[account] = data } }
    func remove(_ account: String) { _ = values.withLock { $0.removeValue(forKey: account) } }
}

actor TestSource: SSHProfileSource {
    var profiles: [UUID: SSHHostProfile]
    var prompts: [SSHPrompt] = []
    var confirmations: [HostKeyConfirmation] = []
    let password: String?
    init(_ profiles: [SSHHostProfile], password: String? = nil) {
        self.profiles = Dictionary(uniqueKeysWithValues: profiles.map { ($0.id, $0) })
        self.password = password
    }
    func profile(id: UUID) -> SSHHostProfile? { profiles[id] }
    func prompt(_ request: SSHPrompt) -> String? {
        prompts.append(request)
        return password
    }
    func confirmHostKey(_ request: HostKeyConfirmation) -> Bool {
        confirmations.append(request)
        return true
    }
}

@Test func keyAndPasswordLifecycle() async throws {
    let storage = MemorySecrets()
    let profileID = UUID()
    let keys = KeyStore(storage: storage)
    let a = try await keys.generateEd25519(id: "id_1", userPresence: true)
    let b = try await keys.generateP256(id: "id_2")
    #expect(try await keys.ids() == [a, b])
    #expect(try await keys.authorizedKey(id: b).hasPrefix("ecdsa-sha2-nistp256 "))
    let publicKey = try await keys.authorizedKey(id: a, comment: "iPad")
    #expect(publicKey.hasSuffix(" iPad"))
    _ = try NIOSSHPublicKey(openSSHPublicKey: publicKey)
    try await keys.setPassword("example", profileID: profileID)
    let reopened = KeyStore(storage: storage)
    #expect(try await reopened.password(profileID: profileID) == "example")
    try await reopened.setPassword(nil, profileID: profileID)
    #expect(try await keys.password(profileID: profileID) == nil)
    try await reopened.remove(id: a)
    #expect(try await keys.ids() == [b])
}

@Test func hostTrustPersistenceReplacementImportAndRevocation() async throws {
    let directory = URL.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let file = directory.appending(path: "hosts.json")
    let known = KnownHosts(fileURL: file)
    let keys = KeyStore(storage: MemorySecrets())
    let keyA = try await keys.authorizedKey(id: keys.generateEd25519())
    let keyB = try await keys.authorizedKey(id: keys.generateEd25519())
    let source = TestSource([])
    try await known.verify(host: "Server", port: 2200, publicKey: keyA) { await source.confirmHostKey($0) }
    let reopened = KnownHosts(fileURL: file)
    try await reopened.verify(host: "SERVER", port: 2200, publicKey: keyA) { _ in false }
    await #expect(throws: SSHError.hostKeyRejected) {
        try await reopened.verify(host: "server", port: 22, publicKey: keyA) { _ in false }
    }
    try await reopened.verify(host: "server", port: 2200, publicKey: keyB) { await source.confirmHostKey($0) }
    let confirmations = await source.confirmations
    #expect(confirmations.count == 2)
    #expect(confirmations.last?.previousFingerprint == confirmations.first?.fingerprintSHA256)
    let salt = Data("fixture".utf8)
    let digest = HMAC<Insecure.SHA1>.authenticationCode(for: Data("hashed".utf8), using: .init(data: salt))
    let hash = "|1|\(salt.base64EncodedString())|\(Data(digest).base64EncodedString())"
    let imported = """
        # comment
        alias,other \(keyA)
        \(hash) \(keyA)
        @revoked bad \(keyA)
        @cert-authority *.example \(keyB)
        *.dev,!skip.dev \(keyA)
        @revoked [*.bad]:2200 \(keyA)
        """
    #expect(try await reopened.importOpenSSH(imported) == 6)
    #expect(try await reopened.importOpenSSH(imported) == 0)
    for name in ["hashed", "alias", "other", "a.dev"] {
        try await reopened.verify(host: name, port: 22, publicKey: keyA) { _ in false }
    }
    await #expect(throws: SSHError.hostKeyRejected) {
        try await reopened.verify(host: "bad", port: 22, publicKey: keyA) { _ in true }
    }
    await #expect(throws: SSHError.hostKeyRejected) {
        try await reopened.verify(host: "x.bad", port: 2200, publicKey: keyA) { _ in true }
    }
    await #expect(throws: SSHError.hostKeyRejected) {
        try await reopened.verify(host: "skip.dev", port: 22, publicKey: keyA) { _ in false }
    }
    try await reopened.verify(host: "a.dev", port: 22, publicKey: keyB) { _ in true }
    await #expect(throws: SSHError.hostKeyRejected) {
        try await reopened.verify(host: "a.dev", port: 22, publicKey: keyA) { _ in false }
    }
    try await reopened.verify(host: "b.dev", port: 22, publicKey: keyA) { _ in false }
    #expect(KnownHosts.fingerprint(Data("abc".utf8)) == "SHA256:ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0")
}

@Test func delayedConfirmationCannotReplaceNewTrust() async throws {
    let directory = URL.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let file = directory.appending(path: "hosts.json")
    let first = KnownHosts(fileURL: file)
    let second = KnownHosts(fileURL: file)
    let keys = KeyStore(storage: MemorySecrets())
    let a = try await keys.authorizedKey(id: keys.generateEd25519())
    let b = try await keys.authorizedKey(id: keys.generateEd25519())
    await #expect(throws: SSHError.hostKeyRejected) {
        try await first.verify(host: "peer", port: 22, publicKey: a) { _ in
            do { try await second.verify(host: "peer", port: 22, publicKey: b) { _ in true } } catch {
                Issue.record("Could not save concurrent confirmation: \(error)")
            }
            return true
        }
    }
    try await first.verify(host: "peer", port: 22, publicKey: b) { _ in false }
}
