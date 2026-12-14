import UIKit

/// Distances and velocities are in points, including pinch (change in mean radius).
struct NavigationMotion {
    enum Route: String, CaseIterable { case sessions, overview, home }
    enum Lock: Equatable { case pending, yield, route(Route) }

    static func lock(fingers: Int, dx: CGFloat, dy: CGFloat, contraction: CGFloat,
                     reversing: Route? = nil) -> Lock {
        guard max(hypot(dx, dy), abs(contraction)) >= 8 else { return .pending }
        if reversing == .overview, dy > abs(dx), dy > abs(contraction) { return .route(.overview) }
        if fingers == 3 || fingers == 4 {
            if reversing == .home && -contraction > abs(dy) * 0.55 { return .route(.home) }
            if contraction > 5 && contraction > abs(dy) * 0.55 { return .route(.home) }
            if -dy > abs(dx), -dy > abs(contraction) { return .route(.overview) }
        }
        if (2...3).contains(fingers), abs(dx) > 1.45 * abs(dy), abs(dx) > abs(contraction) * 2 {
            return .route(.sessions)
        }
        return .yield
    }

    // Only defer a potential two-contact decision. Reset the baseline on
    // contact changes before lock, never reinterpret a yielded scroll.
    struct Intent {
        private(set) var decision = Lock.pending
        private var settledAt: TimeInterval = 0

        mutating func began(count: Int, at time: TimeInterval) {
            settledAt = time + (count == 2 ? 0.045 : 0)
        }

        mutating func move(count: Int, at time: TimeInterval, dx: CGFloat, dy: CGFloat,
                           contraction: CGFloat, reversing: Route? = nil) -> Lock {
            guard decision == .pending, time >= settledAt else { return decision }
            decision = NavigationMotion.lock(fingers: count, dx: dx, dy: dy,
                                             contraction: contraction, reversing: reversing)
            return decision
        }
    }

    var start: CGFloat = 0
    var origin: CGFloat = 0
    var minimum: CGFloat = -1
    var maximum: CGFloat = 1

    func progress(_ distance: CGFloat, extent: CGFloat) -> CGFloat {
        // Invert the rubber band before adding a new drag to a caught
        // overshoot. A zero-distance catch must leave the page exactly still.
        let bound = min(maximum, max(minimum, start))
        let overshoot = start - bound
        let value = bound + overshoot / max(0.01, 0.4 - 3 * abs(overshoot)) + distance / max(1, extent)
        let edge = min(maximum, max(minimum, value))
        let extra = value - edge
        return edge + extra * 0.4 / (1 + 3 * abs(extra))
    }

    func releaseVelocity(points: CGFloat, at progress: CGFloat, extent: CGFloat) -> CGFloat {
        let overshoot = abs(progress - min(maximum, max(minimum, progress)))
        // f(e) = 0.4 e / (1 + 3 e). Express its slope in displayed units.
        let slope = overshoot == 0 ? 1 : pow(max(0, 0.4 - 3 * overshoot), 2) / 0.4
        return min(8, max(-8, min(8000, max(-8000, points)) * slope / max(1, extent)))
    }

    func destination(at value: CGFloat, velocity: CGFloat, cancelled: Bool) -> CGFloat {
        guard !cancelled else { return origin }
        let projected = value + max(-0.55, min(0.55, velocity * 0.18))
        if origin == 1 { return projected <= 0.64 ? 0 : 1 }
        if value > 0 && projected >= 0.36 { return maximum }
        if value < 0 && projected <= -0.36 { return minimum }
        return 0
    }
}

/// One recognizer arbitrates translation and convergence. UIKit's pinch recognizer
/// measures only two contacts, so it cannot distinguish an app pinch from font zoom.
@MainActor
final class NavigationGesture: UIGestureRecognizer, UIGestureRecognizerDelegate {
    private var intent = NavigationMotion.Intent()
    var reversing: NavigationMotion.Route?
    private var contacts = Set<UITouch>()
    private var scrollingGrid = false
    private var origin = CGPoint.zero
    private var radius: CGFloat = 0
    private var timestamp: TimeInterval = 0
    private(set) var distance: CGFloat = 0
    private var previous = CGPoint.zero
    private(set) var velocity = CGVector.zero
    private(set) var speed: CGFloat = 0
    private(set) var route: NavigationMotion.Route?
    weak var driver: NavigationDriver?

