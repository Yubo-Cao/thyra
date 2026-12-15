#if DEBUG && targetEnvironment(simulator)
import AVFAudio
import Foundation
import SessionKit
import Synchronization
import Testing
import ThyraKit
@testable import Thyra

private let phone = MicrophonePort(uid: "internal", name: "Phone", type: .builtInMic)
private let buds = MicrophonePort(uid: "air", name: "AirPods", type: .bluetoothHFP)
private let other = MicrophonePort(uid: "other", name: "AirPods", type: .bluetoothHFP)
private let cable = MicrophonePort(uid: "wire", name: "EarPods", type: .headsetMic)
private let usb = MicrophonePort(uid: "usb", name: "Studio", type: .usbAudio)
private let base: AVAudioSession.CategoryOptions = [.mixWithOthers, .allowBluetoothA2DP]
private let bluetooth = base.union(.allowBluetoothHFP)

private final class TestMicrophone: MicrophoneSession {
    enum Call: Equatable {
        case configure(AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)
        case active(Bool, AVAudioSession.SetActiveOptions)
        case input(String)
    }

    enum Failure: Error { case activation, input }
    private let calls = Mutex<[Call]>([])
    let failure: Failure?
    var history: [Call] { calls.withLock { $0 } }

    private let ports: Mutex<[MicrophonePort]>
    var inputs: [MicrophonePort] {
        get { ports.withLock { $0 } }
        set { ports.withLock { $0 = newValue } }
    }

    init(_ inputs: [MicrophonePort] = [phone], failure: Failure? = nil) {
        self.failure = failure
        ports = Mutex(inputs)
    }

    func configure(_ category: AVAudioSession.Category, mode: AVAudioSession.Mode,
                   options: AVAudioSession.CategoryOptions) {
        calls.withLock { $0.append(.configure(category, mode, options)) }
    }

    func setActive(_ active: Bool, options: AVAudioSession.SetActiveOptions) throws {
        calls.withLock { $0.append(.active(active, options)) }
        if active, failure == .activation { throw Failure.activation }
    }

    func preferInput(uid: String) throws {
        calls.withLock { $0.append(.input(uid)) }
        if failure == .input { throw Failure.input }
    }
}

@Test(arguments: [
    (MicrophoneChoice.automatic, [phone], bluetooth, phone),
    (.automatic, [phone, usb, buds], bluetooth, buds),
    (.automatic, [phone, buds, cable], base, cable),
    (.automatic, [phone, usb], bluetooth, phone),
    (.builtIn, [buds, cable, phone], base, phone),
    (.device(uid: "other", name: "Old name"), [phone, buds, other], bluetooth, other),
    (.device(uid: "wire", name: "Wired"), [phone, buds, cable], base, cable),
    (.device(uid: "usb", name: "Studio"), [phone, usb, buds], base, usb),
    (.device(uid: "missing", name: "Missing"), [phone, buds], bluetooth, buds),
    (.device(uid: "missing", name: "Missing"), [phone], bluetooth, phone),
])
func recordingOwnsAudioUntilStop(choice: MicrophoneChoice, ports: [MicrophonePort],
                                 options: AVAudioSession.CategoryOptions, input: MicrophonePort) async throws {
    let fake = TestMicrophone(ports)
    let microphone = VoiceCapture(testSession: fake)
    let id = UUID()
    let trace = MicTrace(session: id)
    await microphone.warm()
    #expect(fake.history.isEmpty)
    let samples = try await microphone.start(id: id, choice: choice, trace: trace) { _ in }
    let start: [TestMicrophone.Call] = [
        .configure(.playAndRecord, .default, options), .active(true, []), .input(input.uid),
    ]
    #expect(fake.history == start)
    await #expect(throws: SettingsFailure.self) {
        _ = try await microphone.start(id: UUID(), choice: .automatic, trace: trace) { _ in }
    }
    await microphone.stop(id: UUID())
    await microphone.warm()
    #expect(fake.history == start)
    await microphone.stop(id: id)
    await microphone.stop(id: id)
    for try await _ in samples {}
    #expect(fake.history == start + [.active(false, .notifyOthersOnDeactivation)])
}

@Test func pickerDiscoversWithoutActivationAndMatchesByUID() async throws {
    let fake = TestMicrophone([phone, cable, buds, other, usb])
    let microphone = VoiceCapture(testSession: fake)
    let ports = try await microphone.pickerInputs()
    _ = try await microphone.pickerInputs(opening: false)
    #expect(fake.history == [.configure(.playAndRecord, .default, bluetooth)])
    let saved = MicrophoneChoice.device(uid: "other", name: "Old")
    let rows = MicrophoneOption.list(ports: ports, selection: saved, builtIn: "iPad microphone")
    #expect(rows.map(\.title) == ["Automatic", "iPad microphone", "EarPods", "AirPods", "AirPods", "Studio"])
    #expect(rows.filter(\.selected).map(\.choice) == [.device(uid: "other", name: "AirPods")])
    let missing = MicrophoneOption.list(ports: [phone, buds], selection: saved, builtIn: "iPad microphone")
    #expect(missing.last?.title == "Old (Unavailable)")
    #expect(missing.last?.selected == true && missing.last?.unavailable == true)
}

