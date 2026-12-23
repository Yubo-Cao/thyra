import Foundation
import Testing
@testable import TerminalKit

private struct App {
    let hz: Int
    let rtt: Int
    var step: Int
    var follower: AppScrollFollower<Int>
    var oldest = 10000
    var drop = false
    var position = 0
    var tick = 0
    var now: Double { Double(tick) / Double(hz) }
    var replies: [(time: Double, rows: Int)] = []
    var seed: UInt64 = 143
    var sent = 0

    init(_ hz: Int, _ rtt: Int, _ step: Int) {
        self.hz = hz
        self.rtt = rtt
        self.step = step
        follower = .init(height: 28, rowHeight: 20, scale: 3, now: 0, roundTripMs: rtt)
    }

    mutating func frame(drag: Double = 0) {
        tick += 1
        if drag != 0 { follower.drag(drag, now: now) }
        let before = position
        while let reply = replies.first, reply.time <= now {
            position = min(oldest, position + replies.removeFirst().rows)
        }
        let shift = position - before
        if shift != 0 {
            let previous = (0..<28).map { $0 - before }
            let current = (0..<28).map { $0 - position }
            let ink = Array(repeating: true, count: 28)
            let detected = TuiBand.detect(prevHashes: previous, currHashes: current,
                prevNonBlank: ink, currNonBlank: ink, preferredSign: follower.preferredSign,
                expectedShift: follower.drawn - follower.requested)
            if let detected {
                let exited = shift > 0 ? previous.suffix(shift) : previous.prefix(-shift)
                let shown = follower.shown
                follower.redraw(-detected.shiftLines, exited: Array(exited), height: 28, now: now)
                #expect(follower.shown == shown)
                #expect(follower.above.count + follower.below.count <= 28)
            } else {
                #expect(abs(shift) > 22)
                follower.lostOverlap(now: now)
            }
        }
        var wheels = follower.frame(now: now)
        sent += abs(wheels)
        guard !drop else { return }
        while wheels != 0 {
            let count = min(8, abs(wheels))
            seed = seed &* 6364136223846793005 &+ 1
            let jitter = Double(seed >> 32) / Double(UInt32.max) * 0.8 - 0.4
            let due = max(replies.last?.time ?? now, now + Double(rtt) / 1000 * (1 + jitter))
            let unit = step * wheels.signum()
            replies.append((due, min(6, count) * unit))
            if count > 6 { replies.append((due + 0.002, (count - 6) * unit)) }
            wheels -= count * wheels.signum()
        }
    }

    mutating func finish() {
        for _ in 0..<(7 * hz) where follower.active || !replies.isEmpty { frame() }
        #expect(!follower.active)
        #expect(!follower.inFlight)
        #expect(follower.offset == 0)
        #expect(follower.shown == Double(position))
        #expect(follower.requested == position)
    }
}

