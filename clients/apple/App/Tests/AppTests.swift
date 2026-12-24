import AVFAudio
import CryptoKit
import Foundation
import SSHKit
import SessionKit
import Testing
import TerminalKit
import ThyraKit
import UIKit

@testable import Thyra

private func decode(_ json: String) throws -> AppSettings {
    try JSONDecoder().decode(AppSettings.self, from: Data(json.utf8))
}

@Test func settingsDecodePartialNestedValuesAndRoundTrip() throws {
    let json =
        #"{"hosts":[{"host":"box"}],"servers":[{"origin":"https://example.org"}],"appearance":{"fontSize":18},"keybindings":{"close":"ctrl+w"},"newField":123}"#
    let settings = try decode(json)
    #expect(settings.servers[0].name == "example.org")
    #expect(settings.hosts[0].port == 22)
    #expect(settings.appearance.fontSize == 18)
    #expect(settings.appearance.optionIsMeta)
    #expect(settings.keybindings["close"] == "ctrl+w")
    #expect(settings.keybindings["new"] == "cmd+t")
    #expect(try decode(json) == settings)
    #expect(try JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(settings)) == settings)
    #expect(try decode(#"{"servers":[]}"#).servers.isEmpty)
    #expect(try decode("{}").servers.map(\.name) == ["kitu"])
    #expect(throws: (any Error).self) { try decode(#"{"hosts":[{"host":"x"},{"host":"x"}]}"#) }
}

