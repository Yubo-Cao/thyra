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

    /// Inspect 10 ms RMS windows from both ends. Keep interior pauses intact;
    /// returning an all-quiet take is safer than deleting a very soft recording.
    static func trimSilence(pcm: Data, sampleRate: Int = 16_000, paddingMs: Int = 120) -> Data {
        guard !pcm.isEmpty, pcm.count.isMultiple(of: 2), pcm.count <= maxBytes,
              (100...384_000).contains(sampleRate), (0...300_000).contains(paddingMs) else { return pcm }
        let count = pcm.count / 2
        let window = sampleRate / 100
        let padding = sampleRate * paddingMs / 1000
        return pcm.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Data in
            func audible(_ start: Int) -> Bool {
                let end = min(count, start + window)
                var energy = 0
                for i in start..<end {
                    let sample = Int(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)))
                    energy += sample * sample
                }
                return energy >= 128 * 128 * (end - start)
            }
            var first = 0
            while first < count && !audible(first) { first += window }
            guard first < count else { return pcm }
            var last = ((count - 1) / window) * window
            while last > first && !audible(last) { last -= window }
            let begin = pcm.startIndex + 2 * max(0, first - padding)
            let end = pcm.startIndex + 2 * min(count, last + window + padding)
            return begin == pcm.startIndex && end == pcm.endIndex ? pcm : pcm.subdata(in: begin..<end)
        }
    }

    private static let indexTable = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8]
    private static let stepTable = [
        7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73,
        80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449,
        494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
        2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845,
        8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623,
        27086, 29794, 32767,
    ]
    private static let header: [UInt8] = [84, 65, 68, 80, 1, 1, 160, 0] // TADP v1, mono 16 kHz

    private struct Predictor {
        var sample: Int
        var index: Int

        mutating func advance(_ code: Int) {
            let step = stepTable[index]
            var change = step >> 3
            if code & 4 != 0 { change += step }
            if code & 2 != 0 { change += step >> 1 }
            if code & 1 != 0 { change += step >> 2 }
            sample = max(-32_768, min(32_767, sample + (code & 8 != 0 ? -change : change)))
            index = max(0, min(88, index + indexTable[code]))
        }

        mutating func encode(_ next: Int) -> UInt8 {
            let step = stepTable[index]
            var delta = abs(next - sample)
            var code = next < sample ? 8 : 0
            if delta >= step { code |= 4; delta -= step }
            if delta >= step >> 1 { code |= 2; delta -= step >> 1 }
            if delta >= step >> 2 { code |= 1 }
            advance(code)
            return UInt8(code)
        }
    }

    static func adpcm(_ pcm: Data) throws -> Data {
        guard !pcm.isEmpty, pcm.count.isMultiple(of: 2), pcm.count <= maxBytes else {
            throw VoiceError("Record up to five minutes of audio.")
        }
        let count = pcm.count / 2
        var result = Data(count: 16 + count / 2)
        result.replaceSubrange(0..<8, with: header)
        pcm.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            func sample(_ i: Int) -> Int {
                Int(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)))
            }
            var predictor = Predictor(sample: sample(0), index: 0)
            result.withUnsafeMutableBytes { (out: UnsafeMutableRawBufferPointer) in
                out.storeBytes(of: UInt32(count).littleEndian, toByteOffset: 8, as: UInt32.self)
                out.storeBytes(of: Int16(predictor.sample).littleEndian, toByteOffset: 12, as: Int16.self)
                for i in 1..<count {
                    let code = predictor.encode(sample(i))
                    out[16 + (i - 1) / 2] |= i.isMultiple(of: 2) ? code << 4 : code
                }
            }
        }
        return result
    }

    static func decodeADPCM(_ encoded: Data) throws -> Data {
        guard encoded.count >= 16, encoded.prefix(8).elementsEqual(header) else { throw VoiceError("Invalid TADP header.") }
        return try encoded.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Data in
            let count = Int(UInt32(littleEndian: raw.loadUnaligned(fromByteOffset: 8, as: UInt32.self)))
            guard (1...(maxBytes / 2)).contains(count), raw.count == 16 + count / 2, raw[14] <= 88, raw[15] == 0
            else { throw VoiceError("Invalid TADP data.") }
            let first = Int16(littleEndian: raw.loadUnaligned(fromByteOffset: 12, as: Int16.self))
            var predictor = Predictor(sample: Int(first), index: Int(raw[14]))
            var result = Data(count: count * 2)
            result.withUnsafeMutableBytes { (out: UnsafeMutableRawBufferPointer) in
                out.storeBytes(of: first.littleEndian, as: Int16.self)
                for i in 1..<count {
                    let packed = Int(raw[16 + (i - 1) / 2])
                    predictor.advance(i.isMultiple(of: 2) ? packed >> 4 : packed & 15)
                    out.storeBytes(of: Int16(predictor.sample).littleEndian, toByteOffset: 2 * i, as: Int16.self)
                }
            }
            return result
        }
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
