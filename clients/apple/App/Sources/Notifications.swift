import SwiftUI
import ThyraKit
import UserNotifications

private typealias Push = ThyraRPC.NotificationPush

struct NotificationOptions: Codable, Equatable {
    var finished = true
    var input = true
    var approval = true
    var messages = true

    var enabled: Bool { finished || input || approval || messages }

    var wire: ThyraRPC.NotificationPreferences {
        .init(agent_finished: finished, agent_needs_input: input, agent_needs_approval: approval, message: messages)
    }

    func allows(_ kind: ThyraRPC.NotificationEventKind) -> Bool {
        switch kind {
        case .agentFinished: finished
        case .agentNeedsInput: input
        case .agentNeedsApproval: approval
        case .message: messages
        default: false
        }
    }
}

struct NotificationResponse: Sendable {
    let push: ThyraRPC.NotificationPush
    let action: String
    let text: String?
    var grant: PushGrant? = nil

    // Remote userInfo is controlled by the provider. Only the authenticated record
    // may supply a route, and the displayed prompt must match that record.
    static func verified(_ content: UNNotificationContent, remote: Bool,
                         grants: () throws -> [PushGrant] = PushVault.grants) -> (ThyraRPC.NotificationPush, PushGrant?)? {
        if !remote { return decode(content.userInfo).map { ($0, nil) } }
        guard let (grant, alert) = try? PushVault.open(content.userInfo, grants: grants), let push = alert.push,
              content.title == alert.sender, content.subtitle == alert.title, content.body == alert.body,
              content.categoryIdentifier == alert.category else { return nil }
        return (push, grant)
    }

    static func decode(_ info: [AnyHashable: Any]) -> ThyraRPC.NotificationPush? {
        guard let value = info["thyra"], JSONSerialization.isValidJSONObject(value),
              let data = try? JSONSerialization.data(withJSONObject: value) else { return nil }
        return try? JSONDecoder().decode(ThyraRPC.NotificationPush.self, from: data)
    }

    static func content(_ push: ThyraRPC.NotificationPush) throws -> UNMutableNotificationContent {
        let content = UNMutableNotificationContent()
        guard let event = push.notification else { return content }
        content.userInfo = ["thyra": try JSONSerialization.jsonObject(with: JSONEncoder().encode(push))]
        content.title = event.title
        content.body = event.body
        content.categoryIdentifier = event.kind.rawValue
        if event.priority == .low { content.interruptionLevel = .passive }
        else { content.sound = .default }
        return content
    }
}

final class NotificationDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    static func categories() -> Set<UNNotificationCategory> {
        let options: UNNotificationActionOptions = [.authenticationRequired, .foreground]
        let reply = UNTextInputNotificationAction(identifier: "reply", title: "Reply", options: options,
                                                   textInputButtonTitle: "Send", textInputPlaceholder: "Your reply")
        func category(_ kind: ThyraRPC.NotificationEventKind, _ actions: [UNNotificationAction]) -> UNNotificationCategory {
            .init(identifier: kind.rawValue, actions: actions, intentIdentifiers: [], options: [])
        }
        return [
            category(.agentFinished, []), category(.message, [reply]), category(.agentNeedsInput, [reply]),
            category(.agentNeedsApproval, [
                .init(identifier: "approve", title: "Approve", options: options),
                .init(identifier: "deny", title: "Deny", options: options.union(.destructive))
            ])
        ]
    }

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.setNotificationCategories(Self.categories())
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        PushRelay.shared.token = token.map { String(format: "%02x", $0) }.joined()
    }

    func application(_ application: UIApplication, didReceiveRemoteNotification info: [AnyHashable: Any],
                     fetchCompletionHandler complete: @escaping (UIBackgroundFetchResult) -> Void) {
        guard let (_, alert) = try? PushVault.open(info), let push = alert.push, push.notification == nil else {
            complete(.noData)
            return
        }
        NotificationInbox.shared.badge(push.profile_id, push.badge)
        complete(.newData)
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification)
        async -> UNNotificationPresentationOptions {
        let request = notification.request
        let remote = request.trigger is UNPushNotificationTrigger
        guard let (push, _) = NotificationResponse.verified(request.content, remote: remote) else {
            return remote ? [.banner, .list, .sound] : []
        }
        return await NotificationInbox.shared.present(push, remote: remote)
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let request = response.notification.request
        guard let (push, grant) = NotificationResponse.verified(request.content, remote: request.trigger is UNPushNotificationTrigger)
        else { return }
        let item = NotificationResponse(push: push, action: response.actionIdentifier,
                                        text: (response as? UNTextInputNotificationResponse)?.userText, grant: grant)
        await NotificationInbox.shared.receive(item)
    }
}

