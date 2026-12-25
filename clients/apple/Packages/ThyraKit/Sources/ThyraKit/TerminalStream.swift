import os
import Foundation
import SessionKit

/// Per-viewer sequence state. Only an independent repaint can establish a lost base.
struct TerminalStream {
    enum Update: Equatable {
        case output(Data, reset: Bool, sequence: Int?)
        case resync, ignored
    }
    private var sequence: Int?
    private var size: TerminalSize?
    private var rows: [String]?
    private var tail = ""
    private var recovering = false
    private var fullBytes: Data?
    private var byteReplay: Data?
    private var reporting = false
    private var historyTop: Int?
    private var resuming = false
    private var sawModeSync = false
    private var modeScanTail = Data()
    private(set) var chunkProgress: LinkQuality.ChunkProgress?
    /// The bridge streams the terminal's own VT output (`terminal_stream_continuous`),
    /// so a byte delta still applies after the grid size changed. Viewport
    /// repaint streams start a new base on every size change instead.
    var continuous = false
    var lastSeq: Int? { recovering || chunkProgress != nil ? nil : sequence }

    /// True only once an entire initial paint has arrived: for continuous
    /// herdr-core streams this requires the post-repaint `?9001[hl]` completion
    /// trailer across all chunks/credit windows; for snapshot streams it requires
    /// an unchunked replayable base.
    var initialPaintComplete: Bool {
        guard !recovering, chunkProgress == nil, sequence != nil, rawRendererReplay != nil else { return false }
        return continuous ? sawModeSync : true
    }

    /// A bridge can decline a resume and start a fresh sequence at one.
    mutating func restart(resuming: Bool = false) {
        self.resuming = resuming && lastSeq != nil
        if !self.resuming {
            sequence = nil
            sawModeSync = false
            modeScanTail.removeAll()
        }
        chunkProgress = nil
        recovering = false
    }

    /// Scans raw continuous VT bytes across chunk boundaries for midstream
    /// repaint prefixes (`CAN + ESC`) and initial-paint completion markers
    /// (`CSI ? 9001 h/l`).
    private mutating func scanContinuousControl(_ bytes: Data, reset: Bool) {
        if reset {
            sawModeSync = false
            modeScanTail.removeAll()
        }
        guard continuous, !bytes.isEmpty else { return }
        var combined = modeScanTail
        combined.append(bytes)
        let raw = Array(combined)
        let count = raw.count
        var i = 0
        while i < count {
            if raw[i] == 0x18 {
                if i + 1 >= count || raw[i + 1] == 0x1b {
                    sawModeSync = false
                }
            } else if raw[i] == 0x1b, i + 7 < count,
                      raw[i + 1] == 0x5b, // '['
                      raw[i + 2] == 0x3f, // '?'
                      raw[i + 3] == 0x39, // '9'
                      raw[i + 4] == 0x30, // '0'
                      raw[i + 5] == 0x30, // '0'
                      raw[i + 6] == 0x31, // '1'
                      raw[i + 7] == 0x68 || raw[i + 7] == 0x6c { // 'h' | 'l'
                sawModeSync = true
                i += 8
                continue
            }
            i += 1
        }
        modeScanTail = Data(raw.suffix(7))
    }

    mutating func apply(_ frame: DecodedBinaryFrame) -> Update {
        applyBytes(frame.bytes, grid: .init(columns: frame.width, rows: frame.height),
                   full: frame.full, next: frame.frameSeq, base: frame.baseSeq, mouse: frame.mouseReporting,
                   index: frame.chunkIndex, total: frame.chunkTotal)
    }

    private mutating func applyBytes(_ bytes: Data, grid: TerminalSize, full: Bool,
                                     next: Int?, base: Int?, mouse: Bool, index: Int?, total: Int?) -> Update {
        guard (0...1000).contains(grid.columns), (0...1000).contains(grid.rows) else { return loseBase() }
        let continuation = (index ?? 0) > 0
        let independent = base == nil && !continuation
        if let next, let sequence, next <= sequence, !(resuming && independent) {
            if !continuation || next < sequence || (index ?? 0) < (chunkProgress?.received ?? Int.max) {
                return .ignored
            }
        }
        if let base, recovering || sequence != base || (grid != size && !continuous) || rows != nil || next == nil {
            return loseBase()
        }
        if let index, let total {
            guard index >= 0, index < total, total <= 65_535 else { return loseBase() }
            if continuation {
                // Live input can preempt the plan and change the remaining count.
                guard !recovering, !full, grid == size, chunkProgress?.received == index else { return loseBase() }
            } else if full != independent { return loseBase() }
            chunkProgress = index + 1 == total ? nil : .init(received: index + 1, total: total)
        } else {
            guard index == nil, total == nil, chunkProgress == nil || independent else { return loseBase() }
            chunkProgress = nil
        }
        let reuse = independent && index == nil && size == grid && bytes == fullBytes
        if independent { fullBytes = index == nil ? bytes : nil }
        else if !bytes.isEmpty { fullBytes = nil }
        rows = nil
        historyTop = nil
        scanContinuousControl(bytes, reset: independent && !reuse)
        return finish(reuse ? Data() : bytes, grid: grid, reset: independent && !reuse, mouse: mouse, next: next)
    }

