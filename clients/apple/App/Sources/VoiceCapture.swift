import AVFAudio
import ThyraKit

/// One tap per device. The audio thread only converts and hands off a bounded
/// amount of audio. A stalled network must not build an ever older recording.
@MainActor
final class VoiceCapture {
    private static weak var owner: VoiceCapture?
    private let engine = AVAudioEngine()
    private var output: ThyraVoice.Samples.Continuation?

    func start(level: @escaping @MainActor @Sendable (Float) -> Void) throws -> ThyraVoice.Samples {
        try Task.checkCancellation()
        guard Self.owner == nil else { throw SettingsFailure.invalid("Another window is recording.") }
        Self.owner = self
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord, mode: .default, options: [.allowBluetoothHFP, .defaultToSpeaker])
            try session.setPreferredIOBufferDuration(0.01)
            try session.setActive(true)
            let input = engine.inputNode
            let source = input.outputFormat(forBus: 0)
            guard source.sampleRate > 0, source.channelCount > 0,
                  let target = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1),
                  let converter = AVAudioConverter(from: source, to: target)
            else { throw SettingsFailure.invalid("No microphone input available.") }
            let (samples, sink) = ThyraVoice.Samples.makeStream(bufferingPolicy: .bufferingNewest(8))
            try Self.install(input, converter: converter, sink: sink, level: level)
            output = sink
            try engine.start()
            return samples
        } catch {
            stop()
            throw error
        }
    }

    nonisolated private static func install(_ input: AVAudioInputNode, converter: AVAudioConverter,
                                            sink: ThyraVoice.Samples.Continuation,
                                            level: @escaping @MainActor @Sendable (Float) -> Void) throws {
        let frames = AVAudioFrameCount(converter.inputFormat.sampleRate / 100)
        if #available(iOS 27, *) {
            try input.installAudioTap(onBus: 0, bufferSize: frames, format: nil) { buffer, _ in
                convert(AVAudioPCMBuffer(copying: buffer), with: converter, sink: sink, level: level)
            }
        } else {
            input.installTap(onBus: 0, bufferSize: frames, format: nil) { buffer, _ in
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

    func stop() {
        guard Self.owner === self else { return }
        Self.owner = nil
        if let output {
            engine.stop()
            engine.inputNode.removeTap(onBus: 0)
            output.finish()
            self.output = nil
        }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
