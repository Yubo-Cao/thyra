import Foundation

/// SessionEvent carries the repaint bytes but not WireFrame.width/height.
/// Measure the painted extent of Thyra's frame-to-ansi.ts format only. The
/// actual text, grapheme handling and VT state always belong to SwiftTerm.
struct PaneExtent: Equatable, Sendable {
    struct Cursor: Equatable, Sendable {
        let column: Int
        let row: Int
    }
    private(set) var cursor: Cursor?
    private(set) var columns = 0
    private(set) var rows = 0

    /// Full repaints can shrink the viewport. Deltas can only extend it,
    /// since other rows still refer to the previous coordinate system.
    mutating func update(_ data: Data, reset: Bool, knownGrid: Bool = false) -> Bool {
        // After the bridge has supplied authoritative dimensions the only
        // useful layout information is the short cursor suffix. Avoid copying
        // or scanning all styled rows on every repaint.
        if knownGrid, let marker = data.suffix(128).range(of: Self.tail, options: .backwards) {
            var suffix = Data(Self.full)
            suffix.append(data[marker.lowerBound...])
            var next = Self()
            guard next.update(suffix, reset: true), next.cursor != cursor else { return false }
            cursor = next.cursor
            return true
        }
        let bytes = Array(data)
        guard bytes.starts(with: Self.full) || bytes.starts(with: Self.delta) else { return false }
        var next = reset ? Self() : self
        var row = 1, column = 1
        var i = 0
        while i < bytes.count {
            let start = i
            while i < bytes.count, bytes[i] != 0x1b {
                if bytes[i] < 0x20 { return false }
                i += 1
            }
            if start < i {
                // The bridge anchors the next column with CHA after every
                // wide cell. Only a final wide cell can lack that anchor.
                let run = bytes[start..<i]
                if run.allSatisfy({ $0 < 0x80 }) {
                    column += run.count
                } else {
                    let text = String(decoding: run, as: UTF8.self)
                    column += text.count
                    // An unanchored trailing symbol may be wide. Reserve
                    // space without changing the cursor or the VT bytes.
                    if let last = text.last, let base = last.unicodeScalars.first,
                       base.value >= 0x1100, base.properties.generalCategory != .privateUse,
                       !(0x2500...0x28ff).contains(base.value) {
                        next.include(column, row)
                    }
                }
                next.include(column - 1, row)
            }
            guard i + 1 < bytes.count else { return false }
            i += 1
            if bytes[i] == 0x5d {
                // OSC 8 link target, terminated by ST. Never count the URI.
                i += 1
                while i < bytes.count, bytes[i] != 0x1b { i += 1 }
                guard i + 1 < bytes.count, bytes[i + 1] == 0x5c else { return false }
                i += 2
                continue
            }
            guard bytes[i] == 0x5b else { return false }
            i += 1
            let parameters = i
            while i < bytes.count, (0x20...0x3f).contains(bytes[i]) { i += 1 }
            guard i < bytes.count else { return false }
            let args = bytes[parameters..<i]
            let command = bytes[i]
            i += 1
            switch command {
            case 0x48: // CUP
                let parts = args.split(separator: 59, maxSplits: 2, omittingEmptySubsequences: false)
                if args.isEmpty { row = 1; column = 1 }
                else {
                    guard parts.count == 2, let y = Self.coordinate(parts[0]),
                          let x = Self.coordinate(parts[1]) else { return false }
                    row = y
                    column = x
                }
                next.include(column, row)
            case 0x47: // CHA
                guard let x = Self.coordinate(args) else { return false }
                column = x
                next.include(column, row)
            case 0x68, 0x6c: // DECTCEM in the cursor tail, after the final CUP
                if args.elementsEqual("?25".utf8) {
                    next.cursor = command == 0x68 ? Cursor(column: min(1000, column), row: row) : nil
                }
            case 0x4a, 0x4b, 0x6d, 0x71, 0x53, 0x54: break
            default: return false
            }
        }
        guard next != self, next.rows > 0, next.columns > 0 else { return false }
        self = next
        return true
    }

    private static let tail = Data("\u{1b}[?7h".utf8)
    private static let full = Array("\u{1b}[0m\u{1b}[H\u{1b}[2J\u{1b}[?7l".utf8)
    private static let delta = Array("\u{1b}[0m\u{1b}[?7l".utf8)

    private static func coordinate(_ bytes: ArraySlice<UInt8>) -> Int? {
        guard bytes.count <= 4, let n = Int(String(decoding: bytes, as: UTF8.self)),
              (1...1000).contains(n) else { return nil }
        return n
    }

    private mutating func include(_ column: Int, _ row: Int) {
        columns = min(1000, max(columns, column))
        rows = max(rows, row)
    }
}
