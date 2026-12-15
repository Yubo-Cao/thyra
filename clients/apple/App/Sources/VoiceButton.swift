import AVFAudio
import Combine
import Foundation
import SwiftUI
import TerminalKit
import ThyraKit

private final class MicrophoneControl: UIButton {
    weak var tab: OpenTerminal?
    private weak var pressed: OpenTerminal?

    func cancelPress() {
        if let pressed { pressed.recorder.handle(.reset, tab: pressed) }
        pressed = nil
    }

    @objc func press(_ sender: UIButton, event: UIEvent?) {
        pressed = tab
        if let tab = pressed { tab.recorder.handle(.down, tab: tab, touchTimestamp: event?.timestamp) }
    }

    @objc func releasePress(_ sender: UIButton, event: UIEvent?) {
        defer { pressed = nil }
        if let tab = pressed { tab.recorder.handle(.up, tab: tab, touchTimestamp: event?.timestamp) }
    }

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
    var floating = false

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
        button.addTarget(button, action: #selector(MicrophoneControl.press(_:event:)), for: .touchDown)
        button.addTarget(button, action: #selector(MicrophoneControl.releasePress(_:event:)), for: [.touchUpInside, .touchUpOutside])
        button.addAction(UIAction { [weak button] _ in
            button?.cancelPress()
        }, for: .touchCancel)
        return button
    }

    func updateButton(_ button: UIButton) {
        (button as? MicrophoneControl)?.tab = tab
        let phase = tab.recorder.phase
        button.isEnabled = tab.recorder.canToggle(tab)
        button.setImage(UIImage(systemName: phase == .idle ? "mic" : "stop.circle.fill"), for: .normal)
        button.tintColor = phase == .idle ? .tintColor : .systemRed
        button.accessibilityValue = tab.recorder.label
        if floating {
            button.accessibilityLabel = "Dictate to " + tab.stageLabel
            button.accessibilityIdentifier = "stage.microphone"
            button.setPreferredSymbolConfiguration(.init(pointSize: 23, weight: .medium), forImageIn: .normal)
        }
    }
}

struct VoiceIndicator: View {
    let tab: OpenTerminal
    @Environment(\.scenePhase) private var scene
    private var recorder: PaneRecorder { tab.recorder }

