import SessionKit
import Testing
@testable import TerminalKit

@Test func keyboardCommitsOnlySettledTransitions() {
    var sizing = PaneKeyboardSizing()
    let now = ContinuousClock.now
    var rows: [Int] = []
    func measure(_ count: Int, _ ms: Int, hardware: Bool = false) {
        if let size = sizing.grid(.init(columns: 82, rows: count), hardware: hardware, now: now + .milliseconds(ms)),
           size.rows != rows.last { rows.append(size.rows) }
    }
    measure(67, 0)
    sizing.move(softwareVisible: true, hardware: false, duration: .milliseconds(300), now: now)
    measure(63, 40)
    measure(49, 220)
    sizing.move(softwareVisible: true, hardware: false, duration: .zero, now: now + .milliseconds(240))
    measure(40, 350)
    #expect(rows == [67])
    measure(37, 405)
    sizing.move(softwareVisible: nil, hardware: false, duration: .milliseconds(50), now: now + .milliseconds(500))
    measure(34, 700)
    measure(37, 850)
    #expect(rows == [67, 37])
    sizing.move(softwareVisible: false, hardware: false, duration: .milliseconds(250), now: now + .seconds(1))
    measure(56, 1190)
    measure(67, 1360)
    measure(65, 1500)
    #expect(rows == [67, 37, 67])
    sizing.move(softwareVisible: true, hardware: true, duration: .zero, now: now + .seconds(2))
    measure(61, 2200, hardware: true)
    measure(67, 2300, hardware: true)
    #expect(rows == [67, 37, 67])
    let rotated = TerminalSize(columns: 120, rows: 30)
    #expect(sizing.grid(rotated, hardware: true, now: now + .seconds(3)) == rotated)
}

@Test func cancelledKeyboardAndAccessoryFramesKeepTheOriginalGrid() {
    var sizing = PaneKeyboardSizing()
    let now = ContinuousClock.now
    let original = TerminalSize(columns: 82, rows: 67)
    let transient = TerminalSize(columns: 82, rows: 60)
    #expect(sizing.grid(original, hardware: false, now: now) == original)
    sizing.move(softwareVisible: true, hardware: false, duration: .milliseconds(300), now: now)
    sizing.move(softwareVisible: false, hardware: false, duration: .milliseconds(200), now: now + .milliseconds(100))
    sizing.move(softwareVisible: nil, hardware: false, duration: .zero, now: now + .milliseconds(380))
    #expect(sizing.grid(transient, hardware: false, now: now + .milliseconds(420)) == nil)
    #expect(sizing.grid(transient, hardware: false, now: now + .milliseconds(500)) == original)
}

@Test func rotationAfterKeyboardDismissalDiscardsOldInsets() {
    var sizing = PaneKeyboardSizing()
    let now = ContinuousClock.now
    let portrait = TerminalSize(columns: 48, rows: 38)
    let transient = TerminalSize(columns: 90, rows: 2)
    let landscape = TerminalSize(columns: 90, rows: 17)
    sizing.move(softwareVisible: false, hardware: false, duration: .zero, now: now)
    #expect(sizing.grid(portrait, hardware: false, now: now + .milliseconds(200)) == portrait)
    sizing.rotate(duration: .milliseconds(300), now: now + .milliseconds(300))
    #expect(sizing.grid(transient, hardware: false, now: now + .milliseconds(450)) == nil)
    #expect(sizing.grid(landscape, hardware: false, now: now + .milliseconds(710)) == landscape)
    sizing.move(softwareVisible: nil, hardware: false, duration: .zero, now: now + .seconds(1))
    // A new width can also arrive without a rotation callback.
    let narrow = TerminalSize(columns: 48, rows: 2)
    #expect(sizing.grid(narrow, hardware: false, now: now + .seconds(2)) == narrow)
    #expect(sizing.grid(portrait, hardware: false, now: now + .seconds(3)) == portrait)
}
