import Foundation
import SessionKit
import Testing
@testable import TerminalKit

@MainActor @Test func fractionalTravelSurvivesRepaintsAndReversal() async {
    await TerminalCore.warmUp()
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

@MainActor @Test func lateAndUnrelatedRepaintsCannotMoveAnIdlePane() async {
    await TerminalCore.warmUp()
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

@MainActor @Test func flingStartsWithFingerRemainderAndEndsAtSameRowAcrossRefreshRates() async {
    await TerminalCore.warmUp()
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
