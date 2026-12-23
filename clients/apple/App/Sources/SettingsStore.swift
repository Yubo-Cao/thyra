import CryptoKit
import Darwin
import Foundation
import Observation
import SessionKit
import TerminalKit
import ThyraKit

enum PromptComposerMode: String, Codable, CaseIterable, Sendable { case automatic, manual, off }
enum VoiceInputMode: String, Codable, CaseIterable, Sendable { case automatic, fastUpload, liveStream }
/// The terminal's connection status pill. Auto-hide shows a change briefly; a lost connection stays visible.
enum ConnectionIndicatorMode: String, Codable, CaseIterable, Sendable { case autoHide, always, hidden }

/// Whether this copy came through TestFlight (project-testflight.yml), so for people other than its author.
enum Distribution {
    #if TESTFLIGHT
        static let testFlight = true
    #else
        static let testFlight = false
    #endif
}

struct AppSettings: Codable, Equatable {
    private static let oldSeeds = [
        ThyraServerProfile(
            id: UUID(uuidString: "0E621C5C-7FB5-4AD2-87B9-91AB17DD5050")!,
            name: "kitu", origin: URL(string: "https://thyra.yubo.fun")!),
        ThyraServerProfile(
            id: UUID(uuidString: "E4C3FD3E-978A-49C0-A577-16A14D394351")!,
            name: "dev", origin: URL(string: "https://dev.yubo.fun")!),
    ]
    static let seededServers = [
        ThyraServerProfile(id: oldSeeds[0].id, name: "kitu", origin: oldSeeds[1].origin)
    ]
    static let formerDevID = oldSeeds[1].id
    // Once saved, an intentional edit back to the public listener must stick.
    private var serverSeedVersion = 2
    private var softKeysVersion = 1
    private static let oldStandardKeys = [
        "Escape", "Control", "Option", "Tab", "ArrowLeft", "ArrowDown", "ArrowUp", "ArrowRight", "|", "~", "/", "-",
    ]
    static let standardKeys = [
        "Escape", "Control", "Option", "Shift", "Tab", "ArrowLeft", "ArrowDown", "ArrowUp", "ArrowRight", "|", "~", "/", "-",
    ]
    var servers = Distribution.testFlight ? [] : seededServers
    var hosts: [SSHHostProfile] = []
    var appearance = TerminalAppearance()
    var softKeys = standardKeys

    // Keep the swipeable arrow pad when the four arrows are together in their
    // usual order. Custom layouts can move or remove individual arrows.
    var accessoryKeys: [AccessoryKey] {
        let arrows = ["ArrowLeft", "ArrowDown", "ArrowUp", "ArrowRight"]
        let labels = ["Escape": "Esc", "Enter": "\u{21b5}", "ArrowLeft": "\u{2190}", "ArrowDown": "\u{2193}",
                      "ArrowUp": "\u{2191}", "ArrowRight": "\u{2192}"]
        var keys = softKeys[...]
        var result: [AccessoryKey] = []
        while let key = keys.first {
            if keys.starts(with: arrows) {
                result.append(.arrowPad)
                keys = keys.dropFirst(arrows.count)
                continue
            }
            keys = keys.dropFirst()
            switch key {
            case "Control": result.append(.control)
            case "Option": result.append(.alt)
            case "Shift": result.append(.shift)
            default:
                result.append(.key(label: labels[key] ?? key, key: .init(key: key, code: key.count == 1 ? nil : key)))
            }
        }
        return result
    }

    var keybindings = AppCommand.bindings
    var prefix = "ctrl+opt+cmd"
    var showSessionTabs = false
    var keepAwake = true
    var hapticBell = true
    var microphone = MicrophoneChoice.automatic
    var promptComposer = PromptComposerMode.automatic
    /// With a hardware keyboard, a shown composer takes what is typed while
    /// nothing else has the keyboard.
    var composerTakesTyping = true
    var predictiveEcho = PredictiveEchoMode.always
    var lowBandwidthMode = false
    var voiceInputMode = VoiceInputMode.automatic
    var connectionIndicator = ConnectionIndicatorMode.autoHide
    init() {}

