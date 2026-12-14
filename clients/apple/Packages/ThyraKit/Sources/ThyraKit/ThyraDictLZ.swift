import Foundation

/// The history of a new frame branches from its acknowledged base, not necessarily
/// the last packet received. Keep the snapshots immutable until decoding succeeds.
struct ThyraDictLZ: Sendable {
    static let maxHistoryBytes = 16_384
    static let maxOutputBytes = 2 * 1024 * 1024
    enum Failure: Error { case malformed, tooLarge, missingBase }

    // shared/terminal-dict-v1.txt, including the eight trailing spaces and LF.
    static let presetDictionary: Data = {
        let commands = "0m m ?7l ?7h 2K K H 2J ?25h ?25l r 1S 1T 2S 2T 38;2; 48;2; 38;5; 48;5; 1m 2m 3m 4m 7m 22m 23m 24m 27m 39m 49m"
        var text = commands.split(separator: " ").map { "\u{1b}[" + $0 }.joined()
        for color in Array(30...37) + Array(90...97) { text += "\u{1b}[\(color)m" }
        text += "]8;;\u{1b}\\"
        text += String(repeating: "─", count: 80)
        text += String(repeating: "═", count: 80)
        text += "╭╮╰╯┌┐└┘│┃║├┤┬┴┼❯ › → ● ○ ✓ ✗ ⚠ ⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
        text += "Claude CodeCodexCursorThinkingRead(Edit(Write(Bash(Grep(Glob(ToolResultErrorWarningSuccessCompletedRunningPendingQueued"
        text += "tokenscontextmodelcostmssecsMBKBGBhttp://https://localhost127.0.0.1/home//Users/src/test/packages/clients/server/shared/"
        text += "import export const let var function return async await class struct enum protocol public private internal static final override "
        text += "guard if else switch case for while try catch throw new true false null undefined nil self this super String Int Bool Void Error Result Task Actor Data URL JSON UTF8utf8"
        text += ".ts.tsx.swift.py.rs.go.json.md.yml.shgit statusgit diffgit commitbun testswift testnpm runcargo test        \n"
        return Data(text.utf8)
    }()

    private var states: [(seq: Int, history: Data)] = []
    private(set) var history = Data()

    func history(for seq: Int) -> Data? {
        states.last(where: { $0.seq == seq })?.history
    }

    mutating func apply(_ payload: Data, compressed: Bool, seq: Int?, baseSeq: Int?, reset: Bool) throws -> Data {
        let base: Data
        if reset {
            base = Data()
        } else if let baseSeq {
            guard let saved = history(for: baseSeq) else { throw Failure.missingBase }
            base = saved
        } else {
            base = history
        }
        guard payload.count <= Self.maxOutputBytes else { throw Failure.tooLarge }
        let bytes = compressed ? try Self.decode(payload, history: base) : payload
        if reset { states.removeAll(keepingCapacity: true) }
        if bytes.isEmpty {
            history = base
        } else {
            let kept = min(bytes.count, Self.maxHistoryBytes)
            var next = Data(capacity: min(Self.maxHistoryBytes, base.count + kept))
            next.append(base.suffix(Self.maxHistoryBytes - kept))
            next.append(bytes.suffix(kept))
            history = next
        }
        if let seq {
            states.removeAll { $0.seq == seq }
            states.append((seq, history))
            if states.count > 16 { states.removeFirst() }
        }
        return bytes
    }

