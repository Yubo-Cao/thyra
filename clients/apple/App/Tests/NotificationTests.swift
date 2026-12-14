import Foundation
import Testing
import ThyraKit
import UserNotifications
@testable import Thyra

@MainActor @Test func notificationPreferencesAndCategories() throws {
    var options = NotificationOptions()
    options.approval = false
    let saved = try JSONDecoder().decode(NotificationOptions.self, from: JSONEncoder().encode(options))
    #expect(!saved.allows(.agentNeedsApproval))
    #expect(!saved.wire.agent_needs_approval)
    #expect(saved.allows(.message))
    let categories = NotificationDelegate.categories()
    let actions = try #require(categories.first { $0.identifier == "agent_needs_approval" }?.actions)
    #expect(actions.map(\.identifier) == ["approve", "deny"])
    #expect(actions.allSatisfy { $0.options.contains(.authenticationRequired) })
    for kind in ["message", "agent_needs_input"] {
        #expect(categories.first { $0.identifier == kind }?.actions.first is UNTextInputNotificationAction)
    }
    let push = ThyraRPC.NotificationPush(profile_id: "server", badge: 4, notification:
        .init(id: "abc", kind: .message, title: "Question", body: "Choose", message_id: "m"))
    let content = try NotificationResponse.content(push)
    #expect(content.categoryIdentifier == "message")
    #expect(NotificationResponse.decode(content.userInfo)?.notification?.message_id == "m")
    #expect(NotificationResponse.decode([:]) == nil)
}

@MainActor @Test func remoteActionsRejectUnencryptedRoutes() throws {
    let push = ThyraRPC.NotificationPush(profile_id: "server", badge: 0,
        notification: .init(id: "challenge", kind: .agentNeedsApproval, title: "Approve?", body: "Run tests"))
    let content = try NotificationResponse.content(push)
    #expect(NotificationResponse.verified(content, remote: false)?.0.notification?.id == "challenge")
    #expect(NotificationResponse.verified(content, remote: true) == nil)
    content.userInfo["subscription"] = "unknown"
    content.userInfo["ciphertext"] = "bad"
    #expect(NotificationResponse.verified(content, remote: true) == nil)
}

// Encrypted with npm web-push for the public RFC 8291 example receiver.
@MainActor @Test func extensionRendersOnlyAuthenticatedContent() throws {
    let key = try WebPush.decode("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94")
    let auth = try WebPush.decode("BTBZMqHH6r4Tts7J_aSIgg")
    let fixture = ["id": "grant", "name": "Test sender", "profile": "test", "applicationServerKey": "key",
                   "privateKey": key.base64EncodedString(), "auth": auth.base64EncodedString()]
    let grant = try JSONDecoder().decode(PushGrant.self, from: JSONEncoder().encode(fixture))
    let info = ["subscription": "grant", "ciphertext": "_fWPnRs9skdgpL17zuR2SQAAEABBBMSCj06QUqIQ6fjZYTmpqrAvMDYYyyqhnU__u7Acfy9s0Di0iufdCVV3atEt2XZD3heAFIfIvFrEX38gGugUAm0-RWvOvu5pie8JPdWWR-lmF7Rih276T01SGW3QeX-XNqt65uWh_sdXRx1NqDoJ-I6RPCL9WAVW4pO8JvUyGBMuSfczwdZ5fZUy0VNd-nLBZ4E8YTOhkSmNFwCKQm63JD3NWW0CF32wfoRJ9K7FQzaS418VBVqsim53NgofIQVX-HEMBzlN2S_VPjbTzOEP"]
    let content = PushVault.render(info) { [grant] }
    #expect(content.title == "Test sender")
    #expect(content.subtitle == "Command")
    #expect(content.body == "Proceed?")
    #expect(content.badge == 2)
    #expect(content.categoryIdentifier == "agent_needs_approval")
    #expect(content.threadIdentifier.hasPrefix("grant/"))
    let route = NotificationResponse.verified(content, remote: true) { [grant] }
    #expect(route?.0.notification?.id == "one")
    let altered = try #require(content.mutableCopy() as? UNMutableNotificationContent)
    altered.body = "A different command"
    #expect(NotificationResponse.verified(altered, remote: true, grants: { [grant] }) == nil)
    let fallback = PushVault.render(info) { [] }
    #expect(fallback.title == "New notification")
    #expect(fallback.categoryIdentifier.isEmpty)
    #expect(fallback.userInfo.isEmpty)
}