    mutating func apply(_ frame: ThyraRPC.WireFrame) -> Update {
        let interval = performance.beginInterval("Apply frame", id: performance.makeSignpostID())
        defer { performance.endInterval("Apply frame", interval) }
        let grid = TerminalSize(columns: frame.width, rows: frame.height)
        guard (0...1000).contains(grid.columns), (0...1000).contains(grid.rows) else { return loseBase() }
        if case .byteFrame(let f) = frame {
            guard let bytes = Data(base64Encoded: f.bytes) else { return loseBase() }
            return applyBytes(bytes, grid: grid, full: f.full, next: f.frame_seq, base: f.base_seq,
                              mouse: f.mouse_reporting == true, index: f.chunk_index, total: f.chunk_total)
        }
        if let next = frame.frame_seq, let sequence, next <= sequence, !(resuming && frame.base_seq == nil) { return .ignored }
        if let base = frame.base_seq, recovering || sequence != base || grid != size || chunkProgress != nil { return loseBase() }
        chunkProgress = nil
        var result: Data
        var reuseGrid = false
        switch frame {
        case .byteFrame: return loseBase()
        case .rowFrame(let f):
            guard f.rows.count == grid.rows else { return loseBase() }
            fullBytes = nil
            historyTop = f.history?.top
            if !recovering, grid == size, let previous = rows, previous.count == f.rows.count {
                // A reattach requires a new sequence base on the wire, but the
                // engine still holds the old grid. Repaint just the changed rows.
                reuseGrid = true
                result = Self.patch(from: previous, to: f.rows, indices: f.rows.indices,
                                    tail: f.tail, previousTail: tail)
            } else {
                result = Self.paint(f.rows, tail: f.tail)
            }
            rows = f.rows
            tail = f.tail
        case .deltaFrame(let f):
            guard let previous = rows else { return loseBase() }
            var next = previous
            var ordered = true
            var last = -1
            for entry in f.changed {
                guard previous.indices.contains(entry.index) else { return loseBase() }
                if entry.index <= last { ordered = false }
                last = entry.index
                next[entry.index] = entry.row
            }
            let nextTail = f.tail ?? tail
            // The bridge emits sorted unique changes. A noncanonical delta
            // still uses last-write-wins and ascending screen order.
            if let top = f.history?.top, let old = historyTop, top >= 0, old >= 0,
               top != old, abs(top - old) < previous.count, f.changed.count > previous.count / 2 {
                result = Self.patch(from: previous, to: next, indices: next.indices,
                                    tail: nextTail, previousTail: tail, shift: top - old)
            } else if ordered {
                result = Self.patch(from: previous, to: next, indices: f.changed.lazy.map(\.index),
                                    tail: nextTail, previousTail: tail)
            } else {
                result = Self.patch(from: previous, to: next, indices: next.indices,
                                    tail: nextTail, previousTail: tail)
            }
            historyTop = f.history?.top
            rows = next
            tail = nextTail
        }
        return finish(result, grid: grid, reset: frame.base_seq == nil && !reuseGrid,
                      mouse: frame.mouse_reporting == true, next: frame.frame_seq)
    }

    private mutating func finish(_ data: Data, grid: TerminalSize, reset: Bool, mouse enabled: Bool, next: Int?) -> Update {
        var result = data
        // Only a real reset clears the viewer's mouse modes.
        if reset { reporting = false }
        if enabled != reporting {
            result.append(contentsOf: (enabled ? "\u{1b}[?1006h\u{1b}[?1002h" : "\u{1b}[?1002l\u{1b}[?1006l").utf8)
            reporting = enabled
        }
        // A new renderer needs the entire VT chain, including the first
        // priority band and preloaded scrollback, before accepting a resumed
        // delta. Keep it bounded at 512 KiB.
        let maxReplayBytes = 512 * 1024
        if rows != nil { byteReplay = nil }
        else if reset { byteReplay = result.count <= maxReplayBytes ? result : nil }
        else if !result.isEmpty, let count = byteReplay?.count {
            if count + result.count <= maxReplayBytes { byteReplay?.append(result) }
            else { byteReplay = nil }
        }
        size = grid
        sequence = next
        recovering = false
        resuming = false
        return .output(result, reset: reset, sequence: sequence)
    }