@Observable @MainActor
private final class NotificationInbox {
    static let shared = NotificationInbox()
    private static let optionsKey = "notifications.options"
    var options = UserDefaults.standard.data(forKey: optionsKey)
        .flatMap { try? JSONDecoder().decode(NotificationOptions.self, from: $0) } ?? NotificationOptions() {
        didSet { UserDefaults.standard.set(try? JSONEncoder().encode(options), forKey: Self.optionsKey) }
    }
    var allowed = false
    private var asking = false
    private var badges: [String: Int] = [:]
    private var seen: [String] = []
    private var responses: [NotificationResponse] = []
    var message: InboxItem?
    private let device: String = {
        let key = "notifications.device"
        if let id = UserDefaults.standard.string(forKey: key) { return id }
        let id = UUID().uuidString
        UserDefaults.standard.set(id, forKey: key)
        return id
    }()

    func request() async {
        guard !asking else { return }
        asking = true
        defer { asking = false }
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        if settings.authorizationStatus == .notDetermined {
            allowed = (try? await center.requestAuthorization(options: [.alert, .badge, .sound])) == true
        } else {
            allowed = [.authorized, .provisional, .ephemeral].contains(settings.authorizationStatus)
        }
        #if PUSH_RELAY
        if allowed { UIApplication.shared.registerForRemoteNotifications() }
        #endif
    }

    func update(_ model: AppEnvironment) async {
        guard !model.fake else { return }
        let trees = model.workspaces.values.filter { $0.state == .connected }
        #if !PUSH_RELAY
        guard !trees.isEmpty else { return }
        #endif
        if model.active { await request() }
        guard !Task.isCancelled else { return }
        badges = badges.filter { id, _ in model.settings.value.servers.contains { $0.id.uuidString == id } }
        for tree in trees {
            let id = tree.serverID.uuidString
            guard let profile = model.settings.value.servers.first(where: { $0.id == tree.serverID }) else { continue }
            tree.onNotification = { [weak self] push in
                guard push.profile_id == id else { return }
                self?.local(push, sender: profile.name)
            }
            let windows = WindowDirectory.shared.windows.allObjects.filter(\.active)
            let viewing = windows.compactMap { $0.viewingPane(server: tree.serverID) }
            let prefs = allowed ? options : NotificationOptions(finished: false, input: false, approval: false, messages: false)
            var subscription: ThyraRPC.RelaySubscription?
            #if PUSH_RELAY
            if let grant = PushRelay.shared.grant(for: profile) {
                subscription = try? grant.subscription(relay: PushVault.relay)
            }
            #endif
            let params = ThyraRPC.BridgeNotificationsRegisterParams(
                device_id: device, profile_id: id, subscription: subscription, preferences: prefs.wire,
                foreground: !windows.isEmpty, viewing: viewing)
            do {
                let result = try await tree.registerNotifications(params)
                if !Task.isCancelled { badge(id, result.badge) }
                if subscription != nil && prefs.enabled && !result.relay {
                    PushRelay.shared.notice = profile.name + " has Web Push disabled."
                }
            } catch {
                if !Task.isCancelled && subscription != nil {
                    PushRelay.shared.notice = "Registration failed on " + profile.name + ". Check its relay origin and reconnect."
                }
            }
        }
        drain()
    }

    func badge(_ profile: String, _ value: Int) {
        badges[profile] = value
        let count = badges.values.reduce(0, +)
        Task { try? await UNUserNotificationCenter.current().setBadgeCount(count) }
    }

    private func local(_ push: Push, sender: String) {
        badge(push.profile_id, push.badge)
        guard let event = push.notification, allowed, options.allows(event.kind), !seen.contains(push.profile_id + "/" + event.id),
              let content = try? NotificationResponse.content(push) else { return }
        let key = push.profile_id + "/" + event.id
        seen = Array((seen + [key]).suffix(128))
        content.subtitle = sender
        UNUserNotificationCenter.current().add(.init(identifier: key, content: content, trigger: nil))
    }

    func present(_ push: Push, remote: Bool) -> UNNotificationPresentationOptions {
        let windows = WindowDirectory.shared.windows.allObjects
        guard let server = UUID(uuidString: push.profile_id),
              windows.contains(where: { $0.workspaces[server] != nil }) else { return [] }
        badge(push.profile_id, push.badge)
        guard let event = push.notification, options.allows(event.kind) else { return [] }
        if remote {
            let key = push.profile_id + "/" + event.id
            guard !seen.contains(key) else { return [] }
            seen = Array((seen + [key]).suffix(128))
        }
        if let pane = event.target?.pane_id, windows.contains(where: { $0.viewingPane(server: server) == pane }) { return [] }
        return event.priority == .low ? [.banner, .list] : [.banner, .list, .sound]
    }

    func forget(_ key: PaneKey) {
        Task {
            let center = UNUserNotificationCenter.current()
            let delivered = await center.deliveredNotifications()
            let ids = delivered.compactMap { notification -> String? in
                let request = notification.request
                guard let (push, _) = NotificationResponse.verified(request.content,
                    remote: request.trigger is UNPushNotificationTrigger),
                    UUID(uuidString: push.profile_id) == key.server,
                    push.notification?.target?.pane_id == key.pane else { return nil }
                return request.identifier
            }
            center.removeDeliveredNotifications(withIdentifiers: ids)
        }
    }

    func receive(_ response: NotificationResponse) {
        responses.append(response)
        drain()
    }

