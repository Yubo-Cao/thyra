import os
import AVFAudio
import ThyraKit

/// One tap per device. The audio thread only converts and hands off a bounded
/// amount of audio. A stalled network must not build an ever older recording.
actor VoiceCapture {
    static let shared = VoiceCapture()
    private var owner: UUID?
    private var engine: AVAudioEngine?
    private var output: ThyraVoice.Samples.Continuation?

    private var warmPanes: Set<UUID> = []
    private var active = false

    // Warm only with existing consent. No tap or running input between presses.
    func warm(pane: UUID, session: UUID) {
        guard !Task.isCancelled else { return }
        warmPanes.insert(pane)
        guard owner == nil, !active, AVAudioApplication.shared.recordPermission == .granted else { return }
        let trace = MicTrace(session: session)
        do { try prepare(trace) }
        catch { trace.mark("mic.warm.failed"); deactivate() }
    }

    func cool(pane: UUID) {
        warmPanes.remove(pane)
        if owner == nil && warmPanes.isEmpty { deactivate() }
    }

    func invalidate() {
        if let owner { stop(id: owner) }
        deactivate()
    }

    private func prepare(_ trace: MicTrace) throws {
        if active { trace.mark("mic.warm"); return }
        let session = AVAudioSession.sharedInstance()
        trace.mark("mic.category")
        try session.setCategory(.playAndRecord, mode: .default,
                                options: [.mixWithOthers, .allowBluetoothHFP, .defaultToSpeaker])
        try session.setPreferredIOBufferDuration(0.01)
        trace.mark("mic.activate")
        try session.setActive(true)
        active = true
        trace.mark("mic.active")
        #if DEBUG && targetEnvironment(simulator)
            if ProcessInfo.processInfo.arguments.contains("--silent-test-mic") { return }
        #endif
        guard session.isInputAvailable else { throw SettingsFailure.invalid("No microphone input available.") }
        trace.mark("mic.engine.prepare")
        let engine = AVAudioEngine()
        let source = engine.inputNode.outputFormat(forBus: 0)
        guard source.sampleRate > 0, source.channelCount > 0 else {
            throw SettingsFailure.invalid("No microphone input available.")
        }
        engine.prepare()
        self.engine = engine
        trace.mark("mic.engine.prepared")
    }

    func start(id: UUID, trace: MicTrace, level: @escaping @MainActor @Sendable (Float) -> Void) throws -> ThyraVoice.Samples {
        try Task.checkCancellation()
        guard owner == nil else { throw SettingsFailure.invalid("Another window is recording.") }
        owner = id
        do {
            try prepare(trace)
            try Task.checkCancellation()
            // At 10 ms/tap this covers even the bridge's 45 s dictation startup.
            // Never evict the first syllable in favor of later audio.
            let (samples, sink) = ThyraVoice.Samples.makeStream(bufferingPolicy: .bufferingOldest(4_608))
            #if DEBUG && targetEnvironment(simulator)
                if ProcessInfo.processInfo.arguments.contains("--silent-test-mic") {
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
            guard let engine else { throw SettingsFailure.invalid("No microphone input available.") }
            let input = engine.inputNode
            let source = input.outputFormat(forBus: 0)
            guard source.sampleRate > 0, source.channelCount > 0,
                  let target = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1),
                  let converter = AVAudioConverter(from: source, to: target)
            else { throw SettingsFailure.invalid("No microphone input available.") }
            try Self.install(input, trace: trace, converter: converter, sink: sink, level: level)
            output = sink
            trace.mark("mic.engine.start")
            try engine.start()
            trace.mark("mic.engine.running")
            return samples
        } catch {
            stop(id: id)
            deactivate()
            throw error
        }
    }

    nonisolated private static func install(_ input: AVAudioInputNode, trace: MicTrace, converter: AVAudioConverter,
                                            sink: ThyraVoice.Samples.Continuation,
                                            level: @escaping @MainActor @Sendable (Float) -> Void) throws {
        let first = OSAllocatedUnfairLock(initialState: true)
        @Sendable func received() {
            if first.withLock({ let value = $0; $0 = false; return value }) { trace.mark("mic.buffer") }
        }
        let frames = AVAudioFrameCount(converter.inputFormat.sampleRate / 100)
        if #available(iOS 27, *) {
            try input.installAudioTap(onBus: 0, bufferSize: frames, format: nil) { buffer, _ in
                received()
                convert(AVAudioPCMBuffer(copying: buffer), with: converter, sink: sink, level: level)
            }
        } else {
            input.installTap(onBus: 0, bufferSize: frames, format: nil) { buffer, _ in
                received()
                convert(buffer, with: converter, sink: sink, level: level)
            }
        }
    }

    nonisolated static func convert(_ buffer: AVAudioPCMBuffer, with converter: AVAudioConverter,
                                    sink: ThyraVoice.Samples.Continuation,
                                    level: @escaping @MainActor @Sendable (Float) -> Void) {
        let count = ceil(Double(buffer.frameLength) * 16_000 / buffer.format.sampleRate)
        guard let mono = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: UInt32(count) + 64)
        else { sink.finish(throwing: CocoaError(.fileReadUnknown)); return }
        var supplied = false
        var error: NSError?
        let result = converter.convert(to: mono, error: &error) { _, status in
            if supplied { status.pointee = .noDataNow; return nil }
            supplied = true
            status.pointee = .haveData
            return buffer
        }
        guard result != .error, let data = mono.floatChannelData else {
            sink.finish(throwing: error ?? NSError(domain: "Thyra.Audio", code: 1))
            return
        }
        if mono.frameLength > 0 {
            let samples = Array(UnsafeBufferPointer(start: data[0], count: Int(mono.frameLength)))
            if case .dropped = sink.yield(samples) {
                sink.finish(throwing: SettingsFailure.invalid("The microphone connection is too slow."))
                return
            }
            let rms = sqrt(samples.reduce(Float.zero) { $0 + $1 * $1 } / Float(samples.count))
            Task { @MainActor in level(min(1, rms * 4)) }
        }
    }

    func stop(id: UUID) {
        guard owner == id else { return }
        owner = nil
        if let output {
            engine?.pause()
            engine?.inputNode.removeTap(onBus: 0)
            output.finish()
            self.output = nil
        }
        if warmPanes.isEmpty { deactivate() }
    }

    private func deactivate() {
        engine?.stop()
        engine = nil
        guard active else { return }
        active = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