    var body: some View {
        @Bindable var recorder = recorder
        VStack(spacing: 4) {
            if recorder.phase != .idle {
                HStack(spacing: 9) {
                    if recorder.phase == .recording {
                        Image(systemName: "mic.fill").foregroundStyle(.red)
                        ProgressView(value: recorder.level).tint(.red).frame(width: tab.stage == nil ? 42 : 24)
                            .accessibilityLabel("Microphone level")
                    } else { ProgressView().controlSize(.small) }
                    Text(tab.stage != nil && recorder.phase == .recording ? "Dictating to " + tab.stageLabel : recorder.label)
                        .font((tab.stage == nil ? Font.callout : .subheadline).weight(.medium)).lineLimit(1)
                        .minimumScaleFactor(tab.stage == nil ? 1 : 0.82)
                    Button("Stop", systemImage: "stop.fill") {
                        recorder.handle(.stop, tab: tab)
                    }.labelStyle(.iconOnly).disabled(![.recording, .starting].contains(recorder.phase))
                }.padding(.horizontal, tab.stage == nil ? 16 : 10).frame(minHeight: 44).background(.regularMaterial, in: Capsule())
            }
            if let upload = recorder.pendingUploads.first {
                uploadStatus(upload)
            }
        }
        .padding(.top, 8)
        .task(id: Warmup(agent: tab.voiceAgent, online: scene == .active && tab.status == nil && !tab.ended,
                         idle: recorder.phase == .idle)) {
            if tab.ended { recorder.leaveSurface() }
            else if tab.status != nil { recorder.disconnect() }
            else if scene == .active && recorder.phase == .idle {
                recorder.connectionRecovered(tab: tab)
                await recorder.warm(tab)
            }
        }
        .task(id: tab.dictatingToPane && recorder.phase == .idle && recorder.pendingUploads.isEmpty) {
            guard tab.dictatingToPane, recorder.phase == .idle, recorder.pendingUploads.isEmpty else { return }
            // Allow the acknowledged paste to repaint. Cancellation, denied
            // permission and silent takes otherwise leave an empty box hidden.
            do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
            tab.dictatingToPane = false
        }
        .onDisappear {
            // A stage replaces this indicator when activation changes.
            // Its presenter owns cancellation for the whole tab.
            if tab.stage == nil { recorder.leaveSurface() }
        }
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

    private func uploadStatus(_ upload: PaneRecorder.PendingUpload) -> some View {
        HStack(spacing: 10) {
            switch upload.state {
            case .queued, .uploading:
                ProgressView().controlSize(.small)
                Text("Uploading…")
            case .transcribing:
                ProgressView().controlSize(.small)
                Text("Transcribing…")
            case .retrying:
                Image(systemName: "arrow.clockwise").foregroundStyle(.secondary)
                Text("Retrying…")
            case .failed(let message, _):
                Text(message).lineLimit(2).foregroundStyle(.secondary)
                Button("Retry") { recorder.retryUpload(upload.id, tab: tab) }
            }
            if recorder.pendingUploads.count > 1 {
                Text("+\(recorder.pendingUploads.count - 1)").monospacedDigit()
            }
            Button("Discard", role: .destructive) { recorder.discardUpload(upload.id, tab: tab) }
        }
        .font(.caption.weight(.medium)).padding(.horizontal, 14).frame(minHeight: 40)
        .background(.regularMaterial, in: Capsule()).padding(.horizontal, 8)
        .accessibilityIdentifier("voice.upload")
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
    private var recordingLocally = false
    @ObservationIgnored private var stopping: Task<Void, Never>?

    struct PendingUpload: Identifiable {
        enum State {
            case queued, uploading, transcribing, retrying, failed(String, recoverable: Bool)
        }
        let id = UUID()
        let pcm: Data
        let forDraft: Bool
        var state = State.queued
    }
    private(set) var pendingUploads: [PendingUpload] = []
    @ObservationIgnored private var uploadTask: Task<Void, Never>?

    init(settings: SettingsStore? = nil, microphone: VoiceCapture = .shared) {
        self.settings = settings
        self.microphone = microphone
    }

    #if DEBUG && targetEnvironment(simulator)
    // Only the input device and the cached result of route discovery are
    // supplied by tests. Recording, focus and delivery use the real session.
    convenience init(settings: SettingsStore, testSession: any MicrophoneSession, mode: ThyraVoice.Mode) {
        self.init(settings: settings, microphone: VoiceCapture(testSession: testSession))
        self.mode = mode
    }
    #endif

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
        case .recording: recordingLocally ? "Recording locally" : (mode == .dictate ? "Dictating to pane" : "Host microphone on")
        case .tail, .releasing: "Finishing..."
        case .transcribing: "Transcribing..."
        }
    }

    private func usesFastUpload(_ tab: OpenTerminal) -> Bool {
        switch settings?.value.voiceInputMode ?? .automatic {
        case .fastUpload: true
        case .liveStream: false
        case .automatic: tab.slowLink
        }
    }

    func canToggle(_ tab: OpenTerminal) -> Bool {
        guard !tab.ended else { return false }
        switch phase {
        case .idle: return tab.status == nil || usesFastUpload(tab)
        case .starting, .recording: return true
        default: return false
        }
    }

    func warm(_ tab: OpenTerminal) async {
        #if DEBUG
        if tab.session.backend is FakeSession { return }
        #endif
        await microphone.warm()
        guard !usesFastUpload(tab), let pane = tab.session.backend as? ThyraSession else { return }
        let agent = tab.voiceAgent
        let warm = MicTrace(session: pane.id)
        guard let voice = try? await pane.voice().tracing(warm.mark), let route = try? await voice.mode(agent: agent),
              !Task.isCancelled, phase == .idle else { return }
        mode = route.mode
        preparedAgent = agent
        if route.prepare { await voice.prepare(route.mode) }
    }

