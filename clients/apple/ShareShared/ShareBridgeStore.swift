import Foundation
import Security
import SessionKit
import ThyraKit

/// Shared Keychain bridge between the Thyra app and its iOS Share Extension.
/// Uses the team-scoped Keychain Access Group `$(AppIdentifierPrefix)fun.yubo.thyra.share`
/// (resolved from Info.plist `ShareKeychainAccessGroup`), so the Share Extension can connect
/// directly to the user's Thyra server and stream uploads without requiring an App Group container.
struct ShareBridgeStore: Sendable {
    struct Snapshot: Codable, Sendable, Equatable {
        var servers: [ThyraServerProfile]
        var preferredServerID: UUID?
        var preferredWorkspaceID: String?
        var preferredPaneID: String?
        var preferredDirectory: String?
        var updatedAt: Date
    }

    static let shared = ShareBridgeStore(
        service: "fun.yubo.thyra.share",
        accessGroup: resolvedAccessGroup()
    )

    let service: String
    let accessGroup: String?

    init(service: String = "fun.yubo.thyra.share", accessGroup: String? = nil) {
        self.service = service
        if let accessGroup, !accessGroup.isEmpty, !accessGroup.contains("$(") {
            self.accessGroup = accessGroup
        } else {
            self.accessGroup = nil
        }
    }

    static func resolvedAccessGroup(bundle: Bundle = .main) -> String? {
        guard let value = bundle.object(forInfoDictionaryKey: "ShareKeychainAccessGroup") as? String,
              !value.isEmpty, !value.contains("$(") else { return nil }
        return value
    }

    private func baseQuery(_ account: String) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        if let accessGroup {
            query[kSecAttrAccessGroup as String] = accessGroup
        }
        return query
    }

    func rawData(_ account: String) throws -> Data? {
        var query = baseQuery(account)
        query[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
        }
        return result as? Data
    }

    func setRawData(_ data: Data?, for account: String) throws {
        var query = baseQuery(account)
        guard let data else {
            let status = SecItemDelete(query as CFDictionary)
            if status != errSecSuccess && status != errSecItemNotFound {
                throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
            }
            return
        }
        let attrs: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let status = SecItemUpdate(query as CFDictionary, attrs as CFDictionary)
        if status == errSecSuccess { return }
        if status == errSecItemNotFound {
            query.merge(attrs) { _, new in new }
            let added = SecItemAdd(query as CFDictionary, nil)
            guard added == errSecSuccess else {
                throw NSError(domain: NSOSStatusErrorDomain, code: Int(added))
            }
            return
        }
        throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
    }

    // MARK: - Snapshot & Credentials

    private static let snapshotAccount = "snapshot"

    static func cookieAccount(for server: ThyraServerProfile) -> String {
        "cookie/\(server.id.uuidString)/\(server.origin.absoluteString)"
    }

    static func tailnetAccount(for server: ThyraServerProfile) -> String {
        "tailnet/\(server.id.uuidString)/\(server.origin.absoluteString)"
    }

    func loadSnapshot() -> Snapshot? {
        guard let data = try? rawData(Self.snapshotAccount) else { return nil }
        return try? JSONDecoder().decode(Snapshot.self, from: data)
    }

    func saveSnapshot(_ snapshot: Snapshot) throws {
        let data = try JSONEncoder().encode(snapshot)
        try setRawData(data, for: Self.snapshotAccount)
    }

    func loadCookie(for server: ThyraServerProfile) -> String? {
        guard let data = try? rawData(Self.cookieAccount(for: server)) else { return nil }
        return String(decoding: data, as: UTF8.self)
    }

    func saveCookie(_ cookie: String?, for server: ThyraServerProfile) throws {
        try setRawData(cookie.map { Data($0.utf8) }, for: Self.cookieAccount(for: server))
    }

    func loadTailnetSession(for server: ThyraServerProfile) -> TailnetSignIn.Session? {
        guard let data = try? rawData(Self.tailnetAccount(for: server)) else { return nil }
        return try? JSONDecoder().decode(TailnetSignIn.Session.self, from: data)
    }

    func saveTailnetSession(_ session: TailnetSignIn.Session?, for server: ThyraServerProfile) throws {
        let encoded = try session.map { try JSONEncoder().encode($0) }
        try setRawData(encoded, for: Self.tailnetAccount(for: server))
    }

    func removeCredentials(for server: ThyraServerProfile) {
        try? setRawData(nil, for: Self.cookieAccount(for: server))
        try? setRawData(nil, for: Self.tailnetAccount(for: server))
    }
}

/// `ThyraServerSource` implementation used by the Share Extension, backed by `ShareBridgeStore`.
struct ShareBridgeServerSource: ThyraServerSource {
    let servers: [ThyraServerProfile]
    let store: ShareBridgeStore

    init(servers: [ThyraServerProfile], store: ShareBridgeStore = .shared) {
        self.servers = servers
        self.store = store
    }

    func server(id: UUID) async -> ThyraServerProfile? {
        servers.first { $0.id == id }
    }

    func authCookie(serverID: UUID) async -> String? {
        guard let server = servers.first(where: { $0.id == serverID }), server.usesAuthCookie else { return nil }
        return store.loadCookie(for: server)
    }

    func tailnetSession(for server: ThyraServerProfile) async throws -> TailnetSignIn.Session? {
        store.loadTailnetSession(for: server)
    }

    func saveTailnetSession(_ session: TailnetSignIn.Session?, for server: ThyraServerProfile) async throws {
        try store.saveTailnetSession(session, for: server)
    }
}
