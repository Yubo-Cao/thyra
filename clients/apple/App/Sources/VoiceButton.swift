import AVFAudio
import SwiftUI
import TerminalKit
import ThyraKit

private final class MicrophoneControl: UIButton {
    weak var tab: OpenTerminal?

    override func accessibilityActivate() -> Bool {
        guard isEnabled, let tab else { return false }
        tab.recorder.handle(.toggle, tab: tab)
        return true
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
        func bind(_ event: UIControl.Event, _ input: VoiceHold.Event) {
            button.addAction(UIAction { [weak tab] _ in
                if let tab { tab.recorder.handle(input, tab: tab) }
            }, for: event)
        }
        bind(.touchDown, .down)
        bind([.touchUpInside, .touchUpOutside], .up)
        bind(.touchCancel, .reset)
        return button
    }

    func updateButton(_ button: UIButton) {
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
        .task(id: Warmup(agent: tab.voiceAgent, online: tab.status == nil && !tab.ended,
                         idle: recorder.phase == .idle)) {
            if tab.status != nil || tab.ended { recorder.cancel() }
            else if recorder.phase == .idle { await recorder.warm(tab) }
        }
        .onDisappear { recorder.handle(.stop, tab: tab) }
        .onChange(of: scene) { _, phase in
            if phase == .background || phase == .inactive && recorder.phase == .recording { recorder.cancel() }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { _ in
            recorder.cancel()
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.routeChangeNotification)) { note in
            if note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue {
                recorder.cancel()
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
    private var trace: MicTrace?
    private var hold = VoiceHold()
    var phase: VoiceHold.Phase { hold.phase }
    var error: String?
    var level: Float = 0
    private var nextLevel = ContinuousClock.now
    private var mode: ThyraVoice.Mode?
    private var preparedAgent: String?
    private var operation: Task<Void, Never>?
    private var repeatKey: Task<Void, Never>?
    private var timer: Task<Void, Never>?
    private var capture: UUID?
    private var stop: AsyncStream<Void>.Continuation?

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
        guard let pane = tab.session.backend as? ThyraSession else { return }
        mode = nil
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
        switch hold.handle(event, dictate: mode == .dictate) {
        case .start: start(pane, tab: tab)
        case .cancel: cancel()
        case .sendTail: trace?.mark("mic.release"); schedule(.tailSent, after: VoiceHold.tail, tab: tab)
        case .releaseKey:
            repeatKey?.cancel()
            schedule(.released, after: VoiceHold.releaseDelay, tab: tab)
        case .close: endCapture()
        case .transcribe: stop?.yield()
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
        let trace = MicTrace(session: pane.id)
        self.trace = trace
        trace.mark("mic.down")
        operation = Task { [self] in
            defer { if !Task.isCancelled { cancel() } }
            do {
                let voice = try await pane.voice().tracing(trace.mark)
                let agent = await pane.voiceAgent
                if mode == nil || agent != preparedAgent {
                    let route = try await voice.mode(agent: agent)
                    try Task.checkCancellation()
                    mode = route.mode
                    if route.prepare { await voice.prepare(route.mode) }
                }
                try Task.checkCancellation()
                trace.mark("mic.permission.check")
                guard let mode, await AVAudioApplication.requestRecordPermission() else {
                    throw SettingsFailure.invalid("Allow microphone access in Settings to use the host microphone.")
                }
                try Task.checkCancellation()
                trace.mark("mic.permission.granted")
                let capture = UUID()
                self.capture = capture
                let samples = try await VoiceCapture.shared.start(id: capture, trace: trace) { [weak recorder = self] value in
                    guard let recorder, recorder.capture == capture, ContinuousClock.now >= recorder.nextLevel else { return }
                    recorder.level = value
                    recorder.nextLevel = .now + .milliseconds(30)
                }
                try Task.checkCancellation()
                let (signal, stop) = AsyncStream<Void>.makeStream()
                self.stop = stop
                let transcript = try await voice.stream(mode, stop: signal) { [self] in
                    try Task.checkCancellation()
                    handle(.ready, tab: tab)
                    if mode == .microphone { holdKey(voice) }
                    return samples
                }
                try Task.checkCancellation()
                if let transcript, phase == .transcribing, !tab.ended, tab.status == nil {
                    let text = transcript.components(separatedBy: .controlCharacters).joined(separator: " ")
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    if !text.isEmpty { await pane.pastePreservingDisplay(text) }
                }
            } catch {
                if !Task.isCancelled { self.error = error.localizedDescription }
            }
        }
    }

    private func holdKey(_ voice: ThyraVoice) {
        repeatKey = Task {
            do {
                var first = true
                while !Task.isCancelled {
                    let deadline = ContinuousClock.now + VoiceHold.repeatInterval
                    try await voice.pressVoiceKey()
                    if first { trace?.mark("mic.key.ack"); first = false }
                    try await ContinuousClock().sleep(until: deadline)
                }
            } catch {
                guard !Task.isCancelled else { return }
                self.error = error.localizedDescription
                cancel()
            }
        }
    }

    private func endCapture() {
        guard let capture else { return }
        self.capture = nil
        Task { await VoiceCapture.shared.stop(id: capture) }
    }

    func cancel() {
        trace?.mark("mic.end")
        trace = nil
        operation?.cancel()
        operation = nil
        timer?.cancel()
        timer = nil
        repeatKey?.cancel()
        repeatKey = nil
        endCapture()
        stop = nil
        hold = VoiceHold()
        level = 0
    }
}
