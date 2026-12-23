import Foundation
import SessionKit

/// UIScrollView's normal deceleration, evaluated from the release sample.
struct ScrollMomentum {
    static let decay = -1000 * log(0.998)
    let destination: Double
    private let distance: Double
    private let start: Double
    private let rate: Double
    private let threshold: Double

    init(from origin: Double, velocity: Double, now: Double, rowHeight: Double,
         scale: Double, step: Int = 1, anchor: Int = 0, target: Double? = nil) {
        let limit = 8000 / max(1, rowHeight)
        let travel = velocity.isFinite ? min(limit, max(-limit, velocity)) / Self.decay : 0
        let slow = abs(travel) < 0.5
        let end = origin + (slow ? 0 : travel)
        let base = Double(anchor % step)
        destination = target ?? (base + ((end - base) / Double(step)).rounded() * Double(step))
        distance = destination - origin
        rate = slow ? 1 / 0.060 : Self.decay
        start = now
        threshold = 0.5 / max(1, rowHeight * scale)
    }

    private func remaining(_ now: Double) -> Double {
        distance * exp(-rate * max(0, now - start))
    }

    func position(_ now: Double) -> Double {
        let left = remaining(now)
        return abs(left) < threshold ? destination : destination - left
    }

    func velocity(_ now: Double) -> Double {
        remaining(now) * rate
    }
}

/// A quick second flick inherits part of the speed at touch down, in points/s.
struct FlickCarry {
    private var caught = 0.0
    private var touched = 0.0
    private var moved = false

    mutating func catchFlick(_ speed: Double, now: Double) {
        caught = speed
        touched = now
        moved = false
    }

    mutating func move(now: Double) {
        guard !moved else { return }
        moved = true
        if now - touched > 0.1 { caught = 0 }
    }

    mutating func release(_ speed: Double) -> Double {
        defer { caught = 0 }
        guard moved, speed * caught > 0, abs(speed) >= abs(caught) / 2 else { return speed }
        let extra = min(0.000816 * pow(abs(caught), 1.967), 40000)
        return speed + (speed < 0 ? -extra : extra)
    }
}

struct PaneScroll {
    private var position: TerminalScrollPosition?
    private var remainder = 0.0
    private var pending = 0
    private var lastRequest = 0.0
    private var dragging = false
    private var predicting = false
    private var momentum: ScrollMomentum?
    private var sample = 0.0
    private(set) var offset = 0.0

    var moving: Bool { momentum != nil }
    func velocity(_ now: Double) -> Double { momentum?.velocity(now) ?? 0 }
    /// Travel past the last whole row, in rows.
    var fraction: Double { remainder }
    var needsFrame: Bool { moving || pending != 0 || offset != target }
    var active: Bool { dragging || needsFrame || offset != 0 }

    mutating func begin() {
        dragging = true
        momentum = nil
    }

    mutating func end(velocity: Double, now: Double, rowHeight: Double, scale: Double) {
        dragging = false
        sample = remainder
        let curve = ScrollMomentum(from: sample, velocity: velocity, now: now, rowHeight: rowHeight, scale: scale)
        momentum = curve.destination == sample ? nil : curve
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
        // Avoid losing the last row to rounding when summing frame deltas.
        if abs(remainder - remainder.rounded()) < 1e-9 { remainder = remainder.rounded() }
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

    mutating func coast(now: Double) -> Double {
        guard let momentum else { return 0 }
        let next = momentum.position(now)
        if next == momentum.destination { self.momentum = nil }
        defer { sample = next }
        return next - sample
    }

    mutating func settle(now: Double) {
        if now - lastRequest >= 0.3 { pending = 0 }
        if !dragging && !moving { remainder = 0 }
        offset = target
    }

    // Never expose a large empty strip while the network catches up.
    private func bounded(_ value: Double) -> Double { min(1, max(-1, value)) }

    private var target: Double {
        guard predicting, let position else { return 0 }
        return bounded(min(Double(position.top), max(Double(position.top - position.maximum), Double(pending) + remainder)))
    }
}