    func handle(_ event: VoiceHold.Event, tab: OpenTerminal, touchTimestamp: TimeInterval? = nil) {
        guard !tab.ended else { return }
        #if DEBUG
        if let fake = tab.session.backend as? FakeSession {
            // Drive the real hold/latch state machine without a microphone
            // permission alert or a remote transcription provider in previews.
            switch hold.handle(event, dictate: true, touchTimestamp: touchTimestamp) {
            case .start:
                hold.captureBegan()
                _ = hold.handle(.ready, dictate: true)
                level = 0.7
            case .sendTail:
                // Leave the dictated line at the target's cursor, like a
                // pane-addressed paste without Return.
                fake.input += (fake.input.isEmpty ? "" : " ") + tab.stageLabel + " received"
                fake.repaint()
                cancel()
            case .cancel: cancel()
            default: break
            }
            return
        }
        #endif
        guard let pane = tab.pane else { return }
        if event == .up { trace?.mark("mic.up") }
        if event == .tailSent { endCapture(released: true) }
        switch hold.handle(event, dictate: mode == .dictate, touchTimestamp: touchTimestamp) {
        case .start: start(pane, tab: tab)
        case .cancel: trace?.mark("mic.cancel"); cancel()
        case .sendTail:
            trace?.mark("mic.release")
            if recordingLocally { finishLocalCapture() }
            else { schedule(.tailSent, after: VoiceHold.tail, tab: tab) }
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
        Logger.events.continuation.yield(trace.target)
        trace.mark("mic.permission.check")
        #if DEBUG && targetEnvironment(simulator)
        let granted = microphone !== VoiceCapture.shared || AVAudioApplication.shared.recordPermission == .granted
        #else
        let granted = AVAudioApplication.shared.recordPermission == .granted
        #endif
        let choice = settings?.value.microphone ?? .automatic
        let capture = UUID()
        self.capture = capture
        recordingLocally = usesFastUpload(tab)
        let forDraft = tab.beginDictation()
        // A host voice key types directly in the CLI. A native draft
        // requires a transcript even for agents with live microphone mode.
        let routeAgent = forDraft ? nil : tab.voiceAgent
        let source = Task.detached(priority: .userInitiated) { [self, stopping] in
            if !granted {
                guard await AVAudioApplication.requestRecordPermission() else {
                    trace.mark("mic.permission.denied")
                    throw SettingsFailure.invalid("Allow microphone access in Settings to use the host microphone.")
                }
            }
            await stopping?.value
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
        if recordingLocally {
            operation = Task { [self] in
                do {
                    let samples = try await source.value
                    try Task.checkCancellation()
                    if self.capture == capture { handle(.ready, tab: tab) }
                    let pcm = try await FastVoicePCM.collect(samples)
                    try Task.checkCancellation()
                    if self.capture == capture { finishLocalCapture() } // Five-minute cap.
                    guard !pcm.isEmpty else { return }
                    pendingUploads.append(PendingUpload(pcm: pcm, forDraft: forDraft))
                    drainUploads(tab)
                } catch {
                    guard !Task.isCancelled else { return }
                    if self.capture == capture { cancel() }
                    self.error = error.localizedDescription
                }
            }
            return
        }
        operation = Task { [self] in
            defer { if !Task.isCancelled { cancel() } }
            do {
                // Do not switch the host's default input before the user consents.
                if !granted { _ = try await source.value }
                let voice = try await pane.voice().tracing(trace.mark)
                let agent = routeAgent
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
                if let transcript, phase == .transcribing {
                    let text = Self.clean(transcript)
                    if !text.isEmpty {
                        if let stash { stash(text) }
                        else if tab.ended { tab.owner?.stash(text, for: tab.id, transcript: true) }
                        else { try await tab.insertTranscript(text, forDraft: forDraft) }
                    }
                }
            } catch {
                if !Task.isCancelled {
                    trace.mark("mic.failed")
                    self.error = error.localizedDescription
                }
            }
        }
    }

    // Release the control and the audio device now. The consumer still owns
    // this take's sample stream and drains its final buffers independently.
    private func finishLocalCapture() {
        operation = nil
        source = nil
        endCapture(released: true)
        cancel()
    }

    private static func clean(_ transcript: String) -> String {
        transcript.components(separatedBy: .controlCharacters).joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // One request at a time keeps successive takes in spoken order. The PCM
    // stays on the pane until a transcript has a new owner or the user discards it.
    private func drainUploads(_ tab: OpenTerminal) {
        guard uploadTask == nil, let item = pendingUploads.first, case .queued = item.state,
              let pane = tab.session.backend as? ThyraSession else { return }
        uploadTask = Task { [weak self, tab] in
            let delays: [Duration] = [.seconds(1), .seconds(3), .seconds(6)]
            for attempt in 0...delays.count {
                guard !Task.isCancelled, self?.pendingUploads.first?.id == item.id else { return }
                do {
                    self?.pendingUploads[0].state = .uploading
                    let voice = try await pane.voice()
                    try Task.checkCancellation()
                    self?.pendingUploads[0].state = .transcribing
                    let transcript = try await voice.uploadAudio(pcm: item.pcm)
                    try Task.checkCancellation()
                    guard let self, self.pendingUploads.first?.id == item.id else { return }
                    let text = Self.clean(transcript)
                    guard !text.isEmpty else { throw SettingsFailure.invalid("No speech recognized.") }
                    if let stash { stash(text) }
                    else if tab.ended { tab.owner?.stash(text, for: tab.id, transcript: true) }
                    else { try await tab.insertTranscript(text, forDraft: item.forDraft) }
                    pendingUploads.removeFirst()
                    uploadTask = nil
                    drainUploads(tab)
                    return
                } catch {
                    guard !Task.isCancelled, self?.pendingUploads.first?.id == item.id else { return }
                    let recoverable = Self.recoverable(error)
                    guard recoverable, attempt < delays.count else {
                        self?.pendingUploads[0].state = .failed(error.localizedDescription, recoverable: recoverable)
                        self?.uploadTask = nil
                        return
                    }
                    self?.pendingUploads[0].state = .retrying
                    do { try await Task.sleep(for: delays[attempt]) } catch { return }
                }
            }
        }
    }

    private static func recoverable(_ error: any Error) -> Bool {
        if let failure = error as? ThyraClient.Failure {
            return failure == .disconnected || failure == .timedOut
        }
        guard let network = error as? URLError else { return false }
        switch network.code {
        case .timedOut, .cannotFindHost, .cannotConnectToHost, .networkConnectionLost,
             .dnsLookupFailed, .notConnectedToInternet, .dataNotAllowed: return true
        default: return false
        }
    }

    func connectionRecovered(tab: OpenTerminal) {
        guard let item = pendingUploads.first else { return }
        switch item.state {
        case .failed(_, true), .retrying: retryUpload(item.id, tab: tab)
        default: break
        }
    }

    func retryUpload(_ id: UUID, tab: OpenTerminal) {
        guard pendingUploads.first?.id == id else { return }
        uploadTask?.cancel()
        uploadTask = nil
        pendingUploads[0].state = .queued
        drainUploads(tab)
    }

    func discardUpload(_ id: UUID, tab: OpenTerminal) {
        guard pendingUploads.first?.id == id else { return }
        uploadTask?.cancel()
        uploadTask = nil
        pendingUploads.removeFirst()
        drainUploads(tab)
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
        stopping = Task { [microphone] in await microphone.stop(id: capture, released: released) }
    }

    @ObservationIgnored private var stash: ((String) -> Void)?

    func paneClosed(stash: @escaping (String) -> Void) {
        self.stash = stash
        repeatKey?.cancel()
        if phase != .transcribing { cancel() }
    }

    func leaveSurface() {
        if stash == nil || phase != .transcribing { cancel() }
    }

    func disconnect() {
        mode = nil
        preparedAgent = nil
        if !recordingLocally { cancel() }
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
        recordingLocally = false
        hold = VoiceHold()
        level = 0
    }

    isolated deinit { uploadTask?.cancel() }
}

/// VoiceCapture has already resampled to mono 16 kHz. Match the bridge's
/// signed little-endian rounding and leave trimming and compression to ThyraKit.
enum FastVoicePCM {
    @concurrent static func collect(_ samples: ThyraVoice.Samples) async throws -> Data {
        let limit = 300 * 16_000 * 2
        var pcm = Data()
        for try await block in samples {
            try Task.checkCancellation()
            let values = block.prefix((limit - pcm.count) / 2).map { sample in
                let value = max(-1, min(1, Double(sample.isNaN ? 0 : sample)))
                return Int16(floor(value * (value < 0 ? 32768 : 32767) + 0.5)).littleEndian
            }
            values.withUnsafeBytes { pcm.append(contentsOf: $0) }
            if pcm.count == limit { break }
        }
        return pcm
    }
}
