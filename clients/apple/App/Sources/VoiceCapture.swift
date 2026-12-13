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

    func start(id: UUID, trace: MicTrace, level: @escaping @MainActor @Sendable (Float) -> Void) throws -> ThyraVoice.Samples {
        try Task.checkCancellation()
        guard owner == nil else { throw SettingsFailure.invalid("Another window is recording.") }
        owner = id
        #if DEBUG && targetEnvironment(simulator)
            // Simulator audio services can abort in AURemoteIO before
            // AVAudioEngine returns an error. Exercise the real transport
            // and UI with silence on headless test machines.
            if ProcessInfo.processInfo.arguments.contains("--silent-test-mic") {
                let (stream, sink) = ThyraVoice.Samples.makeStream(bufferingPolicy: .bufferingNewest(8))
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
                return stream
            }
        #endif
        do {
            let session = AVAudioSession.sharedInstance()
            trace.mark("mic.category")
            try session.setCategory(.playAndRecord, mode: .default, options: [.allowBluetoothHFP, .defaultToSpeaker])
            try session.setPreferredIOBufferDuration(0.01)
            trace.mark("mic.activate")
            try session.setActive(true)
            trace.mark("mic.active")
            try Task.checkCancellation()
            guard session.isInputAvailable else { throw SettingsFailure.invalid("No microphone input available.") }
            trace.mark("mic.engine.prepare")
            let engine = AVAudioEngine()
            self.engine = engine
            let input = engine.inputNode
            let source = input.outputFormat(forBus: 0)
            guard source.sampleRate > 0, source.channelCount > 0,
                  let target = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1),
                  let converter = AVAudioConverter(from: source, to: target)
            else { throw SettingsFailure.invalid("No microphone input available.") }
            let (samples, sink) = ThyraVoice.Samples.makeStream(bufferingPolicy: .bufferingNewest(8))
            try Self.install(input, trace: trace, converter: converter, sink: sink, level: level)
            output = sink
            trace.mark("mic.engine.start")
            try engine.start()
            trace.mark("mic.engine.running")
            return samples
        } catch {
            stop(id: id)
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
            sink.yield(samples)
            let rms = sqrt(samples.reduce(Float.zero) { $0 + $1 * $1 } / Float(samples.count))
            Task { @MainActor in level(min(1, rms * 4)) }
        }
    }

    func stop(id: UUID) {
        guard owner == id else { return }
        owner = nil
        if let output {
            engine?.stop()
            engine?.inputNode.removeTap(onBus: 0)
            output.finish()
            self.output = nil
        }
        #if DEBUG && targetEnvironment(simulator)
            if ProcessInfo.processInfo.arguments.contains("--silent-test-mic") { return }
        #endif
        engine = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
