import SessionKit

/// Keep local layout following UIKit, but commit just the settled software
/// keyboard transition to the remote PTY. A shortcut bar can move the guide
/// even when a hardware keyboard is the only input device.
struct PaneKeyboardSizing {
    private var visible = false
    private var committedVisible = false
    private var committed: TerminalSize?
    private var settlingUntil: ContinuousClock.Instant?
    private var freezeRows = false

    // A frame change alone only extends the layout deadline.
    mutating func move(softwareVisible: Bool?, hardware: Bool, duration: Duration,
                       now: ContinuousClock.Instant = .now) {
        if let softwareVisible, !hardware { visible = softwareVisible }
        freezeRows = true
        let deadline = now + duration + .milliseconds(100)
        settlingUntil = max(settlingUntil ?? deadline, deadline)
    }

    func deadline(at now: ContinuousClock.Instant = .now) -> ContinuousClock.Instant? {
        guard let settlingUntil, settlingUntil > now else { return nil }
        return settlingUntil
    }

    mutating func grid(_ measured: TerminalSize, hardware: Bool,
                       now: ContinuousClock.Instant = .now) -> TerminalSize? {
        guard deadline(at: now) == nil else { return nil }
        settlingUntil = nil
        if let committed, committed.columns == measured.columns,
           (hardware || (freezeRows && committedVisible == visible)) {
            return committed
        }
        // Rotation and font changes establish a new baseline as well.
        committedVisible = visible
        committed = measured
        return measured
    }
}
