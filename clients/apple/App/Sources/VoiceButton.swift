import AVFAudio
import Combine
import SwiftUI
import TerminalKit
import ThyraKit

private final class MicrophoneControl: UIButton {
    weak var tab: OpenTerminal?

    @objc func chooseInput() {
        tab?.recorder.choosingInput = true
    }

    override func accessibilityActivate() -> Bool {
        guard isEnabled, let tab else { return false }
        tab.recorder.handle(.toggle, tab: tab)
        return true
    }
}

/// The recording target needs touch-down, including on a long hold. Give
/// the disclosure side of the same button its own tap and long-press target.
struct VoiceToolbarButton: View {
    let tab: OpenTerminal

    var body: some View {
        HStack(spacing: 0) {
            VoiceButton(tab: tab).frame(width: 36, height: 40)
            Image(systemName: "chevron.down")
                .font(.caption.weight(.semibold))
                .frame(width: 30, height: 40)
                .contentShape(Rectangle())
                .onLongPressGesture { tab.recorder.choosingInput = true }
                .onTapGesture { tab.recorder.choosingInput = true }
                .accessibilityLabel("Choose microphone")
                .accessibilityAddTraits(.isButton)
                .accessibilityAction { tab.recorder.choosingInput = true }
        }
    }
}

/// UIControl gives the toolbar and key strip the same down, release and
/// cancellation events, including a release outside the original button.
struct VoiceButton: UIViewRepresentable {
    let tab: OpenTerminal

    func makeUIView(context: Context) -> UIButton { makeButton() }
    func updateUIView(_ button: UIButton, context: Context) { updateButton(button) }

    func makeButton() -> UIButton {
        let button = MicrophoneControl(type: .system)
        button.tab = tab
        button.accessibilityLabel = "Host Microphone"
        button.accessibilityHint = "Tap to toggle or hold to talk. Control M toggles recording."
        button.accessibilityCustomActions = [
            UIAccessibilityCustomAction(name: "Choose microphone") { [weak button] _ in
                button?.chooseInput()
                return true
            }
        ]
        let secondary = UITapGestureRecognizer(target: button, action: #selector(MicrophoneControl.chooseInput))
        secondary.buttonMaskRequired = .secondary
        secondary.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.indirectPointer.rawValue)]
        button.addGestureRecognizer(secondary)
        func bind(_ event: UIControl.Event, _ input: VoiceHold.Event) {
            button.addAction(UIAction { [weak button] _ in
                if let tab = button?.tab { tab.recorder.handle(input, tab: tab) }
            }, for: event)
        }
        bind(.touchDown, .down)
        bind([.touchUpInside, .touchUpOutside], .up)
        bind(.touchCancel, .reset)
        return button
    }

    func updateButton(_ button: UIButton) {
        (button as? MicrophoneControl)?.tab = tab
        let phase = tab.recorder.phase
        button.isEnabled = tab.status == nil && !tab.ended && [.idle, .starting, .recording].contains(phase)
        button.setImage(UIImage(systemName: phase == .idle ? "mic" : "stop.circle.fill"), for: .normal)
        button.tintColor = phase == .idle ? .tintColor : .systemRed
        button.accessibilityValue = tab.recorder.label
    }
}

struct VoiceIndicator: View {
    let tab: OpenTerminal
    @Environment(\.scenePhase) private var scene
    private var recorder: PaneRecorder { tab.recorder }

    var body: some View {
        @Bindable var recorder = recorder
        ZStack {
            if recorder.phase != .idle {
                HStack(spacing: 9) {
                    if recorder.phase == .recording {
                        Image(systemName: "mic.fill").foregroundStyle(.red)
                        ProgressView(value: recorder.level).tint(.red).frame(width: 42)
                            .accessibilityLabel("Microphone level")
                    } else { ProgressView().controlSize(.small) }
                    Text(recorder.label).font(.callout.weight(.medium))
                    Button("Stop", systemImage: "stop.fill") {
                        recorder.handle(.stop, tab: tab)
                    }.labelStyle(.iconOnly).disabled(![.recording, .starting].contains(recorder.phase))
                }.padding(.horizontal, 16).frame(minHeight: 44).background(.regularMaterial, in: Capsule())
            }
        }
        .padding(.top, 8)
        .task(id: Warmup(agent: tab.voiceAgent, online: scene == .active && tab.status == nil && !tab.ended,
                         idle: recorder.phase == .idle)) {
            if tab.status != nil || tab.ended { recorder.disconnect() }
            else if scene == .active && recorder.phase == .idle { await recorder.warm(tab) }
        }
        .onDisappear { recorder.cancel() }
        .onChange(of: scene) { _, phase in recorder.sceneChanged(phase) }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)
            .receive(on: DispatchQueue.main)) { note in
            if note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
                recorder.interrupt()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.mediaServicesWereResetNotification)
            .merge(with: NotificationCenter.default.publisher(for: AVAudioSession.mediaServicesWereLostNotification))
            .receive(on: DispatchQueue.main)) { _ in recorder.interrupt() }
        .onReceive(NotificationCenter.default.publisher(for: .AVAudioEngineConfigurationChange)
            .receive(on: DispatchQueue.main)) { _ in recorder.engineChanged() }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.routeChangeNotification)
            .receive(on: DispatchQueue.main)) { note in
            if let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
               let reason = AVAudioSession.RouteChangeReason(rawValue: raw) {
                recorder.routeChanged(reason)
            }
        }
        .sheet(isPresented: $recorder.choosingInput) {
            if let settings = recorder.settings {
                NavigationStack {
                    MicrophonePicker(store: settings)
                        .toolbar {
                            ToolbarItem(placement: .confirmationAction) {
                                Button("Done") { recorder.choosingInput = false }
                            }
                        }
                }
                .presentationDetents([.medium, .large])
            }
        }
        .alert("Host Microphone", isPresented: Binding(get: { recorder.error != nil }, set: { if !$0 { recorder.error = nil } })) {
            Button("OK") { recorder.error = nil }
        } message: { Text(recorder.error ?? "") }
    }

    private struct Warmup: Equatable {
        let agent: String?
        let online: Bool
        let idle: Bool
    }
}

