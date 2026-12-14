import ThyraKit
import UserNotifications

final class NotificationService: UNNotificationServiceExtension {
    // Work is synchronous and local. APNs supplies the same safe fallback on timeout.
    override func didReceive(_ request: UNNotificationRequest,
                             withContentHandler complete: @escaping (UNNotificationContent) -> Void) {
        complete(PushVault.render(request.content.userInfo))
    }
}
