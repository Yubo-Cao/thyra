import Testing
import UIKit
@testable import Thyra

@Test func analyticSpringReproducesNavigationAndVelocity() {
    for d: CGFloat in [-1, 0.3, 1] {
        for v: CGFloat in [-25, 0, 25] {
            for parameters in [SpringParameters.nav, .critical, .fade, .init(response: 0.42, dampingRatio: 0.85)] {
                let spring = MotionSpring(start: d, target: 0, velocity: v, params: parameters)
                #expect(spring.value(after: 0) == d)
                #expect(spring.sample(after: 0).velocity == v)
                for t in stride(from: CGFloat(0), through: 0.45, by: 0.05) {
                    let h: CGFloat = 0.00001
                    let derivative = (spring.value(after: t + h) - spring.value(after: t - h)) / (2 * h)
                    #expect(abs(derivative - spring.sample(after: t).velocity) < 0.0001)
                    if parameters.response == SpringParameters.nav.response {
                        let legacy = exp(-16 * t) * (d * cos(8 * t) + (v + 16 * d) / 8 * sin(8 * t))
                        #expect(abs(spring.value(after: t) - legacy) < 1e-9)
                    }
                }
            }
        }
    }
}

@Test func criticalVelocityBoundAndRestInVisualPoints() {
    var value = MotionValue(0.98)
    value.velocity = 80
    value.retarget(to: 1, at: 0, params: .critical)
    for time in stride(from: 0.0, through: 1, by: 0.001) {
        value.sample(at: time)
        #expect(value.value <= 1)
    }
    #expect(value.isResting(extent: 1400, at: 1))
    value = MotionValue(0.999)
    value.retarget(to: 1, at: 0)
    #expect(!value.isResting(extent: 1400, at: 0))
    value.velocity = 2
    #expect(!value.isResting(extent: 100, at: 0))
    #expect(value.isResting(extent: 100, at: 1))
}

@Test func projectionUsesTheDisplayedRubberBandSlope() {
    let motion = NavigationMotion(minimum: 0)
    let edge = motion.progress(-50, extent: 200)
    let caught = NavigationMotion(start: edge, minimum: 0)
    #expect(abs(caught.progress(0, extent: 200) - edge) < 1e-9)
    let v = motion.releaseVelocity(points: 200, at: edge, extent: 200)
    #expect(abs(v - 0.4 / (1.75 * 1.75)) < 1e-9)
    #expect(motion.releaseVelocity(points: 10000, at: 0.5, extent: 1600) == 5)
    #expect(motion.releaseVelocity(points: -8000, at: 0.5, extent: 95) == -8)
    #expect(motion.destination(at: 0.01, velocity: 8, cancelled: false) == 1)
    #expect(motion.destination(at: 0.01, velocity: 8, cancelled: true) == 0)
}

@Test func commandsRetargetContinuouslyAndQueueOnlyLatest() {
    var machine = TransitionMachine<String>()
    machine.track(.overview, from: 0)
    machine.settle(1, at: 0)
    let done = machine.sample(at: 0.08, extent: 400)
    #expect(!done)
    let original = machine.position
    machine.settle(1, at: 0.08)
    #expect(machine.position.startedAt == 0)
    machine.settle(0, at: 0.08)
    #expect(machine.position.spring?.start == original.value)
    #expect(machine.position.spring?.velocity == original.velocity)
    machine.enqueue("home")
    machine.enqueue("close")
    machine.catchPage(at: 0.09)
    machine.resume(at: 0.12)
    #expect(machine.position.velocity == original.velocity)
    machine.catchPage(at: 0.13)
    machine.resume(at: 1)
    #expect(machine.position.velocity == 0)
    machine.track(.sessions, from: 0)
    #expect(machine.phase == .tracking)
    machine.handoff()
    machine.catchPage(at: 2)
    #expect(machine.phase == .handoff)
    let first = machine.finish()
    #expect(first == "close")
    #expect(machine.phase == .idle)
    let second = machine.finish()
    #expect(second == nil)
}

@MainActor @Test func escapeReversesAnOpeningZoomBeforeSelection() throws {
    let model = layoutFixture()
    let server = try #require(model.settings.value.servers.first)
    model.installSamples(on: server, arguments: [])
    let selection = model.selected
    let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = UIWindow(windowScene: scene)
    let controller = UIViewController()
    window.rootViewController = controller
    window.isHidden = false
    defer { window.isHidden = true }
    model.navigation.install(on: controller.view, model: model)
    model.perform("overview")
    #expect(model.switching && model.inputSuspended && !model.overview)
    model.cancelSuspension()
    model.navigation.finishImmediately()
    #expect(!model.overview && !model.inputSuspended)
    #expect(model.selected == selection)
    model.perform("overview")
    model.perform("home")
    model.navigation.finishImmediately()
    #expect(!model.showTerminal && !model.overview)
    #expect(model.selected == selection)
}

@MainActor @Test func dissolveBreaksUpEveryLineBeforeRevealingDestinationText() {
    let latest = PaneDissolve.delay(height: 0, noise: 1)
    #expect(latest < 0.64 * 0.4)
    #expect(PaneDissolve.reveal(at: latest) == 0)
    #expect(PaneDissolve.reveal(at: 0.64 * 0.4) < 0.02)
    #expect(PaneDissolve.reveal(at: 0.64 * 0.6) > 0.8)
    #expect(PaneDissolve.reveal(at: 0.64 * 0.8) == 1)
}