    static func decode(_ payload: Data, history: Data = Data()) throws -> Data {
        guard payload.count <= maxOutputBytes else { throw Failure.tooLarge }
        let preset = presetDictionary
        let rolling = history.suffix(maxHistoryBytes)
        let prefix = preset.count + rolling.count
        return try payload.withUnsafeBytes { (input: UnsafeRawBufferPointer) -> Data in
            var output = [UInt8]()
            output.reserveCapacity(min(maxOutputBytes, input.count * 2))
            var i = 0
            func read() throws -> Int {
                guard i < input.count else { throw Failure.malformed }
                defer { i += 1 }
                return Int(input[i])
            }
            while i < input.count {
                let tag = try read()
                if tag < 0x80 {
                    let count = tag + 1
                    guard i + count <= input.count else { throw Failure.malformed }
                    guard output.count + count <= maxOutputBytes else { throw Failure.tooLarge }
                    output.append(contentsOf: input[i..<(i + count)])
                    i += count
                    continue
                }
                let length: Int
                let distance: Int
                if tag < 0xc0 {
                    length = ((tag >> 2) & 15) + 3
                    distance = try ((tag & 3) << 8) + read() + 1
                } else {
                    if tag < 0xf0 {
                        length = tag - 0xc0 + 4
                    } else {
                        length = try ((tag & 15) << 8) + read() + 4
                    }
                    let high = try read()
                    distance = try (high << 8) + read() + 1
                }
                guard output.count + length <= maxOutputBytes else { throw Failure.tooLarge }
                var source = prefix + output.count - distance
                guard source >= 0 else { throw Failure.malformed }
                // The source can cross both boundaries and overlap the destination.
                for _ in 0..<length {
                    let byte: UInt8
                    if source < preset.count { byte = preset[source] }
                    else if source < prefix { byte = rolling[rolling.startIndex + source - preset.count] }
                    else { byte = output[source - prefix] }
                    output.append(byte)
                    source += 1
                }
            }
            return Data(output)
        }
    }

    /// Match the bridge's bounded 32-probe search and nearest-match tie breaking.
    static func encode(_ bytes: Data, history: Data = Data()) -> Data {
        var window = Array(presetDictionary)
        window.append(contentsOf: history.suffix(maxHistoryBytes))
        var i = window.count
        window.append(contentsOf: bytes)
        var heads = [Int](repeating: -1, count: 8192)
        var links = [Int](repeating: -1, count: min(65_536, window.count))
        @discardableResult
        func insert(_ i: Int) -> Int {
            let hash = (Int(window[i]) * 251 * 251 + Int(window[i + 1]) * 251 + Int(window[i + 2])) & 8191
            let previous = heads[hash]
            links[i & 0xffff] = previous
            heads[hash] = i
            return previous
        }
        for p in 0..<i where p + 2 < window.count { insert(p) }
        var encoded = Data()
        var start = i
        func flush(_ end: Int) {
            guard end > start else { return }
            encoded.append(UInt8(end - start - 1))
            encoded.append(contentsOf: window[start..<end])
            start = end
        }
        while i < window.count {
            var previous = i + 2 < window.count ? insert(i) : -1
            var distance = 0
            var length = 0
            let limit = min(4099, window.count - i)
            for _ in 0..<32 {
                guard previous >= 0, i - previous <= 65_536 else { break }
                if window[previous + length] == window[i + length] {
                    var size = 0
                    while size < limit, window[previous + size] == window[i + size] { size += 1 }
                    if size > length, size >= (i - previous <= 1024 ? 3 : 4) {
                        length = size
                        distance = i - previous
                        if length == limit { break }
                    }
                }
                previous = links[previous & 0xffff]
            }
            if length == 0 {
                i += 1
                if i - start == 128 { flush(i) }
                continue
            }
            flush(i)
            let d = distance - 1
            if length <= 18, distance <= 1024 {
                encoded.append(UInt8(0x80 | ((length - 3) << 2) | (d >> 8)))
            } else {
                if length <= 51 {
                    encoded.append(UInt8(0xc0 + length - 4))
                } else {
                    encoded.append(UInt8(0xf0 | ((length - 4) >> 8)))
                    encoded.append(UInt8(truncatingIfNeeded: length - 4))
                }
                encoded.append(UInt8(d >> 8))
            }
            encoded.append(UInt8(truncatingIfNeeded: d))
            for p in (i + 1)..<(i + length) where p + 2 < window.count { insert(p) }
            i += length
            start = i
        }
        flush(i)
        return encoded
    }
}