@MainActor @Test func settingsMergeExternalEditAndPreserveMalformedFile() throws {
    let file = URL.temporaryDirectory.appending(path: UUID().uuidString).appending(path: "settings.json")
    defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    let store = SettingsStore(file: file)
    try Data(#"{"keepAwake": false}"#.utf8).write(to: file, options: .atomic)
    #expect(store.edit { $0.softKeys = ["Tab"] })
    #expect(!store.value.keepAwake)
    #expect(try decode(String(contentsOf: file, encoding: .utf8)) == store.value)
    try Data("{".utf8).write(to: file, options: .atomic)
    #expect(!store.edit { $0.servers = [] })
    #expect(store.value.servers.count == 1)
    #expect(try String(contentsOf: file, encoding: .utf8) == "{")
}

@MainActor @Test func settingsWatcherObservesReplacementAndInPlaceWrite() async throws {
    let file = URL.temporaryDirectory.appending(path: UUID().uuidString).appending(path: "settings.json")
    defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    let store = SettingsStore(file: file)
    for (value, atomic) in [(false, true), (true, false)] {
        try Data("{\"keepAwake\":\(value)}".utf8).write(to: file, options: atomic ? .atomic : [])
        let timeout = ContinuousClock.now + .seconds(3)
        while store.value.keepAwake != value && .now < timeout { try await Task.sleep(for: .milliseconds(10)) }
        #expect(store.value.keepAwake == value)
    }
}

@Test func chordsMatchSemanticKeysAndLeaveOtherInputAlone() throws {
    let prefix = "ctrl+opt+cmd"
    for command in AppCommand.all { #expect(Chord(command.chord, prefix: prefix) != nil) }
    let plus = try #require(Chord("cmd++", prefix: prefix))
    #expect(plus.matches(.init(key: "+", modifiers: [.shift, .command])))
    let previous = try #require(Chord("cmd+shift+[", prefix: prefix))
    #expect(previous.matches(.init(key: "{", modifiers: [.shift, .command])))
    let local = try #require(Chord("prefix+l", prefix: prefix))
    #expect(local.matches(.init(key: "L", modifiers: [.control, .option, .command])))
    #expect(!local.matches(.init(key: "l", modifiers: [.control])))
    for bad in ["cmd", "ctrl+opt+", "k", "cmd+cmd+t", "oops+t", "shift+Tab"] {
        #expect(Chord(bad, prefix: prefix) == nil)
    }
}

@Test func importHonorsPrecedenceQuotesWildcardsAndNegation() throws {
    let parsed = try SSHImport.parse(
        """
        Host dev prod
            User me
            HostName=%h.example
            LocalForward 0 [::1]:3000
            RemoteCommand "tmux new" -A # comment
        Host * !prod
            Port 2222
        Host *
            Port 22
            User other
            IdentityFile ~/.ssh/id
        Match user root
            Port 1
        """)
    #expect(parsed.hosts.map(\.name) == ["dev", "prod"])
    #expect(parsed.hosts.map(\.port) == [2222, 22])
    #expect(parsed.hosts[0].user == "me")
    #expect(parsed.hosts[1].host == "prod.example")
    #expect(parsed.hosts[1].startupCommand == "tmux new -A")
    #expect(parsed.hosts[0].localForwards == [.init(localPort: 0, remoteHost: "::1", remotePort: 3000)])
    #expect(parsed.skipped == ["Match", "identityfile"])
    #expect(throws: (any Error).self) { try SSHImport.parse("Host 'unfinished") }
    #expect(throws: (any Error).self) { try SSHImport.parse("Host x\n Port 65536") }
    #expect(throws: (any Error).self) { try SSHImport.parse("User") }
}

@MainActor @Test func validateOriginsAndForwardURLs() {
    #expect(ServerEditor.parseOrigin(" https://box:8000/ ")?.absoluteString == "https://box:8000")
    for bad in ["ftp://box", "https://user:pass@box", "https://box/path", "https://box?token=x", "box"] {
        #expect(ServerEditor.parseOrigin(bad) == nil)
    }
    #expect(PortBrowser.accepts(URL(string: "http://127.0.0.1:3000/")!))
    #expect(!PortBrowser.accepts(URL(string: "https://example.org")!))
    #expect(!PortForward(localPort: -1, remotePort: 22).valid)
}

@Test func keychainRoundTripAndOpenSSHPublicKeyEncoding() throws {
    let store = SecretStore(service: "fun.yubo.thyra.test." + UUID().uuidString)
    let id = try store.generateIdentity()
    defer { try? store.set(nil, for: id) }
    #expect(try store.identities() == [id])
    let storedKey = try store.data(id)
    let raw = try #require(storedKey)
    let key = try Curve25519.Signing.PrivateKey(rawRepresentation: raw)
    let expected =
        Data([0, 0, 0, 11]) + Data("ssh-ed25519".utf8) + Data([0, 0, 0, 32]) + key.publicKey.rawRepresentation
    #expect(try store.publicKey(id: id) == "ssh-ed25519 " + expected.base64EncodedString())
    var host = SSHHostProfile(name: "Server", host: "example.org", user: "one")
    let account = SecretStore.password(host)
    host.user = "two"
    #expect(SecretStore.password(host) != account)
}

@MainActor @Test func promptQueueHandlesCancellationAndLateReplies() async throws {
    let file = URL.temporaryDirectory.appending(path: UUID().uuidString).appending(path: "settings.json")
    defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    let source = Credentials(settings: SettingsStore(file: file))
    let first = Task { await source.prompt(.init(profileName: "x", message: "First", isSecret: false)) }
    while source.requests.isEmpty { await Task.yield() }
    let firstID = try #require(source.requests.first?.id)
    let second = Task {
        await source.confirmHostKey(.init(host: "x", port: 22, keyType: "test", fingerprintSHA256: "SHA256:test"))
    }
    while source.requests.count < 2 { await Task.yield() }
    first.cancel()
    #expect(await first.value == nil)
    source.answer(id: firstID, with: "late")
    let secondID = try #require(source.requests.first?.id)
    source.answer(id: secondID, with: "trust")
    #expect(await second.value)
    #expect(source.requests.isEmpty)
}

#if DEBUG
    @MainActor @Test func sceneSelectionTransferAndRestoration() async throws {
        let file = URL.temporaryDirectory.appending(path: UUID().uuidString).appending(path: "settings.json")
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        let store = SettingsStore(file: file)
        let first = AppEnvironment(settings: store, fake: true)
        let other = AppEnvironment(settings: store, fake: true)
        first.open(.localShell)
        let a = try #require(first.current)
        first.open(.localShell)
        let b = try #require(first.current)
        first.perform("next")
        #expect(first.selected == a.id)
        first.perform("tab2")
        #expect(first.selected == b.id)
        WindowDirectory.shared.move(a.id, into: other)
        #expect(other.current === a)
        #expect(first.current === b)
        let data = try JSONEncoder().encode(other.archive)
        first.close(b.id)
        first.restore(try JSONDecoder().decode(WindowArchive.self, from: data))
        #expect(first.archive == other.archive)
        let before = first.archive
        first.restore(before)
        #expect(first.archive == before)
        a.receive(.status("Reconnecting"))
        #expect(a.status == "Reconnecting")
        a.receive(.title("editor"))
        a.receive(.exited(code: 0, reason: nil))
        #expect(a.title == "editor" && a.ended && a.status == "Exited (0)")
    }

    @Test func configuredKeyboardAccessory() throws {
        #expect(AppSettings().accessoryKeys == AccessoryKey.defaults)
        let custom = try decode(#"{"softKeys":["Option","ArrowRight","Control","|"]}"#)
        #expect(custom.accessoryKeys == [
            .alt, .key(label: "\u{2192}", key: .init(key: "ArrowRight", code: "ArrowRight")),
            .control, .key(label: "|", key: .init(key: "|")),
        ])
        #expect(try decode(#"{"softKeys":[]}"#).accessoryKeys.isEmpty)
    }

    @MainActor @Test func phoneAccessoryFitsWithBothEndButtons() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { return }
        let controller = TerminalViewController(session: FakeSession(.localShell))
        controller.accessoryLeadingButton = UIButton(type: .system)
        controller.accessoryExtras = [UIAction(title: "Insert Image") { _ in }]
        controller.loadViewIfNeeded()
        defer { TerminalSurface.dismantleUIViewController(controller, coordinator: ()) }

        func overflow() throws -> CGFloat {
            let bar = try #require(controller.keyboardAccessory)
            bar.frame = CGRect(x: 0, y: 0, width: 393, height: 46)
            bar.layoutIfNeeded()
            let scroll = try #require(bar.subviews.compactMap { $0 as? UIScrollView }.first)
            #expect(scroll.contentSize.width > 0)
            return scroll.contentSize.width - scroll.bounds.width
        }
        #expect(try overflow() <= 0)
        controller.accessoryKeys.append(.key(label: "Backspace", key: .init(key: "Backspace")))
        #expect(try overflow() > 0)
    }

    @MainActor @Test func fakeInputAndSoftModifiers() async throws {
        let fake = FakeSession(.localShell)
        let session = WindowSession(fake)
        try await session.start(size: .default)
        await session.send(Data("pw".utf8))
        await session.send(key: .init(key: "d"))
        await session.send(key: .init(key: "Enter"))
        #expect(fake.history.suffix(2) == ["$ pwd", "~/Documents"])
        await session.send(key: .init(key: "c", modifiers: .control))
        #expect(fake.input == "\u{3}")
        await session.close()
    }