    private func drain() {
        for response in responses {
            guard let server = UUID(uuidString: response.push.profile_id),
                  let model = WindowDirectory.shared.windows.allObjects.first(where: {
                      $0.active && $0.workspaces[server]?.state == .connected
                  }), let tree = model.workspaces[server], let event = response.push.notification else { continue }
            responses.removeAll { $0.push.profile_id == response.push.profile_id && $0.push.notification?.id == event.id }
            Task {
                do {
                    if let grant = response.grant {
                        guard let profile = model.settings.value.servers.first(where: { $0.id == server }),
                              PushRelay.shared.grant(for: profile)?.id == grant.id,
                              try await tree.notificationKey() == grant.applicationServerKey else {
                            throw WebPushError.wrongProfile
                        }
                    }
                    if response.action == UNNotificationDefaultActionIdentifier {
                        model.panel = nil
                        if let target = event.target, let profile = model.settings.value.servers.first(where: { $0.id == server }) {
                            if let pane = try? await tree.notificationPane(target) { model.showPane(pane, on: profile) }
                            else {
                                model.routeMissingNotification(server: server, workspace: target.workspace_id)
                            }
                        }
                        if let id = event.message_id {
                            message = InboxItem(id: id, model: model, tree: tree, value: try await tree.openMessage(id))
                        }
                    } else if let id = event.message_id, response.action == "reply", let text = response.text {
                        try await tree.answerMessage(id, reply: text)
                    } else {
                        try await tree.answerPrompt(event, action: .init(rawValue: response.action), text: response.text)
                    }
                } catch { model.error = "Notification action failed. " + error.localizedDescription }
            }
        }
    }
}

extension AppEnvironment {
    func forgetNotifications(_ key: PaneKey) { NotificationInbox.shared.forget(key) }

    func routeMissingNotification(server: UUID, workspace: String) {
        if navigation.enqueueIfMoving({ $0.routeMissingNotification(server: server, workspace: workspace) }) { return }
        land(in: destinations.first { $0.server.id == server && $0.workspace.id == workspace })
    }
}

private extension AppEnvironment {
    func viewingPane(server: UUID) -> String? {
        guard active, panel == nil, let tab = current, !tab.ended, tab.presented,
              tab.session.descriptor.profileID == server else { return nil }
        return pane(for: tab)?.paneID
    }
}

struct NotificationHost: ViewModifier {
    let model: AppEnvironment
    @State private var inbox = NotificationInbox.shared

    private struct Subscription: Equatable {
        var active: Bool
        var panes: [UUID: String]
        var revision: Int
        var options: NotificationOptions
    }

    func body(content: Content) -> some View {
        let panes = model.workspaces.filter { $0.value.state == .connected }.keys
        let subscription = Subscription(active: model.active, panes: Dictionary(uniqueKeysWithValues:
            panes.map { ($0, model.viewingPane(server: $0) ?? "") }), revision: PushRelay.shared.revision, options: inbox.options)
        content.task(id: subscription) { await inbox.update(model) }
            .sheet(item: Binding(get: { inbox.message?.model === model ? inbox.message : nil },
                                 set: { inbox.message = $0 })) { item in
                MessageDetail(item: item)
            }
    }
}

struct NotificationSettings: View {
    let model: AppEnvironment
    @Bindable private var inbox = NotificationInbox.shared
    var body: some View {
        Section("Notifications") {
            Toggle("Agent Finished", isOn: $inbox.options.finished)
            Toggle("Questions", isOn: $inbox.options.input)
            Toggle("Approvals", isOn: $inbox.options.approval)
            Toggle("Messages", isOn: $inbox.options.messages)
            #if PUSH_RELAY
            NavigationLink("Push Senders") { GrantSettings(model: model) }
            #endif
            if !inbox.allowed, let url = URL(string: UIApplication.openNotificationSettingsURLString) {
                Link("Notification Settings", destination: url)
            }
        }
    }
}

private struct InboxItem: Identifiable {
    let id: String
    let model: AppEnvironment
    let tree: ThyraWorkspaceModel
    let value: ThyraRPC.BridgeMessageOpenResult
}

private struct MessageDetail: View {
    let item: InboxItem
    @Environment(\.dismiss) private var dismiss
    @State private var answer = ""
    @State private var sending = false
    @State private var failure: String?
    var body: some View {
        NavigationStack {
            Form {
                Section { Text(item.value.body).textSelection(.enabled) } header: { Text(item.value.title) }
                Section("Reply") {
                    if let reply = item.value.reply { Text(reply) }
                    else {
                        ForEach(Array((item.value.choices ?? []).enumerated()), id: \.offset) { _, choice in
                            Button(choice) { answer = choice }
                        }
                        TextField("Your reply", text: $answer, axis: .vertical)
                        Button("Send") {
                            sending = true
                            Task {
                                do { try await item.tree.answerMessage(item.id, reply: answer); dismiss() }
                                catch { failure = error.localizedDescription; sending = false }
                            }
                        }.disabled(sending || answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        if let failure { Text(failure).foregroundStyle(.red) }
                    }
                }
            }
            .navigationTitle("Message")
            .toolbar { Button("Close") { dismiss() } }
        }
    }
}
