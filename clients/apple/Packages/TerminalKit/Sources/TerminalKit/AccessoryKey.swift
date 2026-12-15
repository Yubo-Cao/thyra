import Foundation
import SessionKit

public enum AccessoryKey: Equatable, Sendable {
    case key(label: String, key: TerminalKey)
    case control, alt, shift, arrowPad

    // Classify by stroke because an arrow or Return can have a single-glyph label.
    var phoneMenuItem: (label: String, key: TerminalKey)? {
        guard case let .key(label, key) = self, key.key.count == 1 else { return nil }
        return (label, key)
    }

    public static let defaults: [Self] = [
        .key(label: "Esc", key: .init(key: "Escape", code: "Escape")), .control, .alt, .shift,
        .key(label: "Tab", key: .init(key: "Tab", code: "Tab")), .arrowPad,
    ] + ["|", "~", "/", "-"].map { .key(label: $0, key: .init(key: $0)) }
}

/// A second tap within the double-tap interval locks a modifier. A third tap releases it.
struct ModifierLatch: Equatable {
    enum State { case off, once, locked }
    private(set) var state: State = .off
    private var lastTap: TimeInterval?
    mutating func tap(at time: TimeInterval) {
        switch state {
        case .off: state = .once
        case .once: state = lastTap.map { time - $0 <= 0.35 } == true ? .locked : .off
        case .locked: state = .off
        }
        lastTap = time
    }
    mutating func consume() {
        if state == .once { state = .off }
        lastTap = nil
    }
}

/// All accessory keys, including menu items and typed text, share these latches.
struct AccessoryModifiers {
    private var latches: [TerminalKey.Modifiers: ModifierLatch] = [:]

    var hasModifiers: Bool { latches.values.contains { $0.state != .off } }

    func state(of modifier: TerminalKey.Modifiers) -> ModifierLatch.State {
        latches[modifier]?.state ?? .off
    }

    mutating func tap(_ modifier: TerminalKey.Modifiers, at time: TimeInterval) {
        latches[modifier, default: ModifierLatch()].tap(at: time)
    }

    mutating func apply(to key: TerminalKey) -> TerminalKey {
        var stroke = key
        for (modifier, latch) in latches where latch.state != .off {
            stroke.modifiers.insert(modifier)
            latches[modifier]?.consume()
        }
        // TerminalKey carries the resulting character for both semantic and
        // byte sessions. Preserve characters already shifted by the OS.
        if stroke.modifiers.contains(.shift), !key.modifiers.contains(.shift), key.key.count == 1 {
            let shifted = Self.symbols[key.key] ?? key.key.uppercased()
            if shifted.count == 1 { stroke.key = shifted }
        }
        return stroke
    }

    private static let symbols = [
        "1": "!", "2": "@", "3": "#", "4": "$", "5": "%", "6": "^", "7": "&", "8": "*", "9": "(", "0": ")",
        "`": "~", "-": "_", "=": "+", "[": "{", "]": "}", "\\": "|", ";": ":", "'": "\"", ",": "<", ".": ">", "/": "?",
    ]
}