@MainActor @Observable
final class PaneRecorder {
    // The bridge also allows only one live channel per socket. Reserve it
    // before starting either half, so a second window cannot supersede a take.
    private static weak var current: PaneRecorder?
    let settings: SettingsStore?
    private let microphone: VoiceCapture
    private var trace: MicTrace?
    private var hold = VoiceHold()
    var phase: VoiceHold.Phase { hold.phase }
    var choosingInput = false
    var error: String?
    var level: Float = 0
    private var nextLevel = ContinuousClock.now
    private var mode: ThyraVoice.Mode?
    private var preparedAgent: String?
    private var operation: Task<Void, Never>?
    private var repeatKey: Task<Void, Never>?
    private var timer: Task<Void, Never>?
    private var capture: UUID?
    private var source: Task<ThyraVoice.Samples, any Error>?

    init(settings: SettingsStore? = nil, microphone: VoiceCapture = .shared) {
        self.settings = settings
        self.microphone = microphone
    }

    func sceneChanged(_ scene: ScenePhase) {
        // A first-use permission alert makes the scene inactive during startup.
        if scene == .background || scene == .inactive && phase == .recording { cancel() }
    }

    // A device change can invalidate the tap format. End only the current
    // take. Never reopen the microphone when a route or interruption settles.
    func routeChanged(_ reason: AVAudioSession.RouteChangeReason) {
        switch reason {
        case .newDeviceAvailable, .oldDeviceUnavailable, .noSuitableRouteForCategory:
            interrupt()
        default: break // Includes our own category and preferred input changes.
        }
    }

    // A sample-rate change can stop the engine without adding or removing
    // a port. Check the current take off the engine's notification queue.
    func engineChanged() {
        guard let capture else { return }
        Task {
            if await microphone.engineStopped(id: capture), self.capture == capture { interrupt() }
        }
    }

    func interrupt() {
        guard capture != nil else {
            Task { [microphone] in await microphone.endGrace() }
            return
        }
        trace?.mark("mic.interrupted")
        cancel()
    }

    var label: String {
        switch phase {
        case .idle: "Off"
        case .starting: "Starting microphone..."
        case .recording: mode == .dictate ? "Dictating to pane" : "Host microphone on"
        case .tail, .releasing: "Finishing..."
        case .transcribing: "Transcribing..."
        }
    }

    func warm(_ tab: OpenTerminal) async {
        await microphone.warm()
        guard let pane = tab.session.backend as? ThyraSession else { return }
        let agent = tab.voiceAgent
        let warm = MicTrace(session: pane.id)
        guard let voice = try? await pane.voice().tracing(warm.mark), let route = try? await voice.mode(agent: agent),
              !Task.isCancelled, phase == .idle else { return }
        mode = route.mode
        preparedAgent = agent
        if route.prepare { await voice.prepare(route.mode) }
    }

    func handle(_ event: VoiceHold.Event, tab: OpenTerminal) {
        guard let pane = tab.session.backend as? ThyraSession else { return }
        if event == .up { trace?.mark("mic.up") }
        if event == .tailSent { endCapture(released: true) }
        switch hold.handle(event, dictate: mode == .dictate) {
        case .start: start(pane, tab: tab)
        case .cancel: trace?.mark("mic.cancel"); cancel()
        case .sendTail: trace?.mark("mic.release"); schedule(.tailSent, after: VoiceHold.tail, tab: tab)
        case .releaseKey, .close, .transcribe: break // The pump waits for buffered audio.
        case nil: break
        }
    }

    private func schedule(_ event: VoiceHold.Event, after delay: Duration, tab: OpenTerminal) {
        timer = Task {
            do { try await Task.sleep(for: delay) } catch { return }
            handle(event, tab: tab)
        }
    }

