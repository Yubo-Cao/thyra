import SwiftUI

struct SpringParameters {
    let response: CGFloat
    let dampingRatio: CGFloat
    var omega: CGFloat { 2 * .pi / response }

    static let nav = Self(response: 2 * .pi / sqrt(320), dampingRatio: 16 / sqrt(320))
    static let critical = Self(response: 0.26, dampingRatio: 1)
    static let fade = Self(response: 0.18, dampingRatio: 1)
    static let chrome = Animation.snappy(duration: 0.25)
}

struct MotionSpring {
    let start: CGFloat
    let target: CGFloat
    let velocity: CGFloat
    var params: SpringParameters = .nav

    func sample(after t: CGFloat) -> (value: CGFloat, velocity: CGFloat) {
        let d = start - target
        let w = params.omega
        let a = w * params.dampingRatio
        let b = velocity + a * d
        let envelope = exp(-a * t)
        if params.dampingRatio == 1 {
            return (target + (d + b * t) * envelope, (velocity - w * b * t) * envelope)
        }
        let wd = sqrt(w * w - a * a)
        let c = cos(wd * t), s = sin(wd * t)
        return (target + envelope * (d * c + b / wd * s),
                envelope * (velocity * c - (a * b / wd + wd * d) * s))
    }

    func value(after t: CGFloat) -> CGFloat { sample(after: t).value }
}

struct MotionValue {
    var value: CGFloat
    var velocity: CGFloat = 0
    private(set) var spring: MotionSpring?
    private(set) var startedAt: TimeInterval = 0

    init(_ value: CGFloat = 0) { self.value = value }

    mutating func sample(at now: TimeInterval) {
        guard let spring else { return }
        (value, velocity) = spring.sample(after: max(0, now - startedAt))
    }

    mutating func hold() { spring = nil }

    mutating func retarget(to target: CGFloat, at now: TimeInterval, params: SpringParameters = .nav) {
        // Start from the last *presented* sample, including its derivative.
        // Critical damping alone does not prevent a fast flick crossing its target.
        let distance = target - value
        if params.dampingRatio == 1, velocity * distance >= 0, abs(velocity) > abs(distance) * params.omega {
            velocity = distance * params.omega
        }
        spring = MotionSpring(start: value, target: target, velocity: velocity, params: params)
        startedAt = now
    }

    func isResting(extent: CGFloat, at now: TimeInterval) -> Bool {
        guard let spring else { return false }
        return now - startedAt >= 1 ||
            (abs(value - spring.target) * extent < 0.5 && abs(velocity) * extent < 10)
    }
}

/// Pure navigation state. Only the driver can mount a renderer, after completion.
struct TransitionMachine<Command> {
    typealias Route = NavigationMotion.Route
    enum Phase: Equatable { case idle, tracking, settling, held, handoff }
    private(set) var phase = Phase.idle
    private(set) var route = Route.sessions
    private(set) var position = MotionValue()
    private(set) var target: CGFloat = 0
    private var caughtAt: TimeInterval = 0
    private var pending: Command?

    mutating func track(_ route: Route, from value: CGFloat, velocity: CGFloat = 0) {
        self.route = route
        phase = .tracking
        target = value
        position = MotionValue(value)
        position.velocity = velocity
    }

    mutating func drag(to value: CGFloat) { position.value = value }

    mutating func settle(_ target: CGFloat, at now: TimeInterval, velocity: CGFloat? = nil,
                         reduced: Bool = false) {
        if phase == .settling && self.target == target { return }
        self.target = target
        if let velocity { position.velocity = velocity }
        position.retarget(to: target, at: now, params: reduced ? .fade : route == .sessions ? .critical : .nav)
        phase = .settling
    }

    mutating func sample(at now: TimeInterval, extent: CGFloat) -> Bool {
        guard phase == .settling else { return false }
        position.sample(at: now)
        guard position.isResting(extent: extent, at: now) else { return false }
        position = MotionValue(target)
        return true
    }

    mutating func catchPage(at now: TimeInterval) {
        guard phase == .settling else { return }
        phase = .held
        caughtAt = now
        position.hold()
    }

    mutating func resume(at now: TimeInterval, reduced: Bool = false) {
        guard phase == .held else { return }
        settle(target, at: now, velocity: now - caughtAt < 0.1 ? position.velocity : 0, reduced: reduced)
    }

    mutating func enqueue(_ command: Command) { pending = command }
    mutating func handoff() { phase = .handoff }
    mutating func finish() -> Command? {
        defer { self = Self() }
        return pending
    }
}

/// One display link per window, with no retain cycle through the run loop.
@MainActor
final class MotionClock {
    @MainActor private final class Target: NSObject {
        weak var clock: MotionClock?
        @objc func tick(_ link: CADisplayLink) { clock?.frame?(link.targetTimestamp) }
    }
    private var link: CADisplayLink?
    private var frame: ((TimeInterval) -> Void)?
    private var time: TimeInterval = 0
    #if DEBUG
    let manual = ProcessInfo.processInfo.arguments.contains("--navigation-clock=manual")
    func advance(_ frames: Int) {
        time += Double(frames) / 120
        frame?(time)
    }
    #else
    let manual = false
    #endif
    var now: TimeInterval { manual ? time : CACurrentMediaTime() }

    func run(in window: UIWindow?, _ frame: @escaping (TimeInterval) -> Void) {
        self.frame = frame
        guard !manual, link == nil else { return }
        let target = Target()
        target.clock = self
        let selector = #selector(Target.tick(_:))
        let link = window?.windowScene?.screen.displayLink(withTarget: target, selector: selector)
            ?? CADisplayLink(target: target, selector: selector)
        link.preferredFrameRateRange = .init(minimum: 80, maximum: 120, preferred: 120)
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    func stop() {
        link?.invalidate()
        link = nil
        frame = nil
    }

    isolated deinit { stop() }
}