    enum CodingKeys: String, CodingKey {
        case serverSeedVersion, softKeysVersion, servers, hosts, appearance, softKeys, keybindings, prefix, keepAwake, hapticBell
        case microphone, showSessionTabs
        case predictiveEcho = "localEcho"
        case promptComposer, composerTakesTyping, lowBandwidthMode, voiceInputMode, connectionIndicator
    }
    private enum LegacyKey: CodingKey { case useHeadsetMicrophone, predictiveEcho }
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        servers = try values.decodeIfPresent([ServerEntry].self, forKey: .servers)?.map(\.value) ?? servers
        hosts = try values.decodeIfPresent([HostEntry].self, forKey: .hosts)?.map(\.value) ?? hosts
        guard Set(servers.map(\.id)).count == servers.count, Set(hosts.map(\.id)).count == hosts.count else {
            throw SettingsFailure.invalid("Profile IDs must be unique.")
        }
        if let version = try values.decodeIfPresent(Int.self, forKey: .serverSeedVersion) {
            serverSeedVersion = version
        } else if let index = servers.firstIndex(of: Self.oldSeeds[0]) {
            servers[index] = Self.seededServers[0]
            servers.removeAll { $0 == Self.oldSeeds[1] }
        } else if servers.contains(Self.seededServers[0]) {
            servers.removeAll { $0 == Self.oldSeeds[1] }
        } else if let index = servers.firstIndex(of: Self.oldSeeds[1]),
                  !servers.contains(where: { $0.id == Self.oldSeeds[0].id }) {
            servers[index].name = "kitu"
        }
        if values.contains(.appearance) {
            let a = try values.nestedContainer(keyedBy: AppearanceKey.self, forKey: .appearance)
            appearance.fontName = try a.decodeIfPresent(String.self, forKey: .fontName) ?? appearance.fontName
            appearance.fontSize = min(
                48, max(8, try a.decodeIfPresent(Double.self, forKey: .fontSize) ?? appearance.fontSize))
            if let floor = try a.decodeIfPresent(Double.self, forKey: .minimumFollowFontSize) {
                appearance.minimumFollowFontSize = min(48, max(8, floor))
            }
            appearance.theme = try a.decodeIfPresent(String.self, forKey: .theme) ?? appearance.theme
            appearance.cursorStyle =
                try a.decodeIfPresent(TerminalAppearance.CursorStyle.self, forKey: .cursorStyle)
                ?? appearance.cursorStyle
            appearance.cursorBlinks = try a.decodeIfPresent(Bool.self, forKey: .cursorBlinks) ?? appearance.cursorBlinks
            appearance.optionIsMeta = try a.decodeIfPresent(Bool.self, forKey: .optionIsMeta) ?? appearance.optionIsMeta
            appearance.scrollbackLines = max(
                0, try a.decodeIfPresent(Int.self, forKey: .scrollbackLines) ?? appearance.scrollbackLines)
        }
        softKeys = try values.decodeIfPresent([String].self, forKey: .softKeys) ?? softKeys
        // Once saved, intentionally removing just Shift must stick.
        if !values.contains(.softKeysVersion), softKeys == Self.oldStandardKeys {
            softKeys = Self.standardKeys
        }
        keybindings.merge(try values.decodeIfPresent([String: String].self, forKey: .keybindings) ?? [:]) { _, new in
            new
        }
        // Prior builds persisted the entire default key map.
        if keybindings["search"] == "cmd+k" && keybindings["clear"] == "cmd+k" {
            keybindings["search"] = AppCommand.bindings["search"]
        }
        hapticBell = try values.decodeIfPresent(Bool.self, forKey: .hapticBell) ?? hapticBell
        promptComposer = try values.decodeIfPresent(PromptComposerMode.self, forKey: .promptComposer) ?? promptComposer
        composerTakesTyping = try values.decodeIfPresent(Bool.self, forKey: .composerTakesTyping) ?? composerTakesTyping
        // Earlier builds wrote their default, automatic, as if it were a choice.
        let old = try decoder.container(keyedBy: LegacyKey.self)
            .decodeIfPresent(PredictiveEchoMode.self, forKey: .predictiveEcho)
        predictiveEcho = try values.decodeIfPresent(PredictiveEchoMode.self, forKey: .predictiveEcho)
            ?? (old == .off ? .off : .always)
        lowBandwidthMode = try values.decodeIfPresent(Bool.self, forKey: .lowBandwidthMode) ?? lowBandwidthMode
        voiceInputMode = try values.decodeIfPresent(VoiceInputMode.self, forKey: .voiceInputMode) ?? voiceInputMode
        connectionIndicator =
            try values.decodeIfPresent(ConnectionIndicatorMode.self, forKey: .connectionIndicator) ?? connectionIndicator
        if let input = try values.decodeIfPresent(MicrophoneChoice.self, forKey: .microphone) {
            microphone = input
        } else {
            let legacy = try decoder.container(keyedBy: LegacyKey.self)
            if try legacy.decodeIfPresent(Bool.self, forKey: .useHeadsetMicrophone) == false { microphone = .builtIn }
        }
        prefix = try values.decodeIfPresent(String.self, forKey: .prefix) ?? prefix
        showSessionTabs = try values.decodeIfPresent(Bool.self, forKey: .showSessionTabs) ?? false
        keepAwake = try values.decodeIfPresent(Bool.self, forKey: .keepAwake) ?? keepAwake
    }
    private enum AppearanceKey: String, CodingKey {
        case fontName, fontSize, minimumFollowFontSize, theme, cursorStyle, cursorBlinks, scrollbackLines, optionIsMeta
    }
}