@Test func headsetGraceReusesRouteWithoutKeepingStreamOpen() async throws {
    let fake = TestMicrophone([phone, buds])
    let microphone = VoiceCapture(testSession: fake)
    let trace = MicTrace(session: UUID())
    let first = UUID(), second = UUID(), third = UUID()
    let stream = try await microphone.start(id: first, choice: .automatic, trace: trace) { _ in }
    await microphone.stop(id: first, released: true)
    for try await _ in stream {}
    let history = fake.history
    #expect(history.last == .input(buds.uid))
    _ = try await microphone.pickerInputs()
    _ = try await microphone.start(id: second, choice: .device(uid: "air", name: "AirPods"), trace: trace) { _ in }
    await microphone.endGrace()
    #expect(fake.history == history)
    await microphone.stop(id: second, released: true)
    _ = try await microphone.start(id: third, choice: .builtIn, trace: trace) { _ in }
    await microphone.stop(id: third, released: true)
    #expect(fake.history == history + [.active(false, .notifyOthersOnDeactivation),
        .configure(.playAndRecord, .default, base), .active(true, []), .input(phone.uid),
        .active(false, .notifyOthersOnDeactivation)])
}

@Test func disconnectedDeviceFallsBackForOneTakeAndReturns() async throws {
    let fake = TestMicrophone([phone, buds, usb])
    let microphone = VoiceCapture(testSession: fake, grace: .zero)
    let choice = MicrophoneChoice.device(uid: usb.uid, name: usb.name)
    for port in [usb, buds, usb] {
        fake.inputs = port == usb ? [phone, buds, usb] : [phone, buds]
        let id = UUID()
        _ = try await microphone.start(id: id, choice: choice, trace: MicTrace(session: id)) { _ in }
        #expect(fake.history.last == .input(port.uid))
        await microphone.stop(id: id, released: true)
        let deadline = ContinuousClock.now + .seconds(1)
        while fake.history.last == .input(port.uid), ContinuousClock.now < deadline { await Task.yield() }
        #expect(fake.history.last == .active(false, .notifyOthersOnDeactivation))
    }
}

@Test(arguments: [TestMicrophone.Failure.activation, .input])
private func failedCaptureUnwindsOnlyAnActivatedSession(failure: TestMicrophone.Failure) async {
    let fake = TestMicrophone(failure: failure)
    let microphone = VoiceCapture(testSession: fake)
    let id = UUID()
    await #expect(throws: failure) {
        _ = try await microphone.start(id: id, choice: .automatic, trace: MicTrace(session: id)) { _ in }
    }
    await microphone.stop(id: id)
    if failure == .input {
        #expect(fake.history.last == .active(false, .notifyOthersOnDeactivation))
    } else {
        #expect(fake.history.last == .active(true, []))
    }
}

private struct OfflineServer: ThyraServerSource {
    func server(id: UUID) async -> ThyraServerProfile? { nil }
    func authCookie(serverID: UUID) async -> String? { nil }
}

@MainActor @Test func idlePaneTransitionsNeverTouchAudio() async throws {
    let fake = TestMicrophone()
    let microphone = VoiceCapture(testSession: fake)
    let provider = ThyraSessionProvider(source: OfflineServer())
    for mode in [ThyraSession.DisplayMode.control, .view] {
        let pane = try provider.makeSession(for: .init(kind: .thyra, profileID: UUID(), target: "test", title: "Pane"))
        let tab = OpenTerminal(pane, paneMode: mode, recorder: PaneRecorder(microphone: microphone))
        let recorder = tab.recorder
        await recorder.warm(tab)
        recorder.sceneChanged(.inactive)
        recorder.sceneChanged(.background)
        recorder.sceneChanged(.active)
        await recorder.warm(tab)
        recorder.routeChanged(.newDeviceAvailable)
        recorder.routeChanged(.oldDeviceUnavailable)
        recorder.engineChanged()
        recorder.interrupt()
        recorder.cancel()
        recorder.disconnect()
    }
    #expect(fake.history.isEmpty)
}

@MainActor @Test func fastUploadLocksItsDestinationBeforeCaptureStarts() async throws {
    let file = URL.temporaryDirectory.appending(path: UUID().uuidString + "/settings.json")
    defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    let settings = SettingsStore(file: file, seed: Data(#"{"servers":[],"voiceInputMode":"fastUpload"}"#.utf8))
    let provider = ThyraSessionProvider(source: OfflineServer())
    let pane = try provider.makeSession(for: .init(kind: .thyra, profileID: UUID(), target: "test", title: "Pane"))
    var pastes: [String] = []
    let recorder = PaneRecorder(settings: settings, microphone: VoiceCapture(testSession: TestMicrophone()),
                                transcribe: { _, bytes in
        #expect(!bytes.isEmpty)
        return "speech"
    }, insert: { tab, text, draft in
        if draft { try await tab.insertTranscript(text, forDraft: true) }
        else { pastes.append(text) }
    })
    let tab = OpenTerminal(pane, recorder: recorder)
    defer { recorder.cancel() }
    func finish(until inserted: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(5)
        while recorder.phase != .recording && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        try #require(recorder.phase == .recording)
        recorder.handle(.stop, tab: tab)
        while !inserted() && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(recorder.pendingUploads.isEmpty)
    }
    tab.compose()
    recorder.handle(.down, tab: tab)
    #expect(tab.dictatingToPane && !tab.isComposerVisible)
    tab.compose()
    tab.composerDraft = "later"
    try await finish { !pastes.isEmpty }
    #expect(pastes == ["speech"] && tab.composerDraft == "later")
    tab.draftSelection = NSRange(location: 2, length: 0)
    recorder.handle(.down, tab: tab)
    #expect(!tab.dictatingToPane)
    tab.gridFocusChanged(true)
    try await finish { tab.composerDraft.contains("speech") }
    #expect(pastes == ["speech"] && tab.composerDraft == "laspeechter")
}
#endif