#endif

private actor ViewportRecorder: TerminalSession {
    nonisolated let id = UUID()
    nonisolated let descriptor = SessionDescriptor.localShell
    nonisolated let events = AsyncStream<SessionEvent> { $0.finish() }
    var starts = 0
    var closes = 0
    var sizes: [TerminalSize] = []
    func start(size: TerminalSize) async throws { starts += 1 }
    func resize(_ size: TerminalSize) async { sizes.append(size) }
    func close() async { closes += 1 }
    func send(_ data: Data) async {}
}

@Test func retainOneSessionAcrossRemountAndReplayLatestViewportOnForeground() async throws {
    let backend = ViewportRecorder()
    let session = WindowSession(backend)
    let wide = TerminalSize(columns: 140, rows: 48)
    await session.foreground()
    try await session.start(size: .default)
    try await session.start(size: .default)
    await session.resize(wide)
    await session.foreground()
    await session.close()
    await session.close()
    await session.resize(.default)
    await session.foreground()
    #expect(await backend.starts == 1)
    #expect(await backend.sizes == [wide, wide])
    #expect(await backend.closes == 1)
    await #expect(throws: CancellationError.self) { try await session.start(size: .default) }
}

@MainActor @Test func supplySavedCredentialsOnlyForTheirDestination() async throws {
    let file = URL.temporaryDirectory.appending(path: UUID().uuidString).appending(path: "settings.json")
    defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    let store = SettingsStore(file: file)
    let secrets = SecretStore(service: "fun.yubo.thyra.test." + UUID().uuidString)
    let source = Credentials(settings: store, secrets: secrets)
    let server = ThyraServerProfile(name: "test", origin: URL(string: "https://test.invalid")!, usesAuthCookie: true)
    let host = SSHHostProfile(name: "remote", host: "test.invalid", user: "user", auth: .password)
    try secrets.set(Data("test=value".utf8), for: SecretStore.cookie(server))
    try secrets.set(Data("test-password".utf8), for: SecretStore.password(host))
    defer {
        try? secrets.set(nil, for: SecretStore.cookie(server))
        try? secrets.set(nil, for: SecretStore.password(host))
    }
    #expect(
        store.edit {
            $0.servers = [server]
            $0.hosts = [host]
        })
    #expect(await source.authCookie(serverID: server.id) == "test=value")
    #expect(await source.prompt(.init(profileName: "remote", message: "Password:", isSecret: true)) == "test-password")
    #expect(
        await source.prompt(.init(profileName: "remote", message: "Password for user@test.invalid", isSecret: true))
            == "test-password")
    let json = try String(contentsOf: file, encoding: .utf8)
    #expect(!json.contains("test-password") && !json.contains("test=value"))
}

