import AVFAudio
import os
import ThyraKit

protocol MicrophoneSession: Sendable {
    func configure(_ category: AVAudioSession.Category, mode: AVAudioSession.Mode,
                   options: AVAudioSession.CategoryOptions) throws
    func setActive(_ active: Bool, options: AVAudioSession.SetActiveOptions) throws
    func preferInput(_ ports: [AVAudioSession.Port]) throws
}

struct DeviceMicrophoneSession: MicrophoneSession {
    func configure(_ category: AVAudioSession.Category, mode: AVAudioSession.Mode,
                   options: AVAudioSession.CategoryOptions) throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(category, mode: mode, options: options)
        // A mixing session shares the hardware clock. Its buffer size is only a hint.
        try? session.setPreferredIOBufferDuration(0.01)
    }

    func setActive(_ active: Bool, options: AVAudioSession.SetActiveOptions) throws {
        try AVAudioSession.sharedInstance().setActive(active, options: options)
    }

    func preferInput(_ ports: [AVAudioSession.Port]) throws {
        let session = AVAudioSession.sharedInstance()
        let inputs = session.availableInputs ?? []
        for port in ports {
            if let input = inputs.first(where: { $0.portType == port }) {
                try session.setPreferredInput(input)
                return
            }
        }
        throw SettingsFailure.invalid("No microphone input available.")
    }
}

/// Only an explicit recording can own the session. No AVAudioEngine, input
/// node or shared audio session is touched by foreground preparation.
actor VoiceCapture {
    static let shared = VoiceCapture()
    private let session: any MicrophoneSession
    private var owner: UUID?
    private var activeTrace: MicTrace?
    private var engine: AVAudioEngine?
    private var output: ThyraVoice.Samples.Continuation?
    private var prepared: VoiceResampler?
    private var lastFormat: AVAudioFormat?

    private init() {
        session = DeviceMicrophoneSession()
    }

    #if DEBUG && targetEnvironment(simulator)
        private var silent = ProcessInfo.processInfo.arguments.contains("--silent-test-mic")

        init(testSession: any MicrophoneSession) {
            session = testSession
            silent = true
        }
    #endif

    func warm() {
        guard !Task.isCancelled, prepared == nil,
              let format = lastFormat ?? AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1) else { return }
        prepared = VoiceResampler(source: format)
    }

    private func activate(headset: Bool, trace: MicTrace) throws {
        // HFP has priority over A2DP when both are allowed. Do not request
        // voice chat mode (which enables HFP) or override the output port.
        var options: AVAudioSession.CategoryOptions = [.mixWithOthers, .allowBluetoothA2DP]
        if headset { options.insert(.allowBluetoothHFP) }
        trace.mark("mic.category")
        try session.configure(.playAndRecord, mode: .default, options: options)
        try Task.checkCancellation()
        trace.mark("mic.activate")
        try session.setActive(true, options: [])
        activeTrace = trace
        trace.mark("mic.active")
        try Task.checkCancellation()
        try session.preferInput(headset ? [.headsetMic, .bluetoothHFP, .builtInMic] : [.builtInMic])
        trace.mark("mic.input")
    }

    func start(id: UUID, headset: Bool, trace: MicTrace,
               level: @escaping @MainActor @Sendable (Float) -> Void) throws -> ThyraVoice.Samples {
        try Task.checkCancellation()
        guard owner == nil else { throw SettingsFailure.invalid("Another window is recording.") }
        owner = id
        do {
            try activate(headset: headset, trace: trace)
            try Task.checkCancellation()
            // At 10 ms/tap this covers even the bridge's 45 s dictation startup.
            // Never evict the first syllable in favor of later audio.
            let (samples, sink) = ThyraVoice.Samples.makeStream(bufferingPolicy: .bufferingOldest(4_608))
            #if DEBUG && targetEnvironment(simulator)
                if silent {
                    output = sink
                    let producer = Task {
                        trace.mark("mic.buffer")
                        while !Task.isCancelled {
                            sink.yield([Float](repeating: 0, count: 320))
                            await level(0)
                            try await Task.sleep(for: .milliseconds(20))
                        }
                    }
                    sink.onTermination = { _ in producer.cancel() }
                    return samples
                }
            #endif
            trace.mark("mic.engine.prepare")
            let engine = AVAudioEngine()
            self.engine = engine
            let input = engine.inputNode
            let source = input.outputFormat(forBus: 0)
            // Use a converter for one take only. A late callback must never
            // share filter history or scratch storage with the next take.
            let resampler: VoiceResampler
            if let prepared, prepared.source == source {
                resampler = prepared
            } else if let actual = VoiceResampler(source: source) {
                resampler = actual
            } else { throw SettingsFailure.invalid("No microphone input available.") }
            prepared = nil
            lastFormat = source
            try Self.install(input, trace: trace, resampler: resampler, sink: sink, level: level)
            output = sink
            try Task.checkCancellation()
            trace.mark("mic.engine.start")
            try engine.start()
            trace.mark("mic.engine.running")
            return samples
        } catch {
            stop(id: id)
            throw error
        }
    }

    nonisolated private static func install(_ input: AVAudioInputNode, trace: MicTrace, resampler: VoiceResampler,
                                            sink: ThyraVoice.Samples.Continuation,
                                            level: @escaping @MainActor @Sendable (Float) -> Void) throws {
        let first = OSAllocatedUnfairLock(initialState: true)
        @Sendable func received() {
            if first.withLock({ let value = $0; $0 = false; return value }) { trace.mark("mic.buffer") }
        }
        let frames = AVAudioFrameCount(resampler.source.sampleRate / 100)
        if #available(iOS 27, *) {
            try input.installAudioTap(onBus: 0, bufferSize: frames, format: nil) { buffer, _ in
                received()
                resampler.convert(AVAudioPCMBuffer(copying: buffer), sink: sink, level: level)
            }
        } else {
            input.installTap(onBus: 0, bufferSize: frames, format: nil) { buffer, _ in
                received()
                resampler.convert(buffer, sink: sink, level: level)
            }
        }
    }

    func engineStopped(id: UUID) -> Bool {
        owner == id && engine?.isRunning == false
    }

    func stop(id: UUID) {
        guard owner == id else { return }
        owner = nil
        engine?.stop()
        if let output {
            engine?.inputNode.removeTap(onBus: 0)
            output.finish()
            self.output = nil
        }
        engine = nil
        guard let trace = activeTrace else { return }
        activeTrace = nil
        do {
            try session.setActive(false, options: .notifyOthersOnDeactivation)
            trace.mark("mic.deactivated")
        } catch { Logger.log("mic.deactivate.failed", level: .warning, session: trace.session) }
    }
}

