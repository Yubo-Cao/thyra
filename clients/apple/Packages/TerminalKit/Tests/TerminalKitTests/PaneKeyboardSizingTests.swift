import CoreGraphics
import SessionKit
import Testing
@testable import TerminalKit

@Test func composerPansWithoutCommittingKeyboardSizedRows() {
    var sizing = PaneKeyboardSizing()
    let original = TerminalSize(columns: 48, rows: 45)
    let short = TerminalSize(columns: 48, rows: 21)
    let now = ContinuousClock.now
    #expect(sizing.grid(original, height: 765, hardware: false, now: now) == original)
    sizing.move(duration: .milliseconds(250), now: now)
    #expect(sizing.grid(short, height: 357, hardware: false, composer: true, now: now + .seconds(1)) == original)
    #expect(sizing.grid(original, height: 765, hardware: false, now: now + .seconds(2)) == original)
    let wide = TerminalSize(columns: 90, rows: 17)
    #expect(sizing.grid(wide, height: 289, hardware: false, composer: true, now: now + .seconds(3)) == wide)
    sizing.fontChanged()
    let different = TerminalSize(columns: 90, rows: 16)
    #expect(sizing.grid(different, height: 289, hardware: false, composer: true, now: now + .seconds(4)) == different)
    #expect(PaneKeyboardSizing.shift(promptBottom: 185, height: 700, inset: 320, scale: 3) == 0)
    #expect(PaneKeyboardSizing.shift(promptBottom: 650.4, height: 700, inset: 320, scale: 2) == 278.5)
    #expect(PaneKeyboardSizing.shift(promptBottom: 700, height: 700, inset: 320, scale: 3) == 320)
}

#if canImport(UIKit)
import UIKit
import SwiftTerm

@MainActor @Test func composerViewportKeepsCanvasAndChainsExcessTravel() {
    let grid = TerminalGridView(frame: .zero, font: UIFont.monospacedSystemFont(ofSize: 13, weight: .regular),
                                options: TerminalOptions(scrollback: 100))
    let viewport = PaneViewport(grid: grid)
    viewport.frame = CGRect(x: 0, y: 0, width: 390, height: 700)
    viewport.apply(TerminalAppearance(), following: false)
    let before = viewport.localSize
    let canvas = grid.frame
    viewport.composerKeyboard(inset: 320, promptBottom: 650)
    #expect(viewport.contentInset.bottom == 320)
    #expect(viewport.contentOffset.y == 278)
    #expect(viewport.panVertically(200) == 0)
    viewport.composerKeyboard(inset: 320, promptBottom: 572)
    #expect(viewport.contentOffset.y == 78)
    #expect(viewport.panVertically(100) == 22)
    #expect(viewport.panVertically(-300) == -22)
    #expect(viewport.localSize == before)
    #expect(grid.frame == canvas)
    viewport.composerKeyboard(inset: 0, promptBottom: nil)
    #expect(viewport.contentOffset.y == 0)
    #expect(viewport.localSize == before)
}
#endif

@Test func keyboardCommitsOnlySettledTransitions() {
    var sizing = PaneKeyboardSizing()
    let now = ContinuousClock.now
    var rows: [Int] = []
    func measure(_ count: Int, _ ms: Int, hardware: Bool = false) {
        if let size = sizing.grid(.init(columns: 82, rows: count), height: CGFloat(count) * 17, hardware: hardware, now: now + .milliseconds(ms)),
           size.rows != rows.last { rows.append(size.rows) }
    }
    measure(67, 0)
    sizing.move(duration: .milliseconds(300), now: now)
    measure(63, 40)
    measure(49, 220)
    sizing.move(duration: .zero, now: now + .milliseconds(240))
    measure(40, 350)
    #expect(rows == [67])
    measure(37, 405)
    sizing.move(duration: .milliseconds(50), now: now + .milliseconds(500))
    measure(34, 700)
    measure(37, 850)
    #expect(rows == [67, 37])
    sizing.move(duration: .milliseconds(250), now: now + .seconds(1))
    measure(56, 1190)
    measure(67, 1360)
    measure(65, 1500)
    #expect(rows == [67, 37, 67])
    sizing.move(duration: .zero, now: now + .seconds(2))
    measure(61, 2200, hardware: true)
    measure(67, 2300, hardware: true)
    #expect(rows == [67, 37, 67])
    let rotated = TerminalSize(columns: 120, rows: 30)
    #expect(sizing.grid(rotated, height: CGFloat(rotated.rows) * 17, hardware: true, now: now + .seconds(3)) == rotated)
}

