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
        var replay = false
        switch frame {
        case .byteFrame(let f):
            guard f.base_seq == nil || (f.frame_seq != nil && rows == nil),
                  let bytes = Data(base64Encoded: f.bytes) else { return loseBase() }
            if f.base_seq == nil {
                replay = size == grid && bytes == fullBytes
                fullBytes = bytes
            } else if !bytes.isEmpty {
                fullBytes = nil
            }
            result = bytes
            rows = nil
        case .rowFrame(let f):
            guard f.rows.count == grid.rows else { return loseBase() }
            replay = size == grid && f.rows == rows && f.tail == tail
            fullBytes = nil
            var repaint = "\u{1b}[0m\u{1b}[H\u{1b}[2J\u{1b}[?7l"
            for (index, row) in f.rows.enumerated() {
                if index > 0 { repaint += position(index) }
                repaint += row
            }
            rows = f.rows
            tail = f.tail
            result = Data((repaint + tail).utf8)
        case .deltaFrame(let f):
            guard let previous = rows, f.changed.allSatisfy({ previous.indices.contains($0.index) }) else {
                return loseBase()
            }
            var changed: [Int: String] = [:]
            for entry in f.changed { changed[entry.index] = entry.row }
            var repaint = ""
            for index in changed.keys.sorted() {
                guard let row = changed[index], row != previous[index] else { continue }
                repaint += position(index) + "\u{1b}[0m\u{1b}[2K" + row
                rows?[index] = row
            }
            let nextTail = f.tail ?? tail
            result = repaint.isEmpty && nextTail == tail ? Data() : Data(("\u{1b}[0m\u{1b}[?7l" + repaint + nextTail).utf8)
            tail = nextTail
        }
        // Only a real reset clears the viewer's mouse modes. An identical
        // replay still carries fresh metadata and a sequence to acknowledge.
        let reset = frame.base_seq == nil && !replay
        if replay { result = Data() }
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

    private func position(_ row: Int) -> String { "\u{1b}[\(row + 1);1H" }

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
