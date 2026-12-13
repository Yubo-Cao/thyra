import Foundation
import SessionKit
import Testing
@testable import TerminalKit

@Test func momentumIsBoundedAndRefreshIndependent() {
    func distance(_ velocity: Double, _ rate: Double) -> Double {
        var motion = ScrollMomentum(linesPerSecond: velocity)
        var total = 0.0
        while motion.moving { total += motion.advance(seconds: 1 / rate) }
        return total
    }
    #expect(distance(4, 60) == 0)
    #expect(abs(distance(100, 60) + distance(-100, 120)) < 1e-8)
    #expect(distance(10_000, 60) <= 30)
    var motion = ScrollMomentum(linesPerSecond: 100)
    #expect(motion.advance(seconds: 1) == 0)
    #expect(!motion.moving)
}

@Test func fractionalTravelSurvivesRepaintsAndReversal() {
    var scroll = PaneScroll()
    scroll.receive(.init(top: 50, maximum: 100))
    scroll.begin()
    #expect(scroll.travel(0.375, history: true, now: 1) == 0)
    #expect(scroll.offset == 0.375)
    #expect(scroll.travel(0.625, history: true, now: 1.01) == 1)
    let before = scroll.offset
    scroll.receive(.init(top: 49, maximum: 100))
    #expect(scroll.offset + 1 == before)
    #expect(scroll.travel(-0.75, history: true, now: 1.02) == 0)
    #expect(scroll.travel(-0.5, history: true, now: 1.03) == -1)
    scroll.receive(.init(top: 50, maximum: 100))
    scroll.end(velocity: 0)
    for i in 1...40 { scroll.settle(seconds: 1.0 / 120, now: 1.03 + Double(i) / 120) }
    #expect(!scroll.active)
    #expect(scroll.offset == 0)
}

@Test func lateAndUnrelatedRepaintsCannotMoveAnIdlePane() {
    var scroll = PaneScroll()
    scroll.receive(.init(top: 5, maximum: 5))
    scroll.begin()
    #expect(scroll.travel(-1.25, history: true, now: 0) == -1)
    #expect(scroll.offset == 0)
    scroll.receive(.init(top: 6, maximum: 6))
    #expect(scroll.offset == 0)
    #expect(scroll.travel(4.5, history: true, now: 0.1) == 4)
    #expect(scroll.offset == 1)
    scroll.end(velocity: 0)
    scroll.settle(seconds: 0.4, now: 0.5)
    #expect(!scroll.active)
    scroll.receive(.init(top: 2, maximum: 6))
    #expect(scroll.offset == 0)
    scroll.begin()
    #expect(scroll.travel(1.75, history: false, now: 1) == 1)
    scroll.settle(seconds: 0.1, now: 1.1)
    #expect(scroll.offset == 0)
    scroll.end(velocity: 90)
    #expect(scroll.moving)
    scroll.cancel()
    #expect(!scroll.active)
}

@Test func flingStartsWithFingerRemainderAndEndsAtSameRowAcrossRefreshRates() {
    func fling(_ rate: Double) -> Int {
        var scroll = PaneScroll()
        scroll.receive(.init(top: 100, maximum: 100))
        scroll.begin()
        var sent = scroll.travel(0.75, history: true, now: 0)
        scroll.end(velocity: 52)
        for i in 1...Int(2 * rate) {
            let lines = scroll.coast(seconds: 1 / rate)
            sent += scroll.travel(lines, history: true, now: Double(i) / rate)
            scroll.receive(.init(top: 100 - sent, maximum: 100))
            scroll.settle(seconds: 1 / rate, now: Double(i) / rate)
        }
        #expect(!scroll.active)
        return sent
    }
    #expect(fling(60) == 10)
    #expect(fling(120) == 10)
}
