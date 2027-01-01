import Foundation
import SessionKit

@MainActor
struct PaneScroll {
    private var position: TerminalScrollPosition?
    private var remainder = 0.0
    private var pending = 0
    private var lastRequest = 0.0
    private var dragging = false
    private var predicting = false
    private var momentum: CoreMomentum?
    private var sample = 0.0
    private(set) var offset = 0.0
    /// Number of adjacent rows backed by actual materialized pixels on each side.
    /// Defaults to 0 so uncovered remote-history streams never speculatively
    /// translate into blank strips while waiting on the network.
    var coveredAbove = 0
    var coveredBelow = 0

    var moving: Bool { momentum != nil }
    func velocity(_ now: Double) -> Double { momentum?.frame(now)?.velocity ?? 0 }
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
        momentum = CoreMomentum(from: sample, velocity: velocity, now: now, rowHeight: rowHeight, scale: scale)
        if momentum?.frame(now)?.destination == sample { momentum = nil }
        if TerminalCore.bridge == nil { cancel() }
    }

    mutating func cancel() {
        let last = position
        let above = coveredAbove
        let below = coveredBelow
        self = PaneScroll()
        position = last
        coveredAbove = above
        coveredBelow = below
    }

    /// Drops outward fractional remainder and outward coast momentum once a
    /// local scrollback hits its top or bottom boundary so immediate inward
    /// reversal responds on the very first pixel.
    mutating func clampBoundary(top: Bool, bottom: Bool, now: Double) {
        if top && remainder > 0 { remainder = 0 }
        if bottom && remainder < 0 { remainder = 0 }
        if let momentum, let frame = momentum.frame(now) {
            if (top && frame.velocity > 0) || (bottom && frame.velocity < 0) {
                self.momentum = nil
            }
        }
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
        predicting = history && TerminalCore.bridge != nil
        guard predicting, let position else { pending = 0; offset = 0; return whole }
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
        guard let result = momentum?.frame(now) else { momentum = nil; return 0 }
        let next = result.position
        if next == result.destination { momentum = nil }
        defer { sample = next }
        return next - sample
    }

    static func replyWindow(rttMs: Int?) -> Double {
        max(0.3, min(5, Double(rttMs ?? 0) * 0.0025))
    }

    mutating func settle(now: Double, rttMs: Int? = nil) {
        if now - lastRequest >= Self.replyWindow(rttMs: rttMs) { pending = 0 }
        if !dragging && !moving { remainder = 0 }
        offset = target
    }

    // Strict zero-blank coverage: never translate past actually materialized
    // neighboring pixels (0 when uncovered on remote-only history streams).
    private func bounded(_ value: Double) -> Double {
        let upper = Double(min(1, max(0, coveredAbove)))
        let lower = -Double(min(1, max(0, coveredBelow)))
        return min(upper, max(lower, value))
    }

    private var target: Double {
        guard predicting, let position else { return 0 }
        return bounded(min(Double(position.top), max(Double(position.top - position.maximum), Double(pending) + remainder)))
    }
}
