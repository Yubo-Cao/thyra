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
    private var reporting = false
    private var historyTop: Int?

    /// Sequence numbers belong to an attachment. The screen belongs to the viewer.
    /// Retain the last independent repaint until a delta actually changes it.
    mutating func restart() {
        sequence = nil
        recovering = false
    }

    mutating func apply(_ frame: ThyraRPC.WireFrame) -> Update {
        let interval = performance.beginInterval("Apply frame", id: performance.makeSignpostID())
        defer { performance.endInterval("Apply frame", interval) }
        let grid = TerminalSize(columns: frame.width, rows: frame.height)
        guard (0...1000).contains(grid.columns), (0...1000).contains(grid.rows) else { return loseBase() }
        if let next = frame.frame_seq, let sequence, next <= sequence { return .ignored }
        if let base = frame.base_seq, recovering || sequence != base || grid != size { return loseBase() }
        var result: Data
        var reuseGrid = false
        switch frame {
        case .byteFrame(let f):
            guard f.base_seq == nil || (f.frame_seq != nil && rows == nil),
                  let bytes = Data(base64Encoded: f.bytes) else { return loseBase() }
            if f.base_seq == nil {
                reuseGrid = size == grid && bytes == fullBytes
                fullBytes = bytes
            } else if !bytes.isEmpty {
                fullBytes = nil
            }
            result = reuseGrid ? Data() : bytes
            rows = nil
            historyTop = nil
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
        // Only a real reset clears the viewer's mouse modes. An identical
        // replay still carries fresh metadata and a sequence to acknowledge.
        let reset = frame.base_seq == nil && !reuseGrid
        if reset { reporting = false }
        let enabled = frame.mouse_reporting == true
        if enabled != reporting {
            result.append(contentsOf: (enabled ? "\u{1b}[?1006h\u{1b}[?1002h" : "\u{1b}[?1002l\u{1b}[?1006l").utf8)
            reporting = enabled
        }
        size = grid
        sequence = frame.frame_seq
        recovering = false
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

    private mutating func loseBase() -> Update {
        guard !recovering else { return .ignored }
        recovering = true
        sequence = nil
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
