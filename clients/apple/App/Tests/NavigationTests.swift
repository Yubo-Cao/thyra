import Testing
@testable import Thyra

@Test func lockLeavesVerticalHistoryAndFontZoomAlone() {
    #expect(NavigationMotion.lock(fingers: 2, dx: 3, dy: 4, contraction: 0) == .pending)
    for count in [2, 3] {
        #expect(NavigationMotion.lock(fingers: count, dx: -10, dy: 6, contraction: 1) == .route(.sessions))
        #expect(NavigationMotion.lock(fingers: count, dx: -10, dy: 9, contraction: 0) == .yield)
    }
    #expect(NavigationMotion.lock(fingers: 2, dx: 0, dy: -9, contraction: 1) == .yield)
    #expect(NavigationMotion.lock(fingers: 2, dx: 10, dy: 1, contraction: 8) == .yield)
    #expect(NavigationMotion.lock(fingers: 1, dx: 30, dy: 0, contraction: 0) == .yield)
    #expect(NavigationMotion.lock(fingers: 4, dx: 4, dy: -17, contraction: 2) == .route(.overview))
    #expect(NavigationMotion.lock(fingers: 4, dx: 1, dy: -7, contraction: 10) == .route(.home))
}

@Test func springProjectionInterruptionAndCancellation() {
    var motion = NavigationMotion()
    #expect(motion.progress(-90, extent: 300) == -0.3)
    #expect(motion.destination(at: -0.35, velocity: 0, cancelled: false) == 0)
    #expect(motion.destination(at: -0.36, velocity: 0, cancelled: false) == -1)
    #expect(motion.destination(at: 0.1, velocity: 2, cancelled: false) == 1)
    #expect(motion.destination(at: 0.55, velocity: -2, cancelled: false) == 0)
    #expect(motion.destination(at: -0.9, velocity: -4, cancelled: true) == 0)
    motion.start = 0.75
    #expect(motion.progress(0, extent: 400) == 0.75)
    #expect(motion.progress(-200, extent: 400) == 0.25)
    motion.minimum = 0
    let edge = motion.progress(-900, extent: 400)
    #expect(edge < 0 && edge > -0.14)
    #expect(motion.destination(at: edge, velocity: -5, cancelled: false) == 0)
}

@Test func contactSettlingAndScrollOwnership() {
    var intent = NavigationMotion.Intent()
    intent.began(count: 2, at: 1)
    #expect(intent.move(count: 2, at: 1.02, dx: 0, dy: -10, contraction: 0) == .pending)
    intent.began(count: 3, at: 1.03)
    #expect(intent.move(count: 3, at: 1.04, dx: 0, dy: -2, contraction: 0) == .pending)
    #expect(intent.move(count: 3, at: 1.05, dx: 3, dy: -12, contraction: 1) == .route(.overview))
    #expect(intent.move(count: 3, at: 1.06, dx: 0, dy: 10, contraction: 30) == .route(.overview))

    intent = .init()
    intent.began(count: 2, at: 0)
    #expect(intent.move(count: 2, at: 0.05, dx: 0, dy: -11, contraction: 1) == .yield)
    intent.began(count: 3, at: 0.06)
    #expect(intent.move(count: 3, at: 0.07, dx: 0, dy: -40, contraction: 20) == .yield)
    #expect(NavigationMotion.lock(fingers: 3, dx: 1, dy: -6, contraction: 10) == .route(.home))
    #expect(NavigationMotion.lock(fingers: 3, dx: 1, dy: 16, contraction: 1, reversing: .overview) == .route(.overview))
    #expect(NavigationMotion.lock(fingers: 3, dx: 1, dy: 0, contraction: -11, reversing: .home) == .route(.home))
}

@Test func closingSpringReturnsToItsOwnOriginOnCancel() {
    let motion = NavigationMotion(start: 1, origin: 1, minimum: 0)
    #expect(motion.destination(at: 0.1, velocity: -5, cancelled: true) == 1)
    #expect(motion.destination(at: 0.7, velocity: -2, cancelled: false) == 0)
    #expect(motion.destination(at: 0.7, velocity: 0, cancelled: false) == 1)
}