@MainActor @Test func windowsShareForwardsAndSerializePromptsForEachHost() {
    let file = URL.temporaryDirectory.appending(path: UUID().uuidString).appending(path: "settings.json")
    defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    let pool = PortPool()
    let source = Credentials(settings: SettingsStore(file: file))
    let id = UUID()
    let ports = pool.ports(for: id)
    #expect(pool.ports(for: id) === ports)
    #expect(pool.ports(for: UUID()) !== ports)
    #expect(ports.begin(using: source))
    #expect(!ports.begin(using: source))
    ports.finish()
    #expect(ports.begin(using: source))
    ports.finish()
}

@MainActor @Test func hostEditorSelectsAndSharesAProviderIdentity() async throws {
    let file = URL.temporaryDirectory.appending(path: UUID().uuidString).appending(path: "settings.json")
    defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    let source = Credentials(settings: SettingsStore(file: file))
    let identities = HostIdentities(provider: SSHSessionProvider(source: source))
    let id = try await identities.generate()
    do {
        let keys = try await identities.ids()
        let exported = try await identities.publicKey(id)
        #expect(keys.contains(id))
        #expect(exported.hasPrefix("ssh-ed25519 "))
    } catch {
        try? await identities.remove(id)
        throw error
    }
    try await identities.remove(id)
}

@Test func migratesOnlyUnmodifiedThyraSeeds() throws {
    let old = #"{"id":"0E621C5C-7FB5-4AD2-87B9-91AB17DD5050","name":"kitu","origin":"https://thyra.yubo.fun"}"#
    let dev = #"{"id":"E4C3FD3E-978A-49C0-A577-16A14D394351","name":"dev","origin":"https://dev.yubo.fun"}"#
    let json = #"{"servers":[\#(old),\#(dev)]}"#
    var migrated = try decode(json)
    #expect(migrated.servers == AppSettings.seededServers)
    #expect(migrated.servers.first?.origin.absoluteString == "https://dev.yubo.fun")
    #expect(try decode(json.replacingOccurrences(of: "kitu", with: "custom")).servers.count == 2)
    #expect(try decode(json.replacingOccurrences(of: "dev.yubo.fun", with: "example.org")).servers.count == 2)
    #expect(try decode(#"{"servers":[\#(dev)]}"#).servers.first?.id == AppSettings.formerDevID)
    migrated.servers[0].origin = URL(string: "https://thyra.yubo.fun")!
    #expect(try JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(migrated)) == migrated)
}