private func profileID(_ seed: String) -> UUID {
    let b = Array(SHA256.hash(data: Data(seed.utf8)))
    return UUID(
        uuid: (b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]))
}

private struct ServerEntry: Decodable {
    let id: UUID?, name: String?, origin: URL, usesAuthCookie: Bool?
    var value: ThyraServerProfile {
        .init(
            id: id ?? profileID(origin.absoluteString), name: name ?? origin.host ?? "Server",
            origin: origin, usesAuthCookie: usesAuthCookie ?? false)
    }
}

private struct HostEntry: Decodable {
    let id: UUID?, host: String, user: String?, name: String?, port: Int?, auth: SSHHostProfile.Auth?
    let startupCommand: String?, jumpHostID: UUID?, localForwards: [PortForward]?, environment: [String: String]?,
        vscodeCommand: String?
    var value: SSHHostProfile {
        .init(
            id: id ?? profileID("\(user ?? "")@\(host):\(port ?? 22)/\(name ?? host)"),
            name: name ?? host, host: host, port: port ?? 22, user: user ?? "", auth: auth ?? .automatic,
            startupCommand: startupCommand, jumpHostID: jumpHostID, localForwards: localForwards ?? [],
            environment: environment ?? [:], vscodeCommand: vscodeCommand)
    }
}

enum SettingsFailure: LocalizedError {
    case invalid(String)
    var errorDescription: String? {
        switch self {
        case .invalid(let text): text
        }
    }
}

@MainActor @Observable
final class SettingsStore {
    let file: URL
    // Disclosure is local to this installation, outside the portable settings file.
    private static let disclosureKey = "collapsedWorkspaces"
    var collapsedWorkspaces = Set(UserDefaults.standard.stringArray(forKey: disclosureKey) ?? []) {
        didSet { UserDefaults.standard.set(Array(collapsedWorkspaces), forKey: Self.disclosureKey) }
    }
    private(set) var value = AppSettings()
    var issue: String?
    @ObservationIgnored private var directoryWatcher: DispatchSourceFileSystemObject?
    @ObservationIgnored private var fileWatcher: DispatchSourceFileSystemObject?
    @ObservationIgnored private var previous: Data?

    init(file: URL, seed: Data? = nil) {
        self.file = file
        do {
            try FileManager.default.createDirectory(
                at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            if !FileManager.default.fileExists(atPath: file.path) {
                try (seed ?? Self.encode(value)).write(to: file, options: .atomic)
            }
            try read()
        } catch { issue = error.localizedDescription }
        directoryWatcher = watch(file.deletingLastPathComponent()) { [weak self] in self?.reopenFile() }
        reopenFile()
    }

    private static func encode(_ value: AppSettings) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return try encoder.encode(value)
    }

    private func read() throws {
        let data = try Data(contentsOf: file)
        guard data != previous else { return }
        value = try JSONDecoder().decode(AppSettings.self, from: data)
        previous = data
        issue = nil
    }

    func reload() {
        do { try read() } catch { issue = error.localizedDescription }
    }

    @discardableResult
    func edit(_ change: (inout AppSettings) -> Void) -> Bool {
        do {
            // A Files edit may have landed before its change notification.
            try read()
            var next = value
            change(&next)
            let data = try Self.encode(next)
            try data.write(to: file, options: .atomic)
            value = next
            previous = data
            issue = nil
            return true
        } catch {
            issue = error.localizedDescription
            return false
        }
    }

    private func reopenFile() {
        fileWatcher?.cancel()
        fileWatcher = watch(file) { [weak self] in self?.reload() }
        reload()
    }

    private func watch(_ url: URL, changed: @escaping @MainActor @Sendable () -> Void)
        -> DispatchSourceFileSystemObject?
    {
        let fd = open(url.path, O_EVTONLY)
        guard fd >= 0 else { return nil }
        let source = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: fd, eventMask: [.write, .rename, .delete], queue: .main)
        source.setEventHandler { MainActor.assumeIsolated { changed() } }
        source.setCancelHandler { Darwin.close(fd) }
        source.resume()
        return source
    }

    isolated deinit {
        directoryWatcher?.cancel()
        fileWatcher?.cancel()
    }
}
