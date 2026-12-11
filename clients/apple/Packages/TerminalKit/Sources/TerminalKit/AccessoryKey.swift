import Foundation
import SessionKit

public enum AccessoryKey: Equatable, Sendable {
    case key(label: String, key: TerminalKey)
    case control, alt, arrowPad

    public static let defaults: [Self] = [
        .key(label: "Esc", key: .init(key: "Escape", code: "Escape")), .control, .alt,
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
