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