    // Reuse the independent base we already retain for delta comparisons.
    // ANSI deltas invalidate fullBytes. Never replay a base after edits or
    // sequence loss, even if a later empty delta only changes the cursor.
    var repaint: Data? {
        guard !recovering, var data = fullBytes ?? rows.map({ Self.paint($0, tail: tail) }),
              !data.isEmpty else { return nil }
        if reporting { data.append(contentsOf: "\u{1b}[?1006h\u{1b}[?1002h".utf8) }
        return data
    }

    private var rawRendererReplay: Data? { repaint ?? byteReplay }

    /// Never expose a truncated continuous initial paint (before `?9001[hl]`)
    /// or an in-progress chunked frame to `requestRepaint()`.
    var rendererReplay: Data? {
        guard !recovering, chunkProgress == nil, (!continuous || sawModeSync) else { return nil }
        return rawRendererReplay
    }

    private static func paint(_ rows: [String], tail: String) -> Data {
        var repaint = "\u{1b}[0m\u{1b}[H\u{1b}[2J\u{1b}[?7l"
        for (index, row) in rows.enumerated() {
            if index > 0 { repaint += Self.position(index) }
            repaint += row
        }
        repaint += tail
        return Data(repaint.utf8)
    }

    private static func patch(from previous: [String], to rows: [String], indices: some Sequence<Int>,
                              tail: String, previousTail: String, shift: Int = 0) -> Data {
        var repaint = ""
        if shift != 0 {
            // Move intact rows in SwiftTerm instead of re-parsing their glyphs
            // and attributes. Compare every destination, including exposed rows.
            repaint = "\u{1b}[0m\u{1b}[?7l\u{1b}[\(abs(shift))" + (shift > 0 ? "S" : "T")
        }
        for index in indices {
            let source = index + shift
            let before = previous.indices.contains(source) ? previous[source] : ""
            guard rows[index] != before else { continue }
            if repaint.isEmpty { repaint = "\u{1b}[0m\u{1b}[?7l" }
            repaint += position(index)
            repaint += "\u{1b}[0m\u{1b}[2K"
            repaint += rows[index]
        }
        if repaint.isEmpty {
            guard tail != previousTail else { return Data() }
            repaint = "\u{1b}[0m\u{1b}[?7l"
        }
        repaint += tail
        return Data(repaint.utf8)
    }

    private static func position(_ row: Int) -> String { "\u{1b}[\(row + 1);1H" }

    mutating func loseBase() -> Update {
        guard !recovering else { return .ignored }
        recovering = true
        resuming = false
        sawModeSync = false
        modeScanTail.removeAll()
        chunkProgress = nil
        sequence = nil
        fullBytes = nil
        byteReplay = nil
        rows = nil
        return .resync
    }
}

extension ThyraRPC.TerminalKey {
    private static let named: [String: Name] = [
        "Backspace": .backspace, "Enter": .enter, "Escape": .esc, "Tab": .tab, "Insert": .insert,
        "Delete": .delete, "Home": .home, "End": .end, "PageUp": .pageUp, "PageDown": .pageDown,
        "ArrowLeft": .left, "ArrowRight": .right, "ArrowUp": .up, "ArrowDown": .down,
    ]
    private static let punctuation = ["Slash": "/", "Backslash": "\\", "BracketLeft": "[", "BracketRight": "]",
                                      "Backquote": "`", "Quote": "'", "Semicolon": ";", "Comma": ",",
                                      "Period": ".", "Minus": "-", "Equal": "="]

    public init?(_ event: SessionKit.TerminalKey) {
        let mods = Int(event.modifiers.rawValue & 15)
        if let name = Self.named[event.key] {
            self.init(key: name, mods: mods, kind: .press)
        } else if event.key.hasPrefix("F"), let fn = Int(event.key.dropFirst()), (1...24).contains(fn), event.key == "F\(fn)" {
            self.init(key: .f, fn: fn, mods: mods, kind: .press)
        } else {
            guard event.key.unicodeScalars.count == 1 else { return nil }
            let shifted = event.modifiers.contains(.shift)
            var base = event.key
            if let code = event.code, shifted || event.key.unicodeScalars.first?.properties.generalCategory == .control {
                if let punctuation = Self.punctuation[code] { base = punctuation }
                else if code.hasPrefix("Key"), code.count == 4 { base = code.suffix(1).lowercased() }
                else if code.hasPrefix("Digit"), code.count == 6 { base = String(code.suffix(1)) }
            } else if shifted, event.key.lowercased().unicodeScalars.count == 1 {
                base = event.key.lowercased()
            }
            guard base.unicodeScalars.first?.properties.generalCategory != .control else { return nil }
            self.init(key: .char, char: base, shifted: shifted && base != event.key ? event.key : nil,
                      text: mods & 14 == 0 ? event.key : nil, mods: mods, kind: .press)
        }
    }
}

private let performance = OSSignposter(subsystem: "fun.yubo.thyra", category: .pointsOfInterest)
