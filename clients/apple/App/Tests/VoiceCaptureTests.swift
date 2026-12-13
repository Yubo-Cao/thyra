#if DEBUG && targetEnvironment(simulator)
import AVFAudio
import Foundation
import SessionKit
import Synchronization
import Testing
import ThyraKit
@testable import Thyra

private final class TestMicrophone: MicrophoneSession {
    enum Call: Equatable {
        case configure(AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)
        case active(Bool, AVAudioSession.SetActiveOptions)
        case input([AVAudioSession.Port])
    }

    enum Failure: Error { case activation, input }
    private let calls = Mutex<[Call]>([])
    let failure: Failure?
    var history: [Call] { calls.withLock { $0 } }

    init(failure: Failure? = nil) { self.failure = failure }

    func configure(_ category: AVAudioSession.Category, mode: AVAudioSession.Mode,
                   options: AVAudioSession.CategoryOptions) {
        calls.withLock { $0.append(.configure(category, mode, options)) }
    }

    func setActive(_ active: Bool, options: AVAudioSession.SetActiveOptions) throws {
        calls.withLock { $0.append(.active(active, options)) }
        if active, failure == .activation { throw Failure.activation }
    }

    func preferInput(_ ports: [AVAudioSession.Port]) throws {
        calls.withLock { $0.append(.input(ports)) }
        if failure == .input { throw Failure.input }
    }
}

@Test(arguments: [false, true])
func recordingOwnsAudioUntilStop(headset: Bool) async throws {
    let fake = TestMicrophone()
    let microphone = VoiceCapture(testSession: fake)
    let id = UUID()
    let trace = MicTrace(session: id)
    await microphone.warm()
    #expect(fake.history.isEmpty)
    let samples = try await microphone.start(id: id, headset: headset, trace: trace) { _ in }
    let options: AVAudioSession.CategoryOptions = headset
        ? [.mixWithOthers, .allowBluetoothA2DP, .allowBluetoothHFP]
        : [.mixWithOthers, .allowBluetoothA2DP]
    let start: [TestMicrophone.Call] = [
        .configure(.playAndRecord, .default, options), .active(true, []),
        .input(headset ? [.headsetMic, .bluetoothHFP, .builtInMic] : [.builtInMic]),
    ]
    #expect(fake.history == start)
    await #expect(throws: SettingsFailure.self) {
        _ = try await microphone.start(id: UUID(), headset: !headset, trace: trace) { _ in }
    }
    await microphone.stop(id: UUID())
    await microphone.warm()
    #expect(fake.history == start)
    await microphone.stop(id: id)
    await microphone.stop(id: id)
    for try await _ in samples {}
    #expect(fake.history == start + [.active(false, .notifyOthersOnDeactivation)])
}

@Test(arguments: [TestMicrophone.Failure.activation, .input])
private func failedCaptureUnwindsOnlyAnActivatedSession(failure: TestMicrophone.Failure) async {
    let fake = TestMicrophone(failure: failure)
    let microphone = VoiceCapture(testSession: fake)
    let id = UUID()
    await #expect(throws: failure) {
        _ = try await microphone.start(id: id, headset: true, trace: MicTrace(session: id)) { _ in }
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
#endif
