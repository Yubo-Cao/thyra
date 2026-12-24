import Foundation
import Observation
import UIKit

/// Release archives use decimal git build counts. Also accept dotted CFBundleVersion values.
struct UpdateBuild: Comparable, Sendable {
    let components: [UInt64]
    var description: String { components.map(String.init).joined(separator: ".") }

    init?(_ value: String) {
        let parts = value.split(separator: ".", omittingEmptySubsequences: false)
        guard (1...3).contains(parts.count) else { return nil }
        var numbers: [UInt64] = []
        for part in parts {
            guard !part.isEmpty, part.utf8.allSatisfy({ (48...57).contains($0) }), let n = UInt64(part)
            else { return nil }
            numbers.append(n)
        }
        while numbers.count > 1 && numbers.last == 0 { numbers.removeLast() }
        components = numbers
    }

    static func < (lhs: Self, rhs: Self) -> Bool { lhs.components.lexicographicallyPrecedes(rhs.components) }
}

struct UpdateInfo: Decodable {
    let bundleID: String
    let build: UpdateBuild
    enum CodingKeys: String, CodingKey { case bundleID = "bundle_id", build }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        bundleID = try values.decode(String.self, forKey: .bundleID)
        let text: String
        if let number = try? values.decode(UInt64.self, forKey: .build) {
            text = String(number)
        } else {
            text = try values.decode(String.self, forKey: .build)
        }
        guard let build = UpdateBuild(text) else {
            throw DecodingError.dataCorruptedError(forKey: .build, in: values, debugDescription: "Invalid build number")
        }
        self.build = build
    }
}

enum DebugHTTP {
    private final class DirectOnly: NSObject, URLSessionTaskDelegate {
        func urlSession(
            _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
        ) {
            completionHandler(nil)
        }
    }

    static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 20
        return URLSession(configuration: config, delegate: DirectOnly(), delegateQueue: nil)
    }()
}

@MainActor @Observable
final class UpdateCheck {
    static let shared = UpdateCheck()
    static let preference = "debug.checkForUpdates"
    static let manifest = URL(string: "itms-services://?action=download-manifest&url=https://art.yubo.fun/a/thyra-ios/manifest.plist")!
    private static let info = URL(string: "https://art.yubo.fun/a/thyra-ios/build-info.json")!
    private static let historyKey = "debug.updateNotices"
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let fetch: @Sendable () async throws -> Data
    @ObservationIgnored private var lastCheck: ContinuousClock.Instant?
    private(set) var inFlight = false
    /// The newer build that is ready to install.
    private(set) var available: UpdateBuild?
    /// Why the last check gave no answer.
    private(set) var failure: String?

    init(defaults: UserDefaults = .standard, fetch: @escaping @Sendable () async throws -> Data = UpdateCheck.download) {
        self.defaults = defaults
        self.fetch = fetch
    }

    private nonisolated static func download() async throws -> Data {
        let (bytes, response) = try await DebugHTTP.session.bytes(from: info)
        defer { bytes.task.cancel() }
        guard (response as? HTTPURLResponse)?.statusCode == 200, response.expectedContentLength <= 4096 else {
            throw URLError(.badServerResponse)
        }
        var data = Data()
        for try await byte in bytes {
            guard data.count < 4096 else { throw URLError(.dataLengthExceedsMaximum) }
            data.append(byte)
        }
        return data
    }

    /// Fetches once across windows. A cancelled scene leaves the daily notice available to the next one.
    /// Asked for by hand, it checks at any time.
    func refresh(running: String, bundleID: String, asked: Bool = false, tick: ContinuousClock.Instant = .now) async {
        guard !inFlight, asked || defaults.object(forKey: Self.preference) as? Bool != false
                && lastCheck.map({ $0.duration(to: tick) >= .seconds(15 * 60) }) ?? true,
            let current = UpdateBuild(running)
        else { return }
        lastCheck = tick
        inFlight = true
        defer { inFlight = false }
        do {
            let data = try await fetch()
            let info = try JSONDecoder().decode(UpdateInfo.self, from: data)
            available = info.bundleID == bundleID && current < info.build ? info.build : nil
            failure = nil
        } catch {
            // A suspended or cancelled check should be eligible on the next activation.
            if Task.isCancelled { lastCheck = nil } else { failure = error.localizedDescription }
        }
    }

    func refresh(asked: Bool) async {
        guard let running = Bundle.main.infoDictionary?["CFBundleVersion"] as? String,
              let bundleID = Bundle.main.bundleIdentifier else { return }
        await refresh(running: running, bundleID: bundleID, asked: asked)
    }

    /// iOS asks once, then installs over the running app. No browser is involved.
    func install() { UIApplication.shared.open(Self.manifest) }

    func takeNotice(now: Date = .now) -> String? {
        guard !Task.isCancelled, defaults.object(forKey: Self.preference) as? Bool != false,
            let build = available?.description
        else { return nil }
        var history = (defaults.dictionary(forKey: Self.historyKey) as? [String: Date] ?? [:])
            .filter { now.timeIntervalSince($0.value) < 86_400 }
        guard history[build] == nil else { return nil }
        history[build] = now
        defaults.set(history, forKey: Self.historyKey)
        return build
    }
}
