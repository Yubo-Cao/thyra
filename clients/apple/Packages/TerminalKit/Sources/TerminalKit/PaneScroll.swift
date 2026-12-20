import Foundation
import SessionKit

/// UIKit delivers points, the bridge accepts whole rows, and the renderer
/// presents device pixels. Keep the gesture in fractional rows all the way
/// through deceleration. Positive motion reveals older history.
struct ScrollMomentum {
    private var velocity: Double
    var moving: Bool { abs(velocity) >= 5 }

    init(linesPerSecond: Double = 0) {
        velocity = linesPerSecond.isFinite ? max(-150, min(150, linesPerSecond)) : 0
    }

    mutating func advance(seconds: Double) -> Double {
        guard moving, seconds > 0, seconds < 0.25 else { velocity = 0; return 0 }
        let next = velocity * exp(-5 * seconds)
        // Integrate only to the cutoff even when it falls between two ticks.
        let end = abs(next) < 5 ? (velocity < 0 ? -5.0 : 5.0) : next
        let distance = (velocity - end) / 5
        velocity = next
        return distance
    }
}

struct PaneScroll {
    private var position: TerminalScrollPosition?
    private var remainder = 0.0
    private var pending = 0
    private var lastRequest = 0.0
    private var dragging = false
    private var predicting = false
    private var momentum = ScrollMomentum()
    private(set) var offset = 0.0

    var moving: Bool { momentum.moving }
    /// Travel past the last whole row, in rows.
    var fraction: Double { remainder }
    var needsFrame: Bool { moving || pending != 0 || offset != target }
    var active: Bool { dragging || needsFrame || offset != 0 }

    mutating func begin() {
        dragging = true
        momentum = ScrollMomentum()
    }

    mutating func end(velocity: Double) {
        dragging = false
        momentum = ScrollMomentum(linesPerSecond: velocity)
        if !moving { remainder = 0 }
    }

    mutating func cancel() {
        let last = position
        self = PaneScroll()
        position = last
    }

    /// The viewport consumes local travel first, then sends any excess here.
    /// Mouse applications have their own fixed headers and footers. Only
    /// translate the whole canvas for history, never for an application wheel.
    mutating func travel(_ lines: Double, history: Bool, now: Double) -> Int {
        guard lines.isFinite, lines != 0 else { return 0 }
        remainder += max(-1000, min(1000, lines))
        let whole = Int(remainder)
        remainder -= Double(whole)
        predicting = history
        guard history, let position else { pending = 0; offset = 0; return whole }
        // At a boundary the bridge can still route the wheel to a full-screen
        // app (e.g. less). Limit prediction, not the actual wheel command.
        let available = (position.top - position.maximum)...position.top
        pending = min(available.upperBound, max(available.lowerBound, pending + whole))
        if whole != 0 { lastRequest = now }
        offset = target
        return whole
    }

    /// A repaint moves the text by whole rows. Subtract those same rows from
    /// its translation before the next display tick. Live output can also move
    /// the top row, so only consume motion we actually asked for.
    mutating func receive(_ next: TerminalScrollPosition?) {
        defer { position = next }
        guard let old = position, let next else { pending = 0; offset = 0; return }
        let shift = old.top - next.top
        guard pending != 0, shift != 0, shift.signum() == pending.signum(),
              old.top != old.maximum || next.top != next.maximum else { return }
        let accepted = pending > 0 ? min(pending, shift) : max(pending, shift)
        pending -= accepted
        offset = bounded(offset - Double(accepted))
    }

    mutating func coast(seconds: Double) -> Double {
        momentum.advance(seconds: seconds)
    }

    mutating func settle(seconds: Double, now: Double) {
        if now - lastRequest >= 0.3 { pending = 0 }
        if !dragging && !moving { remainder = 0 }
        let destination = target
        offset = destination + (offset - destination) * exp(-seconds / 0.036)
        if abs(destination - offset) < 0.003 { offset = destination }
    }

    // Never expose a large empty strip while the network catches up.
    private func bounded(_ value: Double) -> Double { min(1, max(-1, value)) }

    private var target: Double {
        guard predicting, let position else { return 0 }
        return bounded(min(Double(position.top), max(Double(position.top - position.maximum), Double(pending) + remainder)))
    }
}