    #if DEBUG
    // XCTest has no arbitrary multi-contact drag. Feed its real drag samples
    // through the same lock, projection, interruption and presentation code.
    private let testing = ProcessInfo.processInfo.arguments.contains("--navigation-test")
    #endif

    private var sample: (CGPoint, CGFloat) {
        let points = contacts.map { $0.location(in: view) }
        let count = CGFloat(max(1, points.count))
        let center = CGPoint(x: points.reduce(0) { $0 + $1.x } / count, y: points.reduce(0) { $0 + $1.y } / count)
        return (center, points.reduce(0) { $0 + hypot($1.x - center.x, $1.y - center.y) } / count)
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        guard state == .possible else {
            for touch in touches { ignore(touch, for: event) }
            return
        }
        if contacts.isEmpty && reversing == .overview {
            var ancestor = touches.first?.view
            while let current = ancestor, current !== view {
                if let scroll = current as? UIScrollView {
                    scrollingGrid = scroll.contentOffset.y > -scroll.adjustedContentInset.top + 1
                    break
                }
                ancestor = current.superview
            }
        }
        contacts.formUnion(touches)
        guard contacts.count <= 4 else { state = .failed; return }
        (origin, radius) = sample
        previous = origin
        timestamp = event.timestamp
        intent.began(count: contacts.count, at: timestamp)
        driver?.catchAnimation()
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        let (center, spread) = sample
        let dx = center.x - origin.x
        let dy = center.y - origin.y
        var contraction = radius - spread
        var count = contacts.count
        #if DEBUG
        if testing && (reversing == nil || driver?.onStage(view) == true) && count == 1, let view {
            count = origin.y < view.bounds.height * 0.4 ? 3 : 2
            if count == 3 && origin.x < view.bounds.midX { contraction = -dy }
        }
        #endif
        if route == nil {
            switch intent.move(count: count, at: event.timestamp, dx: dx, dy: dy,
                               contraction: contraction, reversing: reversing) {
            case .pending: return
            case .yield: state = .failed; return
            case .route(let value):
                if reversing == .overview && driver?.onStage(view) != true && (value != .overview || (scrollingGrid && count == 1)) {
                    state = .failed
                    return
                }
                route = value
            }
        }
        let next: CGFloat = switch route {
        case .home: contraction
        case .overview: -dy
        default: dx
        }
        let elapsed = event.timestamp - timestamp
        if elapsed > 0 {
            let weight = min(1, elapsed * 42)
            velocity.dx += ((center.x - previous.x) / elapsed - velocity.dx) * weight
            velocity.dy += ((center.y - previous.y) / elapsed - velocity.dy) * weight
            speed += ((next - distance) / elapsed - speed) * weight
            previous = center
        }
        distance = next
        timestamp = event.timestamp
        state = state == .possible ? .began : .changed
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        if event.timestamp - timestamp > 0.07 { speed = 0; velocity = .zero }
        if state == .possible, contacts.count == 1, let touch = touches.first,
           driver?.onStage(view) == true {
            driver?.tap(at: touch.location(in: view?.window))
        }
        state = state == .possible ? .failed : .ended
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { state = .cancelled }

    override func reset() {
        driver?.resumeIfUnclaimed()
        intent = .init()
        contacts.removeAll()
        scrollingGrid = false
        route = nil
        distance = 0
        speed = 0
        velocity = .zero
        super.reset()
    }

    #if DEBUG
    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        !["navigation.advance", "navigation.finish"].contains(touch.view?.accessibilityIdentifier ?? "")
    }
    #endif

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
        guard let view, other.view?.isDescendant(of: view) == true else { return false }
        return other is UIPanGestureRecognizer || other is UIPinchGestureRecognizer || other is UISwipeGestureRecognizer
    }
}
