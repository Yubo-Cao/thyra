import Foundation
import SessionKit
import Testing
@testable import TerminalKit

@MainActor @Test func slowLinkKeepsCoveredHistoryUntilItsReply() async {
    await TerminalCore.warmUp()
    for rtt in [500, 800, 1000, 1200, 1500] {
        var scroll = PaneScroll()
        scroll.coveredAbove = 1
        scroll.receive(.init(top: 40, maximum: 80))
        scroll.begin()
        #expect(scroll.travel(1, history: true, now: 0) == 1)
        scroll.settle(now: Double(rtt) * 0.0014, rttMs: rtt)
        #expect(scroll.offset == 1)
        scroll.receive(.init(top: 39, maximum: 80))
        #expect(scroll.offset == 0)
        _ = scroll.travel(1, history: true, now: 3)
        scroll.settle(now: 9, rttMs: rtt)
        #expect(scroll.offset == 0)
    }
    #expect(PaneScroll.replyWindow(rttMs: nil) == 0.3)
    #expect(PaneScroll.replyWindow(rttMs: 10_000) == 5)
}

@MainActor @Test func fractionalTravelSurvivesRepaintsAndReversal() async {
    await TerminalCore.warmUp()
    // Uncovered remote-history streams strictly clamp visual translation to 0
    // so they never expose blank strips while awaiting the network.
    var uncovered = PaneScroll()
    uncovered.receive(.init(top: 50, maximum: 100))
    uncovered.begin()
    #expect(uncovered.travel(0.375, history: true, now: 1) == 0)
    #expect(uncovered.offset == 0)

    // When adjacent rows are backed by materialized pixels, fractional travel
    // survives repaints and reversal within covered bounds.
    var scroll = PaneScroll()
    scroll.coveredAbove = 1
    scroll.coveredBelow = 1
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
    scroll.coveredAbove = 1
    scroll.coveredBelow = 1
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

@MainActor @Test func clampBoundaryDropsOutwardRemainderAndCoastingForImmediateReversal() async {
    await TerminalCore.warmUp()
    var scroll = PaneScroll()
    scroll.begin()
    // Push upward into top boundary: fractional remainder is cleared immediately.
    #expect(scroll.travel(0.75, history: false, now: 1.0) == 0)
    #expect(scroll.fraction == 0.75)
    scroll.clampBoundary(top: true, bottom: false, now: 1.0)
    #expect(scroll.fraction == 0)
    // Immediate inward reversal moves cleanly without burning stale upward remainder.
    #expect(scroll.travel(-1.0, history: false, now: 1.01) == -1)
    #expect(scroll.fraction == 0)
    // Outward fling at the top boundary is cancelled on clamp.
    scroll.end(velocity: 40, now: 1.02, rowHeight: 20, scale: 2)
    #expect(scroll.moving)
    scroll.clampBoundary(top: true, bottom: false, now: 1.03)
    #expect(!scroll.moving)
}

@MainActor @Test func sharedCoreLocalScrollEnforcesCoverageBoundaryAndPrefetch() async throws {
    await TerminalCore.warmUp()
    // P1 #10 & P2 #13: Fresh dragging model stays active on whole-row travel
    // and enforces strict coverage within [availableStart, availableEnd).
    let model = try #require(CoreLocalScroll(
        rows: 24, total: 200, top: 176, rowHeight: 20, scale: 3, now: 0,
        availableStart: 150, availableEnd: 200, dragging: true
    ))
    model.drag(2, now: 0.016)
    let afterWholeDrag = try #require(model.frame(now: 0.016))
    #expect(afterWholeDrag.active)
    #expect(afterWholeDrag.commitTop == 174)

    // Trying to drag above availableStart=150 clamps shownTop strictly to 150.
    model.drag(40, now: 0.032)
    let clamped = try #require(model.frame(now: 0.032))
    #expect(clamped.shownTop >= 150)

    // Prefetch watermark requests >= 2x screen height when coverage drops below low watermark.
    let window = try #require(model.prefetch(latencyMs: 80, minScreens: 2))
    #expect(window.needed)
    #expect(window.lowWatermark >= 48)
    #expect(window.start < 150)

    // Shared budget and refresh concurrency helpers match termglide policies.
    #expect(TerminalCore.historyBudget(viewportRows: 24, lowBandwidth: false, rttMs: 60) >= 72)
    #expect(TerminalCore.maxRefreshConcurrency(lowBandwidth: false, rttMs: 50) == 2)
    #expect(TerminalCore.maxRefreshConcurrency(lowBandwidth: true, rttMs: 50) == 1)
    #expect(TerminalCore.maxRefreshConcurrency(lowBandwidth: false, rttMs: 250) == 1)
}

@MainActor @Test func localScrollReleaseAndSyncWithNilAnchorPreservesRow() async throws {
    await TerminalCore.warmUp()
    // Finding #5: Swift passes NSNull() for omitted optional anchorTop; JS must
    // treat null as undefined rather than coercing it to 0 and jumping to top.
    let model = try #require(CoreLocalScroll(
        rows: 24, total: 200, top: 176, rowHeight: 20, scale: 3, now: 0,
        availableStart: 0, availableEnd: 200, dragging: true
    ))
    model.drag(2, now: 0.016)
    let dragged = try #require(model.frame(now: 0.016))
    #expect(dragged.commitTop == 174)
    model.release(velocity: 0, now: 0.032)
    model.sync(rows: 24, total: 200, availableStart: 0, availableEnd: 200, anchorTop: nil)
    let settled = try #require(model.frame(now: 0.032))
    #expect(settled.commitTop == 174)
}
