import CoreGraphics
import SessionKit

/// Keep local layout following UIKit, but commit just the settled software
/// keyboard transition to the remote PTY. A shortcut bar can move the guide
/// even when a hardware keyboard is the only input device.
///
/// The measured height alone says whether a software keyboard came or went.
/// Its notifications are no evidence: they are missed while another screen
/// covers the terminal, and a stale one kept the next pane at half height.
struct PaneKeyboardSizing {
    /// Shortcut and suggestion bars move the guide by less than any software keyboard.
    static let keyboardHeight: CGFloat = 120
    private var committed: (size: TerminalSize, height: CGFloat)?
    private var settlingUntil: ContinuousClock.Instant?
    private var freezeRows = false

    mutating func move(duration: Duration, now: ContinuousClock.Instant = .now) {
        freezeRows = true
        let deadline = now + duration + .milliseconds(100)
        settlingUntil = max(settlingUntil ?? deadline, deadline)
    }

    // The keyboard guide can briefly report its old portrait inset on the
    // new landscape bounds. Never make those few rows the next baseline.
    mutating func rotate(duration: Duration, now: ContinuousClock.Instant = .now) {
        committed = nil
        move(duration: duration, now: now)
    }

    func deadline(at now: ContinuousClock.Instant = .now) -> ContinuousClock.Instant? {
        guard let settlingUntil, settlingUntil > now else { return nil }
        return settlingUntil
    }

    mutating func grid(_ measured: TerminalSize, height: CGFloat, hardware: Bool,
                       composer: Bool = false,
                       now: ContinuousClock.Instant = .now) -> TerminalSize? {
        guard deadline(at: now) == nil else { return nil }
        settlingUntil = nil
        if committed?.size.columns != measured.columns { freezeRows = false }
        if let committed, committed.size.columns == measured.columns,
           composer || ((hardware || freezeRows) && abs(committed.height - height) < Self.keyboardHeight) {
            return committed.size
        }
        // Rotation and font changes establish a new baseline as well.
        committed = (measured, height)
        return measured
    }

    mutating func fontChanged() {
        committed = nil
        freezeRows = false
    }

    /// In viewport points, independent of the canvas's scale and draft height.
    static func shift(promptBottom: CGFloat, height: CGFloat, inset: CGFloat, scale: CGFloat) -> CGFloat {
        let travel = min(inset, max(0, promptBottom - (height - inset) + 8))
        return (travel * max(1, scale)).rounded() / max(1, scale)
    }
}
