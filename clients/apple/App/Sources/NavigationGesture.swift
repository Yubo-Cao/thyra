import UIKit

/// Distances and velocities are in points, including pinch (change in mean radius).
struct NavigationMotion {
    enum Route { case sessions, overview, home }
    enum Lock: Equatable { case pending, yield, route(Route) }

    static func lock(fingers: Int, dx: CGFloat, dy: CGFloat, contraction: CGFloat) -> Lock {
        guard max(hypot(dx, dy), abs(contraction)) >= 8 else { return .pending }
        if fingers == 4 {
            if contraction > 5 && contraction > abs(dy) * 0.55 { return .route(.home) }
            if -dy > abs(dx), -dy > abs(contraction) { return .route(.overview) }
        }
        if (2...3).contains(fingers), abs(dx) > 1.45 * abs(dy), abs(dx) > abs(contraction) * 2 {
            return .route(.sessions)
        }
        return .yield
    }

    var start: CGFloat = 0
    var minimum: CGFloat = -1
    var maximum: CGFloat = 1

    func progress(_ distance: CGFloat, extent: CGFloat) -> CGFloat {
        let value = start + distance / max(1, extent)
        let edge = min(maximum, max(minimum, value))
        let extra = value - edge
        return edge + extra * 0.4 / (1 + 3 * abs(extra))
    }

    func destination(at value: CGFloat, velocity: CGFloat, cancelled: Bool) -> CGFloat {
        guard !cancelled else { return 0 }
        let projected = value + max(-0.55, min(0.55, velocity * 0.18))
        if value > 0 && projected >= 0.36 { return maximum }
        if value < 0 && projected <= -0.36 { return minimum }
        return 0
    }
}

/// One recognizer arbitrates translation and convergence. UIKit's pinch recognizer
/// measures only two contacts, so it cannot distinguish an app pinch from font zoom.
@MainActor
final class NavigationGesture: UIGestureRecognizer, UIGestureRecognizerDelegate {
    private var contacts = Set<UITouch>()
    private var origin = CGPoint.zero
    private var radius: CGFloat = 0
    private var timestamp: TimeInterval = 0
    private(set) var distance: CGFloat = 0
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
        guard state == .possible else { state = .cancelled; return }
        contacts.formUnion(touches)
        guard contacts.count <= 4 else { state = .failed; return }
        (origin, radius) = sample
        timestamp = event.timestamp
        if contacts.count == 2 { driver?.catchAnimation() }
        #if DEBUG
        if testing { driver?.catchAnimation() }
        #endif
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        let (center, spread) = sample
        let dx = center.x - origin.x
        let dy = center.y - origin.y
        var contraction = radius - spread
        var count = contacts.count
        #if DEBUG
        if testing && count == 1, let view {
            count = origin.y < view.bounds.height * 0.4 ? 4 : 2
            if count == 4 && origin.x < view.bounds.midX { contraction = -dy }
        }
        #endif
        if route == nil {
            switch NavigationMotion.lock(fingers: count, dx: dx, dy: dy, contraction: contraction) {
            case .pending: return
            case .yield: state = .failed; return
            case .route(let value): route = value
            }
        }
        let next: CGFloat = switch route {
        case .home: contraction
        case .overview: -dy
        default: dx
        }
        let elapsed = event.timestamp - timestamp
        if elapsed > 0 {
            let instant = (next - distance) / elapsed
            speed = elapsed > 0.1 ? instant : speed + (instant - speed) * min(1, elapsed * 42)
        }
        distance = next
        timestamp = event.timestamp
        state = state == .possible ? .began : .changed
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        if event.timestamp - timestamp > 0.07 { speed = 0 }
        state = state == .possible ? .failed : .ended
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { state = .cancelled }

    override func reset() {
        driver?.resumeIfUnclaimed()
        contacts.removeAll()
        route = nil
        distance = 0
        speed = 0
        super.reset()
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
        guard let view, other.view?.isDescendant(of: view) == true else { return false }
        return other is UIPanGestureRecognizer || other is UIPinchGestureRecognizer || other is UISwipeGestureRecognizer
    }
}