    private func start(_ pane: ThyraSession, tab: OpenTerminal) {
        guard Self.current == nil else {
            hold = VoiceHold()
            error = "Another window is recording."
            return
        }
        Self.current = self
        let trace = MicTrace(session: pane.id)
        self.trace = trace
        trace.mark("mic.down")
        trace.mark("mic.permission.check")
        let granted = AVAudioApplication.shared.recordPermission == .granted
        let choice = settings?.value.microphone ?? .automatic
        let capture = UUID()
        self.capture = capture
        let source = Task.detached(priority: .userInitiated) { [self] in
            if !granted {
                guard await AVAudioApplication.requestRecordPermission() else {
                    trace.mark("mic.permission.denied")
                    throw SettingsFailure.invalid("Allow microphone access in Settings to use the host microphone.")
                }
            }
            try Task.checkCancellation()
            trace.mark("mic.permission.granted")
            let samples: ThyraVoice.Samples
            do {
                samples = try await microphone.start(id: capture, choice: choice, trace: trace) { [weak recorder = self] value in
                    guard let recorder, recorder.capture == capture, ContinuousClock.now >= recorder.nextLevel else { return }
                    recorder.level = value
                    recorder.nextLevel = .now + .milliseconds(50)
                }
            } catch {
                // A failed local start must also interrupt a pending host grant.
                await MainActor.run {
                    guard self.capture == capture else { return }
                    trace.mark("mic.capture.failed")
                    self.error = error.localizedDescription
                    self.cancel()
                }
                throw error
            }
            try Task.checkCancellation()
            await MainActor.run {
                if self.capture == capture { hold.captureBegan() }
            }
            return samples
        }
        self.source = source
        operation = Task { [self] in
            defer { if !Task.isCancelled { cancel() } }
            do {
                // Do not switch the host's default input before the user consents.
                if !granted { _ = try await source.value }
                let voice = try await pane.voice().tracing(trace.mark)
                let agent = await pane.voiceAgent
                if mode == nil || agent != preparedAgent {
                    let route = try await voice.mode(agent: agent)
                    try Task.checkCancellation()
                    mode = route.mode
                    preparedAgent = agent
                    // Opening the channel starts the same host work as prepare.
                    // Idle warmup already sends the speculative POST.
                }
                try Task.checkCancellation()
                guard let mode else { throw CancellationError() }
                let transcript = try await voice.stream(mode, source: { [self] in
                    let samples = try await source.value
                    try Task.checkCancellation()
                    handle(.ready, tab: tab)
                    if mode == .microphone { try await holdKey(voice, trace: trace) }
                    return samples
                }, drained: { [self] in
                    try Task.checkCancellation()
                    if mode == .microphone {
                        repeatKey?.cancel()
                        trace.mark("mic.key.release")
                        try await Task.sleep(for: VoiceHold.releaseDelay)
                        handle(.released, tab: tab)
                    }
                })
                try Task.checkCancellation()
                if let transcript, phase == .transcribing, !tab.ended, tab.status == nil {
                    let text = transcript.components(separatedBy: .controlCharacters).joined(separator: " ")
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    if !text.isEmpty { await pane.pastePreservingDisplay(text) }
                }
            } catch {
                if !Task.isCancelled {
                    trace.mark("mic.failed")
                    self.error = error.localizedDescription
                }
            }
        }
    }

    private func holdKey(_ voice: ThyraVoice, trace: MicTrace) async throws {
        // Order the first key ahead of PCM on the existing writer without
        // adding another network round trip before the first packet.
        let (sent, signal) = AsyncStream<Void>.makeStream()
        repeatKey = Task {
            do {
                defer { signal.finish() }
                let first = ContinuousClock.now
                try await voice.pressVoiceKey {
                    trace.mark("mic.key.sent")
                    signal.yield()
                }
                trace.mark("mic.key.ack")
                try await ContinuousClock().sleep(until: first + VoiceHold.repeatInterval)
                while !Task.isCancelled {
                    let deadline = ContinuousClock.now + VoiceHold.repeatInterval
                    try await voice.pressVoiceKey()
                    try await ContinuousClock().sleep(until: deadline)
                }
            } catch {
                guard !Task.isCancelled else { return }
                self.error = error.localizedDescription
                cancel()
            }
        }
        for await _ in sent { break }
        try Task.checkCancellation()
    }

    private func endCapture(released: Bool = false) {
        guard let capture else { return }
        self.capture = nil
        Task { [microphone] in await microphone.stop(id: capture, released: released) }
    }

    func disconnect() {
        mode = nil
        preparedAgent = nil
        cancel()
    }

    func cancel() {
        if Self.current === self { Self.current = nil }
        trace?.mark("mic.end")
        trace = nil
        operation?.cancel()
        operation = nil
        timer?.cancel()
        timer = nil
        repeatKey?.cancel()
        repeatKey = nil
        endCapture()
        source?.cancel()
        source = nil
        hold = VoiceHold()
        level = 0
    }
}