@Test(arguments: [60, 120], [20, 80, 200])
func dragAndFlingFollowOneCurve(hz: Int, rtt: Int) {
    for step in [1, 3] {
        var app = App(hz, rtt, step)
        var maxError = 0.0
        for _ in 0..<(hz * 2) {
            app.frame(drag: 8 / Double(hz))
            if app.now > Double(rtt) / 1000 {
                maxError = max(maxError, abs(app.follower.shown - app.follower.wanted))
            }
            #expect(app.follower.offset <= 1)
        }
        if rtt <= 80 { #expect(maxError < 0.1) }
        #expect(app.follower.rowsPerWheel == step)
        #expect(abs(app.follower.wanted - 16) < 1e-8)
        app.follower.release(velocity: 100, now: app.now)
        let end = 66.0
        var previous = app.follower.shown
        var starved = false
        var worst = 0.0
        for _ in 0..<(hz * 6) {
            app.frame()
            let expected = end - 50 * pow(0.998, (app.now - 2) * 1000)
            #expect(app.follower.shown >= previous - 1e-9)
            #expect(app.follower.offset <= 1)
            if expected > Double(app.position + 1) { starved = true }
            if !starved { worst = max(worst, abs(expected - app.follower.shown)) }
            if abs(expected - app.follower.shown) < 0.01 { starved = false }
            previous = app.follower.shown
        }
        #expect(worst < 0.1)
        app.finish()
        #expect(app.follower.shown == end)
        #expect(app.follower.rowsPerWheel == step)
    }
}

@Test(arguments: [60, 120], [20, 80, 200])
func touchStopsThePictureWhileWheelsReturn(hz: Int, rtt: Int) {
    for step in [1, 3] {
        var app = App(hz, rtt, step)
        app.follower.release(velocity: 76, now: 0)
        for _ in 0..<(hz / 2) { app.frame() }
        let stopped = app.follower.shown
        app.follower.touch(now: app.now)
        for _ in 0..<hz {
            app.frame()
            #expect(abs(app.follower.shown - stopped) < 1e-8)
        }
        app.follower.release(velocity: 0, now: app.now)
        app.finish()
        #expect(app.follower.shown == (stopped / Double(step)).rounded() * Double(step))
    }
}

@Test(arguments: [60, 120], [20, 80, 200])
func reversalAndStillFingerReturnExcessRows(hz: Int, rtt: Int) {
    for step in [1, 3] {
        var app = App(hz, rtt, step)
        for _ in 0..<hz { app.frame(drag: 15 / Double(hz)) }
        let sent = app.sent
        for _ in 0..<4 { app.frame(drag: -0.02) }
        #expect(app.sent == sent)
        for _ in 0..<(2 * hz) { app.frame(drag: -12 / Double(hz)) }
        for _ in 0..<hz { app.frame() }
        #expect(app.position == -9)
        app.follower.release(velocity: 0, now: app.now)
        app.finish()
    }
}

@Test func boundaryAndLostRedrawStopSending() {
    for drop in [false, true] {
        var app = App(120, 80, 1)
        app.oldest = 7
        app.drop = drop
        app.follower.release(velocity: 180, now: 0)
        for _ in 0..<150 { app.frame() }
        let sent = app.sent
        app.finish()
        #expect(app.sent == sent)
        #expect(app.position == (drop ? 0 : 7))
    }
}

@Test func lostOverlapSnapsOnceAndKeepsMoving() {
    var model = AppScrollFollower<Int>(height: 28, rowHeight: 20, scale: 2, now: 0, roundTripMs: 100)
    model.release(velocity: 200, now: 0)
    #expect(model.frame(now: 0.02) > 0)
    model.lostOverlap(now: 0.03)
    #expect(model.shown == Double(model.requested))
    #expect(model.offset == 0)
    #expect(!model.inFlight)
    #expect(model.frame(now: 0.04) > 0)
    #expect(model.momentum != nil)
}

@Test(arguments: [60, 120], [20, 80, 200])
func coldFlingLearnsFromCompleteBursts(hz: Int, rtt: Int) {
    for step in [1, 3] {
        var app = App(hz, rtt, step)
        app.follower.release(velocity: 120, now: 0)
        app.finish()
        #expect(app.follower.rowsPerWheel == step)
        #expect(app.position == 60)
    }
}

@Test func splitRedrawDoesNotRecalibrateAWheel() {
    var model = AppScrollFollower<Int>(height: 36, rowHeight: 20, scale: 2, now: 0, roundTripMs: 80)
    model.drag(0.64, now: 0.01)
    #expect(model.frame(now: 0.02) == 8)
    model.redraw(6, exited: Array(0..<6), height: 36, now: 0.1)
    #expect(model.inFlight)
    #expect(model.rowsPerWheel == 1)
    model.redraw(2, exited: [6, 7], height: 36, now: 0.102)
    #expect(!model.inFlight)
    #expect(model.rowsPerWheel == 1)
    #expect(model.below == [6, 7, 0, 1, 2, 3, 4, 5])
    #expect(model.frame(now: 0.25) == -7)
    model.redraw(-7, exited: Array(10..<17), height: 36, now: 0.33)
    #expect(model.above == Array(10..<17))
    #expect(model.below == [5])
}

@Test func acceptsBothSignsOnlyWhileOppositeWheelsAreOutstanding() {
    var model = AppScrollFollower<Int>(height: 28, rowHeight: 20, scale: 2, now: 0, roundTripMs: 200)
    model.drag(1, now: 0.01)
    let forward = model.frame(now: 0.01)
    #expect(forward > 0)
    #expect(model.preferredSign == -1)
    model.drag(-1, now: 0.02)
    #expect(model.frame(now: 0.02) < 0)
    #expect(model.preferredSign == 0)
    model.redraw(forward, exited: Array(0..<forward), height: 28, now: 0.21)
    #expect(model.preferredSign == 1)
}

@Test(arguments: [60, 120])
func releaseBeforeFirstRedrawKeepsTheRestingRow(hz: Int) {
    for step in [1, 3] {
        var app = App(hz, 200, step)
        for _ in 0..<(hz / 10) { app.frame(drag: 30 / Double(hz)) }
        app.follower.release(velocity: 0, now: app.now)
        app.finish()
        #expect(app.position == 3)
        #expect(app.follower.rowsPerWheel == step)
    }
}

@Test func anAppWithSmallerWheelsIsMeasuredAgain() {
    var app = App(120, 80, 3)
    app.follower.release(velocity: 60, now: 0)
    app.finish()
    #expect(app.follower.rowsPerWheel == 3)
    app.step = 1
    app.follower.release(velocity: 60, now: app.now)
    app.finish()
    #expect(app.follower.rowsPerWheel == 1)
    let start = app.position
    app.follower.touch(now: app.now)
    app.follower.release(velocity: 60, now: app.now)
    app.finish()
    #expect(app.position == start + 30)
}
