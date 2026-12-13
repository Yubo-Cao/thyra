import CryptoKit
import Foundation
import Observation
import SSHKit
import Security
import SessionKit
import ThyraKit

struct SecretStore {
    let service: String
    init(service: String = "fun.yubo.thyra.credentials") { self.service = service }

    private func query(_ account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    func data(_ account: String) throws -> Data? {
        var request = query(account)
        request[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        try check(status)
        return result as? Data
    }

    func set(_ data: Data?, for account: String) throws {
        var request = query(account)
        guard let data else {
            let status = SecItemDelete(request as CFDictionary)
            if status != errSecItemNotFound { try check(status) }
            return
        }
        let attrs: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]
        let status = SecItemUpdate(request as CFDictionary, attrs as CFDictionary)
        if status == errSecItemNotFound {
            request.merge(attrs) { _, new in new }
            try check(SecItemAdd(request as CFDictionary, nil))
        } else {
            try check(status)
        }
    }

    private func check(_ status: OSStatus) throws {
        guard status == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
    }

    static func password(_ host: SSHHostProfile) -> String {
        "ssh/\(host.id)/\(host.user)@\(host.host.lowercased()):\(host.port)"
    }
    static func cookie(_ server: ThyraServerProfile) -> String {
        "cookie/\(server.id)/\(server.origin.absoluteString)"
    }

    func identities() throws -> [String] {
        var request: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
        ]
        request[kSecReturnAttributes as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitAll
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return [] }
        try check(status)
        return ((result as? [[String: Any]]) ?? []).compactMap { $0[kSecAttrAccount as String] as? String }
            .filter { $0.hasPrefix("ed25519/") }.sorted()
    }

    func generateIdentity() throws -> String {
        let id = "ed25519/" + UUID().uuidString
        try set(Curve25519.Signing.PrivateKey().rawRepresentation, for: id)
        return id
    }

    func publicKey(id: String) throws -> String {
        guard id.hasPrefix("ed25519/"), let bytes = try data(id) else {
            throw SettingsFailure.invalid("Key unavailable.")
        }
        let key = try Curve25519.Signing.PrivateKey(rawRepresentation: bytes)
        var wire = Data()
        for field in [Data("ssh-ed25519".utf8), key.publicKey.rawRepresentation] {
            withUnsafeBytes(of: UInt32(field.count).bigEndian) { wire.append(contentsOf: $0) }
            wire.append(field)
        }
        return "ssh-ed25519 " + wire.base64EncodedString()
    }
}

// Swift prefers SSHSessionProvider's concrete keys property when the package supplies one.
// The contract-only package still builds and can exercise the editor using a device-local key.
private protocol ContractIdentityFallback {}
extension SSHSessionProvider: ContractIdentityFallback {}
extension ContractIdentityFallback {
    fileprivate var keys: ContractIdentities { .shared }
}

private actor ContractIdentities {
    static let shared = ContractIdentities()
    private let store = SecretStore()
    func generateEd25519() throws -> String { try store.generateIdentity() }
    func ids() throws -> [String] { try store.identities() }
    func authorizedKey(id: String) throws -> String { try store.publicKey(id: id) }
    func remove(id: String) throws { try store.set(nil, for: id) }
}

struct HostIdentities {
    let provider: SSHSessionProvider
    func generate() async throws -> String { try await provider.keys.generateEd25519() }
    func ids() async throws -> [String] { try await provider.keys.ids() }
    func publicKey(_ id: String) async throws -> String { try await provider.keys.authorizedKey(id: id) }
    func remove(_ id: String) async throws { try await provider.keys.remove(id: id) }
}

@MainActor @Observable
final class Credentials: SSHProfileSource, ThyraServerSource {
    enum Question: Equatable {
        case input(SSHPrompt)
        case trust(HostKeyConfirmation)
    }
    struct Request: Identifiable {
        let id: UUID
        let question: Question
        let resume: (String?) -> Void
    }
    let settings: SettingsStore
    let secrets: SecretStore
    private(set) var requests: [Request] = []
    init(settings: SettingsStore, secrets: SecretStore = SecretStore()) {
        self.settings = settings
        self.secrets = secrets
    }
    func profile(id: UUID) async -> SSHHostProfile? { settings.value.hosts.first { $0.id == id } }
    func server(id: UUID) async -> ThyraServerProfile? { settings.value.servers.first { $0.id == id } }
    func authCookie(serverID: UUID) async -> String? {
        guard let server = await server(id: serverID), server.usesAuthCookie else { return nil }
        do {
            if let data = try secrets.data(SecretStore.cookie(server)) { return String(decoding: data, as: UTF8.self) }
        } catch { settings.issue = error.localizedDescription }
        return await ask(
            .input(
                .init(
                    profileName: server.name, message: "Session cookie for \(server.origin.absoluteString)",
                    isSecret: true)))
    }

    func prompt(_ request: SSHPrompt) async -> String? {
        // Never supply a stored login password to an arbitrary interactive challenge.
        let matches = settings.value.hosts.filter { $0.name == request.profileName }
        if matches.count == 1, let host = matches.first, host.auth == .password, request.isSecret,
            ["password", "password:", "password for \(host.user)@\(host.host)".lowercased()].contains(
                request.message.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
        {
            do {
                if let data = try secrets.data(SecretStore.password(host)) {
                    return String(decoding: data, as: UTF8.self)
                }
            } catch { settings.issue = error.localizedDescription }
        }
        return await ask(.input(request))
    }

    func confirmHostKey(_ request: HostKeyConfirmation) async -> Bool { await ask(.trust(request)) == "trust" }

    func ask(_ question: Question) async -> String? {
        let id = UUID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                if Task.isCancelled {
                    continuation.resume(returning: nil)
                    return
                }
                requests.append(Request(id: id, question: question, resume: { continuation.resume(returning: $0) }))
            }
        } onCancel: {
            Task { @MainActor in self.answer(id: id, with: nil) }
        }
    }

    func answer(id: UUID, with value: String?) {
        guard let index = requests.firstIndex(where: { $0.id == id }) else { return }
        requests.remove(at: index).resume(value)
    }
    func cancelAll() {
        let pending = requests
        requests = []
        for request in pending { request.resume(nil) }
    }
}
