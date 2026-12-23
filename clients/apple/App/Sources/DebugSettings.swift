import SwiftUI

@MainActor @Observable
final class DebugSettings {
    static let shared = DebugSettings()
    private static let enableKey = "debug.remoteLogging"
    private static let urlKey = "debug.collector"
    private(set) var status = "Waiting for events"
    private(set) var endpoint: String
    private(set) var sending: Bool
    let delivery: RemoteLogDelivery
    private let changes = AsyncStream<URL?>.makeStream()

    private init() {
        let defaults = UserDefaults.standard
        endpoint = defaults.string(forKey: Self.urlKey) ?? (Distribution.testFlight ? "" : RemoteLogEndpoint.standard)
        #if targetEnvironment(simulator) || TESTFLIGHT
            let initial = false
        #else
            let initial = true
        #endif
        sending = defaults.object(forKey: Self.enableKey) as? Bool ?? initial
        let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "unknown"
        let context = RemoteLogContext(device: UIDevice.current.name, build: build)
        let file = URL.applicationSupportDirectory.appending(path: "Diagnostics/events.sqlite")
        delivery = RemoteLogDelivery(file: file, context: context) { message in
            Task { @MainActor in DebugSettings.shared.status = message }
        }
        let destination = sending ? RemoteLogEndpoint.parse(endpoint) : nil
        Task.detached(priority: .utility) { [delivery, changes] in
            await delivery.configure(destination)
            Task {
                for await event in Logger.events.stream { await delivery.record(event) }
            }
            for await url in changes.stream {
                await delivery.configure(url)
                await delivery.record(.init(name: "logging.configured"))
            }
        }
        RemoteLogDiagnostics.start()
        Logger.log("app.launch")
    }

    func configure(sending: Bool, endpoint: String) {
        guard let url = RemoteLogEndpoint.parse(endpoint) else { return }
        self.sending = sending
        self.endpoint = endpoint
        UserDefaults.standard.set(endpoint, forKey: Self.urlKey)
        UserDefaults.standard.set(sending, forKey: Self.enableKey)
        changes.continuation.yield(sending ? url : nil)
    }

    func sceneChanged(_ phase: ScenePhase) {
        switch phase {
        case .active: Logger.log("scene.active")
        case .background: Logger.log("scene.background")
        default: break
        }
    }
}
