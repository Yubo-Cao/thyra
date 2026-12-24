import Foundation
import Security
import ThyraKit
import UserNotifications

enum PushVault {
    static let group = "group.fun.yubo.thyra"
    static let relay = Bundle.main.object(forInfoDictionaryKey: "PushRelayOrigin") as? String ?? ""
    private static func query(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "fun.yubo.thyra.push",
         kSecAttrAccount as String: account, kSecAttrAccessGroup as String: group]
    }

    static func load<T: Decodable>(_ account: String, as: T.Type) throws -> T? {
        var attrs = query(account)
        attrs[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(attrs as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw WebPushError.unavailable }
        return try JSONDecoder().decode(T.self, from: data)
    }

    static func save(_ account: String, _ value: some Encodable) throws {
        let attrs = query(account)
        let update: [String: Any] = [
            kSecValueData as String: try JSONEncoder().encode(value),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        let status = SecItemUpdate(attrs as CFDictionary, update as CFDictionary)
        if status == errSecSuccess { return }
        guard status == errSecItemNotFound,
              SecItemAdd(attrs.merging(update) { _, new in new } as CFDictionary, nil) == errSecSuccess
        else { throw WebPushError.unavailable }
    }

    static func grants() throws -> [PushGrant] {
        try load(relay + "/grants", as: [PushGrant].self) ?? []
    }

    static func open(_ info: [AnyHashable: Any], grants: () throws -> [PushGrant] = PushVault.grants) throws -> (PushGrant, PushPresentation) {
        guard let id = info["subscription"] as? String, let ciphertext = info["ciphertext"] as? String,
              let grant = try grants().first(where: { $0.id == id }) else { throw WebPushError.unavailable }
        return (grant, try grant.open(ciphertext))
    }

    static func render(_ info: [AnyHashable: Any], grants: () throws -> [PushGrant] = PushVault.grants) -> UNNotificationContent {
        let content = UNMutableNotificationContent()
        content.title = "New notification"
        guard let ciphertext = info["ciphertext"] as? String,
              let (grant, alert) = try? open(info, grants: grants),
              alert.push == nil || alert.push?.notification != nil else { return content }
        content.userInfo = ["subscription": grant.id, "ciphertext": ciphertext]
        content.title = alert.sender
        content.subtitle = alert.title
        content.body = alert.body
        content.threadIdentifier = alert.thread
        content.categoryIdentifier = alert.category
        if let badge = alert.push?.badge { content.badge = NSNumber(value: badge) }
        PushUrgency.apply(alert.push?.notification?.priority, to: content)
        return content
    }
}

enum PushUrgency {
    /// High breaks through Focus in builds signed for it, and is a normal alert in the others.
    static func apply(_ priority: ThyraRPC.NotificationEventPriority?, to content: UNMutableNotificationContent) {
        switch priority {
        case .low: content.interruptionLevel = .passive
        case .high:
            content.interruptionLevel = .timeSensitive
            content.sound = .default
        default: content.sound = .default
        }
    }
}