/// The tap writes into the same mono buffer on each callback. Only the
/// samples handed off to the asynchronous network pump outlive the callback.
final class VoiceResampler: Sendable {
    let source: AVAudioFormat
    private let converter: AVAudioConverter
    private let scratch: OSAllocatedUnfairLock<AVAudioPCMBuffer>

    init?(source: AVAudioFormat) {
        guard source.sampleRate > 0, source.channelCount > 0,
              let target = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1),
              let converter = AVAudioConverter(from: source, to: target),
              let mono = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: 4096) else { return nil }
        self.source = source
        self.converter = converter
        scratch = OSAllocatedUnfairLock(uncheckedState: mono)
    }

    func convert(_ buffer: AVAudioPCMBuffer, sink: ThyraVoice.Samples.Continuation,
                 level: @escaping @MainActor @Sendable (Float) -> Void) {
        guard buffer.format == source else {
            sink.finish(throwing: SettingsFailure.invalid("Microphone input changed. Start recording again."))
            return
        }
        let samples: [Float]
        do {
            samples = try scratch.withLockUnchecked { mono in
                let count = AVAudioFrameCount(ceil(Double(buffer.frameLength) * 16_000 / source.sampleRate)) + 64
                if count > mono.frameCapacity {
                    guard let larger = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: count)
                    else { throw CocoaError(.fileReadUnknown) }
                    mono = larger
                }
                var supplied = false
                var error: NSError?
                let result = converter.convert(to: mono, error: &error) { _, status in
                    if supplied { status.pointee = .noDataNow; return nil }
                    supplied = true
                    status.pointee = .haveData
                    return buffer
                }
                guard result != .error, let data = mono.floatChannelData else {
                    throw error ?? NSError(domain: "Thyra.Audio", code: 1)
                }
                return Array(UnsafeBufferPointer(start: data[0], count: Int(mono.frameLength)))
            }
        } catch { sink.finish(throwing: error); return }
        guard !samples.isEmpty else { return }
        if case .dropped = sink.yield(samples) {
            sink.finish(throwing: SettingsFailure.invalid("The microphone connection is too slow."))
            return
        }
        let rms = sqrt(samples.reduce(Float.zero) { $0 + $1 * $1 } / Float(samples.count))
        Task { @MainActor in level(min(1, rms * 4)) }
    }
}
