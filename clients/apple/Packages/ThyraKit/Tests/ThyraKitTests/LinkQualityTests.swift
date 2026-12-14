import Foundation
import Testing
@testable import ThyraKit

struct LinkQualityTests {
    @Test func ewmaAndTierBoundaries() {
        for (ms, expected) in [(79, LinkQuality.Tier.excellent), (80, .good), (219, .good),
                               (220, .degraded), (649, .degraded), (650, .poor)] {
            var tracker = LinkQualityTracker()
            tracker.sample(.milliseconds(ms))
            #expect(tracker.snapshot().tier == .offline)
            tracker.connected = true
            #expect(tracker.snapshot().tier == expected)
        }
        var tracker = LinkQualityTracker()
        tracker.connected = true
        tracker.sample(.milliseconds(100))
        tracker.sample(.milliseconds(900))
        #expect(tracker.snapshot().rttMs == 300)
        for _ in 0..<40 { tracker.sample(.milliseconds(900)) }
        #expect(tracker.snapshot().rttMs == 900)
    }

    @Test func trafficRestoresHealthAndProgressIsPerTerminal() {
        var tracker = LinkQualityTracker()
        let now = ContinuousClock.now
        tracker.connected = true
        tracker.received(at: now)
        tracker.sample(.milliseconds(40))
        tracker.chunks["a"] = .init(received: 2, total: 5)
        let quality = tracker.snapshot(terminal: "a", at: now + .seconds(2))
        #expect(quality.chunkProgress == .init(received: 2, total: 5))
        #expect(quality.lastActivityAgeMs == 2000)
        #expect(tracker.snapshot(terminal: "b", at: now).chunkProgress == nil)
        #expect(tracker.snapshot(at: now + .seconds(46)).tier == .poor)
        tracker.missedPing()
        #expect(tracker.snapshot(at: now).tier == .poor)
        tracker.received(at: now)
        #expect(tracker.snapshot(at: now).tier == .excellent)
        #expect(tracker.missedPings == 0)
    }

    @Test func timeoutsRespectBoundsAndExplicitShortOverrides() {
        var tracker = LinkQualityTracker()
        #expect(tracker.adaptivePingTimeout == .seconds(10))
        #expect(tracker.adaptiveForegroundTimeout == .seconds(4))
        #expect(tracker.adaptiveRpcTimeout(.seconds(10)) == .seconds(10))
        tracker.sample(.seconds(2))
        #expect(tracker.adaptivePingTimeout == .seconds(12))
        #expect(tracker.adaptiveForegroundTimeout == .seconds(8))
        #expect(tracker.adaptiveRpcTimeout(.seconds(10)) == .seconds(20))
        tracker.sample(.seconds(90))
        #expect(tracker.adaptivePingTimeout == .seconds(30))
        #expect(tracker.adaptiveForegroundTimeout == .seconds(12))
        #expect(tracker.adaptiveRpcTimeout(.seconds(10)) == .seconds(60))
        #expect(tracker.adaptiveRpcTimeout(.milliseconds(60)) == .milliseconds(60))
    }
}