@Test func cancelledKeyboardAndAccessoryFramesKeepTheOriginalGrid() {
    var sizing = PaneKeyboardSizing()
    let now = ContinuousClock.now
    let original = TerminalSize(columns: 82, rows: 67)
    let transient = TerminalSize(columns: 82, rows: 60)
    #expect(sizing.grid(original, height: CGFloat(original.rows) * 17, hardware: false, now: now) == original)
    sizing.move(duration: .milliseconds(300), now: now)
    sizing.move(duration: .milliseconds(200), now: now + .milliseconds(100))
    sizing.move(duration: .zero, now: now + .milliseconds(380))
    #expect(sizing.grid(transient, height: CGFloat(transient.rows) * 17, hardware: false, now: now + .milliseconds(420)) == nil)
    #expect(sizing.grid(transient, height: CGFloat(transient.rows) * 17, hardware: false, now: now + .milliseconds(500)) == original)
}

@Test func rotationAfterKeyboardDismissalDiscardsOldInsets() {
    var sizing = PaneKeyboardSizing()
    let now = ContinuousClock.now
    let portrait = TerminalSize(columns: 48, rows: 38)
    let transient = TerminalSize(columns: 90, rows: 2)
    let landscape = TerminalSize(columns: 90, rows: 17)
    sizing.move(duration: .zero, now: now)
    #expect(sizing.grid(portrait, height: CGFloat(portrait.rows) * 17, hardware: false, now: now + .milliseconds(200)) == portrait)
    sizing.rotate(duration: .milliseconds(300), now: now + .milliseconds(300))
    #expect(sizing.grid(transient, height: CGFloat(transient.rows) * 17, hardware: false, now: now + .milliseconds(450)) == nil)
    #expect(sizing.grid(landscape, height: CGFloat(landscape.rows) * 17, hardware: false, now: now + .milliseconds(710)) == landscape)
    sizing.move(duration: .zero, now: now + .seconds(1))
    // A new width can also arrive without a rotation callback.
    let narrow = TerminalSize(columns: 48, rows: 2)
    #expect(sizing.grid(narrow, height: CGFloat(narrow.rows) * 17, hardware: false, now: now + .seconds(2)) == narrow)
    #expect(sizing.grid(portrait, height: CGFloat(portrait.rows) * 17, hardware: false, now: now + .seconds(3)) == portrait)
}

/// Leaving a terminal hides its keyboard while another screen covers it, so
/// no notification arrives. The next pane must still open at full height.
@Test func missedKeyboardDismissalDoesNotKeepHalfHeight() {
    var sizing = PaneKeyboardSizing()
    let now = ContinuousClock.now
    let full = TerminalSize(columns: 66, rows: 53), half = TerminalSize(columns: 66, rows: 27)
    #expect(sizing.grid(full, height: 901, hardware: false, now: now) == full)
    sizing.move(duration: .milliseconds(250), now: now + .seconds(1))
    #expect(sizing.grid(half, height: 459, hardware: false, now: now + .seconds(2)) == half)
    #expect(sizing.grid(full, height: 901, hardware: false, now: now + .seconds(5)) == full)
    #expect(sizing.grid(half, height: 459, hardware: true, now: now + .seconds(6)) == half)
    #expect(sizing.grid(full, height: 901, hardware: true, now: now + .seconds(7)) == full)
}