@MainActor @Test func workspaceCacheIsScopedToOriginAndProfile() async throws {
    let dir = URL.temporaryDirectory.appending(path: UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    var server = AppSettings.seededServers[0]
    let cache = WorkspaceCache(server: server, directory: dir)
    cache.save([.init(id: "ws", title: "Workspace", tabs: [])])
    #expect(await cache.load()?.first?.id == "ws")
    server.origin = URL(string: "https://test.invalid")!
    #expect(await WorkspaceCache(server: server, directory: dir).load() == nil)
    cache.remove()
    #expect(await cache.load() == nil)
}

@MainActor @Test func publicSessionIsStoredOnlyInTheOriginScopedKeychain() async throws {
    let file = URL.temporaryDirectory.appending(path: UUID().uuidString).appending(path: "settings.json")
    defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    let store = SettingsStore(file: file)
    let secrets = SecretStore(service: "fun.yubo.thyra.test." + UUID().uuidString)
    let credentials = Credentials(settings: store, secrets: secrets)
    let profile = ThyraServerProfile(name: "Public", origin: URL(string: "https://thyra.yubo.fun")!)
    #expect(store.edit { $0.servers = [profile] })
    let encoded = Data(#"{"cookie":"__Host-thyra_session=placeholder","expires":1234567890}"#.utf8)
    let session = try JSONDecoder().decode(TailnetSignIn.Session.self, from: encoded)
    defer { try? secrets.set(nil, for: SecretStore.tailnet(profile)) }
    try await credentials.saveTailnetSession(session, for: profile)
    #expect(try await credentials.tailnetSession(for: profile) != nil)
    #expect(try !String(contentsOf: file, encoding: .utf8).contains("placeholder"))
    var other = profile
    other.origin = URL(string: "https://example.org")!
    #expect(try await credentials.tailnetSession(for: other) == nil)
    try await credentials.saveTailnetSession(nil, for: profile)
    #expect(try await credentials.tailnetSession(for: profile) == nil)
}

@Test func viewerPreparationSharesStartupAndKeepsTheMountedViewport() async throws {
    let backend = ViewportRecorder()
    let window = WindowSession(backend)
    await window.prepareViewer()
    await window.prepareViewer()
    let size = TerminalSize(columns: 120, rows: 45)
    try await window.start(size: size)
    await window.foreground()
    await window.close()
    await window.prepareViewer()
    #expect(await backend.starts == 1)
    #expect(await backend.sizes == [size])
}

@Test func sharedPaneFontFloorPersistsAndRespectsTheSupportedRange() throws {
    #expect(try decode("{}").appearance.minimumFollowFontSize == nil)
    let configured = try decode(#"{"appearance":{"minimumFollowFontSize":16}}"#)
    let restored = try JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(configured))
    #expect(restored.appearance.minimumFollowFontSize == 16)
    #expect(try decode(#"{"appearance":{"minimumFollowFontSize":-1}}"#).appearance.minimumFollowFontSize == 8)
}

@Test func terminalShortcutMigrationAndBellPreferences() throws {
    let previous = try decode(#"{"keybindings":{"search":"cmd+k"},"hapticBell":false}"#)
    #expect(previous.keybindings["clear"] == "cmd+k")
    #expect(previous.keybindings["search"] == "cmd+shift+p")
    #expect(previous.keybindings["find"] == "cmd+f")
    #expect(!previous.hapticBell)
    #expect(try JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(previous)) == previous)
    let custom = try decode(#"{"keybindings":{"search":"cmd+k","clear":"cmd+l"}}"#)
    #expect(custom.keybindings["search"] == "cmd+k")
    #expect(custom.hapticBell)
}

@Test func microphoneResamplesDeviceBuffersWithoutRestartingTheConverter() async throws {
    let source = try #require(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
    let converter = try #require(VoiceResampler(source: source))
    let buffer = try #require(AVAudioPCMBuffer(pcmFormat: source, frameCapacity: 480))
    buffer.frameLength = 480
    let channel = try #require(buffer.floatChannelData?[0])
    for index in 0..<480 {
        channel[index] = 0.25 * sin(Float(index) * .pi / 24)
    }
    let (samples, sink) = ThyraVoice.Samples.makeStream()
    for _ in 0..<10 {
        converter.convert(buffer, sink: sink) { _ in }
    }
    sink.finish()
    var output = [Float]()
    for try await block in samples { output += block }
    // A streaming converter can retain a short filter tail at the boundary.
    #expect((1536...1600).contains(output.count))
    #expect((0.24...0.27).contains(output.max() ?? 0))
    #expect((-0.27 ... -0.24).contains(output.min() ?? 0))
}

@Test func microphoneRejectsChangedTapFormat() async throws {
    let original = try #require(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
    let changed = try #require(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
    let converter = try #require(VoiceResampler(source: original))
    let buffer = try #require(AVAudioPCMBuffer(pcmFormat: changed, frameCapacity: 160))
    let (samples, sink) = ThyraVoice.Samples.makeStream()
    converter.convert(buffer, sink: sink) { _ in }
    sink.finish()
    await #expect(throws: SettingsFailure.self) {
        for try await _ in samples {}
    }
}

@Test func microphoneSettingsMigrateAndRoundTrip() throws {
    #expect(AppSettings().microphone == .automatic)
    #expect(try decode("{}").microphone == .automatic)
    #expect(try decode(#"{"useHeadsetMicrophone":true}"#).microphone == .automatic)
    #expect(try decode(#"{"useHeadsetMicrophone":false}"#).microphone == .builtIn)
    #expect(try decode(#"{"useHeadsetMicrophone":false,"microphone":"automatic"}"#).microphone == .automatic)
    let device = try decode(#"{"microphone":{"uid":"usb:123","name":"Studio mic"}}"#)
    #expect(device.microphone == .device(uid: "usb:123", name: "Studio mic"))
    for input in [device.microphone, .builtIn, .automatic] {
        var settings = AppSettings()
        settings.microphone = input
        let data = try JSONEncoder().encode(settings)
        #expect(!String(decoding: data, as: UTF8.self).contains("useHeadsetMicrophone"))
        #expect(try JSONDecoder().decode(AppSettings.self, from: data) == settings)
    }
    #expect(throws: DecodingError.self) { try decode(#"{"microphone":"other"}"#) }
    #expect(throws: DecodingError.self) { try decode(#"{"microphone":{"uid":"","name":"Missing"}}"#) }
}

@Test func settingsAndArchivesFromViewModeStillDecode() throws {
    let old = try decode(#"{"defaultPaneMode":"view","hapticBell":false}"#)
    #expect(!old.hapticBell)
    let id = UUID()
    let descriptor = String(decoding: try JSONEncoder().encode(
        SessionDescriptor(kind: .thyra, target: "t", title: "Pane")), as: UTF8.self)
    let archive = try JSONDecoder().decode(WindowArchive.self, from: Data(
        #"{"tabs":[{"descriptor":\#(descriptor),"id":"\#(id)","paneMode":"view"}]}"#.utf8))
    #expect(archive.tabs.map(\.id) == [id])
}

@Test func viewerThemeEncodesSRGBAndAllANSIIndices() throws {
    let light = TerminalTheme.resolve("auto", dark: false).hostTheme
    #expect(light.appearance == .light)
    #expect(light.foreground == "#24292f")
    #expect(light.background == "#ffffff")
    #expect(light.cursor == "#2f6fe0")
    #expect(light.palette?.count == 16)
    #expect(light.palette?[4] == "#0969da")
    let dark = TerminalTheme.resolve("auto", dark: true).hostTheme
    #expect(dark.appearance == .dark)
    #expect(dark.background == "#0e1014")
    #expect(dark.palette?[6] == "#06989a")
    #expect(dark.palette?[15] == "#eeeeec")
    #expect(TerminalTheme.resolve("github-light", dark: true).hostTheme.appearance == .light)
}

@MainActor @Test func preloadsReachForTheNearestSessions() throws {
    let server = ThyraServerProfile(name: "Studio", origin: try #require(URL(string: "https://example.invalid")))
    func pane(_ id: String) -> ThyraWorkspaceModel.Pane { .init(id: id, title: id, agent: nil, state: "idle", focused: false) }
    let tabs = ["a", "b", "c", "d"].map { ThyraWorkspaceModel.Tab(id: "t" + $0, title: $0, panes: [pane($0)]) }
    let item = WorkspaceDestination(server: server, workspace: .init(id: "w", title: "w", tabs: tabs))
    let next = ScreenPreloader.siblings(of: .pane(pane("b"), server: server), in: item, neighbors: [(pane("x"), server)])
    #expect(next.map(\.pane.id) == ["a", "c", "d", "x"])
    let rows: [(target: ScreenPreloader.Target, middle: CGFloat)] = [
        ((pane("top"), server), 80), ((pane("middle"), server), 420), ((pane("low"), server), 700),
    ]
    #expect(ScreenPreloader.nearest(rows, to: 437).map(\.pane.id) == ["middle", "low", "top"])
}
