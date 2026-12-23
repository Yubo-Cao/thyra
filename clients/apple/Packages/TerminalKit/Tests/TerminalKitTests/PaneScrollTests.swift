import Foundation
import SessionKit
import Testing
@testable import TerminalKit

@Test func momentumIsBoundedAndRefreshIndependent() {
    let curve = ScrollMomentum(from: 0, velocity: 100, now: 1, rowHeight: 20, scale: 2)
    #expect(curve.destination == 50)
    #expect(abs(curve.position(2) - 50 * (1 - pow(0.998, 1000))) < 1e-9)
    #expect(curve.position(5) < 50)
    #expect(curve.position(5.2) == 50)
    #expect(ScrollMomentum(from: 0, velocity: -10000, now: 0, rowHeight: 20, scale: 3).destination == -200)
    let slow = ScrollMomentum(from: 0.7, velocity: -0.9, now: 0, rowHeight: 20, scale: 3)
    #expect(slow.destination == 1)
    #expect(abs(slow.position(0.06) - (1 - 0.3 / exp(1.0))) < 1e-9)
}

@Test func doubleFlickCarriesOnlyQuickSameWayTravel() {
    let single = ScrollMomentum(from: 0, velocity: 90, now: 0, rowHeight: 20, scale: 3)
    let caught = single.velocity(0.1) * 20
    func release(_ speed: Double, delay: Double = 0.04) -> Double {
        var carry = FlickCarry()
        carry.catchFlick(caught, now: 0.1)
        carry.move(now: 0.1 + delay)
        return carry.release(speed)
    }
    let second = ScrollMomentum(from: 0, velocity: release(1800) / 20, now: 0, rowHeight: 20, scale: 3)
    #expect(second.destination > single.destination)
    #expect(release(1800) == 1800 + 0.000816 * pow(caught, 1.967))
    #expect(release(-1800) == -1800)
    #expect(release(1800, delay: 0.11) == 1800)
    #expect(release(500) == 500)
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
    scroll.end(velocity: 0, now: 1.03, rowHeight: 20, scale: 2)
    for i in 1...40 {
        let now = 1.03 + Double(i) / 120
        _ = scroll.travel(scroll.coast(now: now), history: true, now: now)
        scroll.settle(now: now)
    }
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
    scroll.end(velocity: 0, now: 0.1, rowHeight: 20, scale: 2)
    _ = scroll.travel(scroll.coast(now: 0.5), history: true, now: 0.5)
    _ = scroll.coast(now: 1)
    scroll.settle(now: 1)
    #expect(!scroll.active)
    scroll.receive(.init(top: 2, maximum: 6))
    #expect(scroll.offset == 0)
    scroll.begin()
    #expect(scroll.travel(1.75, history: false, now: 1) == 1)
    scroll.settle(now: 1.1)
    #expect(scroll.offset == 0)
    scroll.end(velocity: 90, now: 1.1, rowHeight: 20, scale: 2)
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
        scroll.end(velocity: 52, now: 0, rowHeight: 20, scale: 3)
        for i in 1...Int(5 * rate) {
            let lines = scroll.coast(now: Double(i) / rate)
            sent += scroll.travel(lines, history: true, now: Double(i) / rate)
            scroll.receive(.init(top: 100 - sent, maximum: 100))
            scroll.settle(now: Double(i) / rate)
        }
        #expect(!scroll.active)
        return sent
    }
    #expect(fling(60) == 27)
    #expect(fling(120) == 27)
}
