import Citadel
import CryptoKit
import Foundation
import NIOSSH
import Security

/// All operations run on KeyStore's actor, away from the SSH event loop.
public protocol SSHSecretStorage: Sendable {
    func data(for account: String) throws -> Data?
    func accounts() throws -> [String]
    func put(_ data: Data, account: String, userPresence: Bool) throws
    func remove(_ account: String) throws
}

public struct SSHKeychain: SSHSecretStorage {
    private let service: String
    public init(service: String = "org.thyra.SSHKit") { self.service = service }

    private func query(_ account: String? = nil) -> [CFString: Any] {
        var result: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword, kSecAttrService: service,
            kSecUseDataProtectionKeychain: true,
        ]
        if let account { result[kSecAttrAccount] = account }
        return result
    }

    public func data(for account: String) throws -> Data? {
        var q = query(account)
        q[kSecReturnData] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = item as? Data else { throw SSHError.keychain(status) }
        return data
    }

    public func accounts() throws -> [String] {
        var q = query()
        q[kSecReturnAttributes] = true
        q[kSecMatchLimit] = kSecMatchLimitAll
        var item: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &item)
        if status == errSecItemNotFound { return [] }
        guard status == errSecSuccess, let rows = item as? [[CFString: Any]] else { throw SSHError.keychain(status) }
        return rows.compactMap { $0[kSecAttrAccount] as? String }
    }

    public func put(_ data: Data, account: String, userPresence: Bool) throws {
        var attrs: [CFString: Any] = [kSecValueData: data]
        if userPresence {
            var error: Unmanaged<CFError>?
            guard
                let acl = SecAccessControlCreateWithFlags(
                    nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
                    .userPresence, &error)
            else {
                throw error?.takeRetainedValue() as Error? ?? SSHError.keychain(errSecParam)
            }
            attrs[kSecAttrAccessControl] = acl
        } else {
            attrs[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        }
        let q = query(account)
        var status = SecItemAdd(q.merging(attrs) { _, new in new } as CFDictionary, nil)
        if status == errSecDuplicateItem {
            status = SecItemUpdate(q as CFDictionary, attrs as CFDictionary)
        }
        guard status == errSecSuccess else { throw SSHError.keychain(status) }
    }

    public func remove(_ account: String) throws {
        let result = SecItemDelete(query(account) as CFDictionary)
        guard result == errSecSuccess || result == errSecItemNotFound else { throw SSHError.keychain(result) }
    }
}

struct StoredIdentity: Codable, Sendable {
    enum Kind: String, Codable { case ed25519, p256, rsa, enclave }
    let kind: Kind
    let bytes: Data

    func key() throws -> NIOSSHPrivateKey {
        switch kind {
        case .ed25519: return try .init(ed25519Key: .init(rawRepresentation: bytes))
        case .p256: return try .init(p256Key: .init(rawRepresentation: bytes))
        case .enclave: return try .init(secureEnclaveP256Key: .init(dataRepresentation: bytes))
        case .rsa: return try .init(custom: Insecure.RSA.PrivateKey(sshRsa: bytes))
        }
    }
}

public actor KeyStore {
    public static let shared = KeyStore()
    private let storage: any SSHSecretStorage
    public init(storage: any SSHSecretStorage = SSHKeychain()) { self.storage = storage }

    @discardableResult
    public func generateEd25519(id: String = UUID().uuidString, userPresence: Bool = false) throws -> String {
        try save(
            .init(kind: .ed25519, bytes: Curve25519.Signing.PrivateKey().rawRepresentation), id: id,
            presence: userPresence)
    }

    @discardableResult
    public func generateP256(
        id: String = UUID().uuidString, secureEnclave: Bool = false,
        userPresence: Bool = false
    ) throws -> String {
        let identity: StoredIdentity
        if secureEnclave {
            let key = try SecureEnclave.P256.Signing.PrivateKey()
            identity = .init(kind: .enclave, bytes: key.dataRepresentation)
        } else {
            identity = .init(kind: .p256, bytes: P256.Signing.PrivateKey().rawRepresentation)
        }
        return try save(identity, id: id, presence: userPresence)
    }

    /// Returns the id used by SSHHostProfile.Auth.key. An imported IdentityFile basename can serve as the id.
    @discardableResult
    public func importOpenSSH(
        _ text: String, id: String = UUID().uuidString, passphrase: String? = nil,
        userPresence: Bool = false
    ) throws -> String {
        try save(OpenSSHIdentity.decode(text, passphrase: passphrase), id: id, presence: userPresence)
    }

    @discardableResult
    public func importOpenSSH(
        _ text: String, id: String = UUID().uuidString, profileName: String,
        source: any SSHProfileSource, userPresence: Bool = false
    ) async throws -> String {
        do { return try importOpenSSH(text, id: id, userPresence: userPresence) } catch SSHError.passphraseRequired {
            guard
                let pass = await source.prompt(
                    .init(profileName: profileName, message: "Private key passphrase", isSecret: true))
            else { throw CancellationError() }
            try Task.checkCancellation()
            return try importOpenSSH(text, id: id, passphrase: pass, userPresence: userPresence)
        }
    }

    private func save(_ identity: StoredIdentity, id: String, presence: Bool) throws -> String {
        guard !id.isEmpty else { throw SSHError.invalidKey }
        try storage.put(JSONEncoder().encode(identity), account: "key/" + id, userPresence: presence)
        return id
    }

    public func ids() throws -> [String] {
        try storage.accounts().filter { $0.hasPrefix("key/") }.map { String($0.dropFirst(4)) }.sorted()
    }

    func identity(id: String) throws -> StoredIdentity {
        guard let data = try storage.data(for: "key/" + id) else {
            throw SSHError.authenticationFailed("Missing SSH key \(id)")
        }
        return try JSONDecoder().decode(StoredIdentity.self, from: data)
    }

    public func authorizedKey(id: String, comment: String = "") throws -> String {
        let key = try identity(id: id).key()
        guard !comment.contains(where: \.isNewline) else { throw SSHError.invalidKey }
        return String(openSSHPublicKey: key.publicKey) + (comment.isEmpty ? "" : " " + comment)
    }

    public func remove(id: String) throws { try storage.remove("key/" + id) }
    public func password(profileID: UUID) throws -> String? {
        try storage.data(for: "password/" + profileID.uuidString).flatMap { String(data: $0, encoding: .utf8) }
    }
    public func setPassword(_ password: String?, profileID: UUID, userPresence: Bool = false) throws {
        let account = "password/" + profileID.uuidString
        if let password {
            try storage.put(Data(password.utf8), account: account, userPresence: userPresence)
        } else {
            try storage.remove(account)
        }
    }
}
