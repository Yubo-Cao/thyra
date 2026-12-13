import Foundation

/// shared/remoteMic.ts and /api/voice/transcribe both take mono 16 kHz s16le.
struct VoiceAudio {
    static let frameBytes = 160 * 2
    static let maxBytes = 300 * 16_000 * 2
    private var pending = Data()

    mutating func push(_ samples: [Float]) -> [Data] {
        var frames: [Data] = []
        for sample in samples {
            let value = max(-1, min(1, Double(sample.isNaN ? 0 : sample)))
            // JavaScript Math.round rounds negative ties toward positive infinity.
            let pcm = Int16(floor(value * (value < 0 ? 32768 : 32767) + 0.5))
            pending.append(UInt8(truncatingIfNeeded: pcm))
            pending.append(UInt8(truncatingIfNeeded: pcm >> 8))
            if pending.count == Self.frameBytes { frames.append(flush()) }
        }
        return frames
    }

    mutating func flush() -> Data {
        defer { pending = Data() }
        return pending
    }

    static func wav(_ pcm: Data) throws -> Data {
        guard !pcm.isEmpty, pcm.count.isMultiple(of: 2), pcm.count <= maxBytes else {
            throw VoiceError("Record up to five minutes of audio.")
        }
        var data = Data("RIFF".utf8)
        func append<T: FixedWidthInteger>(_ value: T) {
            withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
        }
        append(UInt32(36 + pcm.count))
        data.append(contentsOf: "WAVEfmt ".utf8)
        append(UInt32(16))
        append(UInt16(1))
        append(UInt16(1))
        append(UInt32(16_000))
        append(UInt32(32_000))
        append(UInt16(2))
        append(UInt16(16))
        data.append(contentsOf: "data".utf8)
        append(UInt32(pcm.count))
        data.append(pcm)
        return data
    }
}

/// The bridge pads silence on underrun and drops bursts over one second.
/// Keep a small lead when replaying the start of a take, rebasing after stalls.
struct VoicePacer {
    private(set) var playedThrough: ContinuousClock.Instant?

    mutating func admit(at now: ContinuousClock.Instant) -> ContinuousClock.Instant? {
        let next = max(playedThrough ?? now, now) + .milliseconds(10)
        playedThrough = next
        let deadline = next - .milliseconds(100)
        return deadline > now ? deadline : nil
    }
}
