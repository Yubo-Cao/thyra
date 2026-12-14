import SwiftUI
import UIKit

/// A window-local overlay. The terminal and its first responder stay in place
/// until the spring comes to rest. No SwiftUI state changes on touch samples.
@MainActor
final class NavigationDriver: NSObject {
    typealias Route = NavigationMotion.Route
    weak var model: AppEnvironment?
    weak var surface: UIView?
    var cardFrames: [WorkspaceDestination.ID: CGRect] = [:]
    private var overlay: UIView?
    private var page = UIView()
    private let marker = UIView(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
    private var route = Route.sessions
    private var motion = NavigationMotion()
    private var neighbors: [Int: SessionPreview] = [:]
    private var animator: UIViewPropertyAnimator?
    private var position: CGFloat = 0
    private var extent: CGFloat = 1
    private var target: CGFloat = 0
    private var caught = false
    private var source: UUID?
    private var reduced = false
    private var icon: UIView?
    private let feedback = UISelectionFeedbackGenerator()

    func install(on surface: UIView, model: AppEnvironment) {
        guard self.surface !== surface else { return }
        self.surface = surface
        self.model = model
        let gesture = NavigationGesture(target: self, action: #selector(drag(_:)))
        gesture.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
        gesture.driver = self
        gesture.delegate = gesture
        surface.addGestureRecognizer(gesture)
    }

    private func adjacent(_ direction: Int, in model: AppEnvironment) -> SessionPreview? {
        let current = model.current?.session.descriptor
        if current?.kind == .thyra, let next = WorkspaceDestination.neighbor(
            in: model.destinations, of: current, forward: direction < 0
        ) {
            return SessionPreview(next, model: model)
        }
        if let item = model.destination(for: model.current), let i = item.panes.firstIndex(where: { $0.id == current?.target }),
           item.panes.indices.contains(i - direction) {
            let pane = item.panes[i - direction]
            var subset = item.workspace
            subset.title = pane.title
            subset.tabs = [.init(id: pane.id, title: pane.title, panes: [pane])]
            return SessionPreview(.init(server: item.server, workspace: subset), model: model)
        }
        guard let index = model.tabs.firstIndex(where: { $0.id == model.selected }),
              model.tabs.indices.contains(index - direction) else { return nil }
        return SessionPreview(model.tabs[index - direction], model: model)
    }

    private func thumbnail(_ preview: SessionPreview, frame: CGRect, caption: Bool) -> UIView {
        guard let model else { return UIView() }
        let view = UIHostingConfiguration {
            PreviewImage(model: model, preview: preview)
                .overlay(alignment: .top) {
                    if caption {
                        HStack {
                            AgentMark(brand: preview.brand)
                            Text(preview.title).font(.headline).lineLimit(1)
                        }.padding(.horizontal, 16).padding(.vertical, 10)
                            .background(.regularMaterial, in: Capsule()).padding(12)
                    }
                }
        }.margins(.all, 0).makeContentView()
        view.frame = frame
        view.clipsToBounds = true
        view.layer.cornerRadius = caption ? 18 : 0
        return view
    }

    func showOverview() {
        guard overlay == nil else { return }
        begin(.overview)
        guard overlay != nil else { model?.overview = true; return }
        settle(to: 1, velocity: 0)
    }

    private func begin(_ value: Route) {
        guard let model, let surface, let window = surface.window, model.panel == nil,
              !model.overview, let tab = model.current, surface.bounds.width > 0 else { return }
        source = tab.id
        tab.pausePendingClaim()
        model.switching = true
        route = value
        reduced = UIAccessibility.isReduceMotionEnabled
        let frame = surface.convert(surface.bounds, to: window)
        let stage = UIView(frame: frame)
        stage.isUserInteractionEnabled = false
        stage.accessibilityElementsHidden = true
        stage.clipsToBounds = value == .sessions
        stage.backgroundColor = value == .overview ? .clear : .secondarySystemBackground
        overlay = stage
        page = UIView(frame: stage.bounds)
        page.layer.shadowColor = UIColor.black.cgColor
        page.layer.shadowPath = UIBezierPath(roundedRect: stage.bounds, cornerRadius: 24).cgPath
        page.layer.shadowRadius = 20
        page.layer.shadowOffset = CGSize(width: 0, height: 8)
        let snapshot = surface.snapshotView(afterScreenUpdates: false) ?? UIView(frame: stage.bounds)
        snapshot.frame = stage.bounds
        snapshot.clipsToBounds = true
        snapshot.layer.cornerCurve = .continuous
        page.addSubview(snapshot)
        stage.addSubview(page)
        marker.alpha = 0.001
        stage.addSubview(marker)
        window.addSubview(stage)
        motion = NavigationMotion(minimum: 0)
        feedback.prepare()
        switch value {
        case .sessions:
            extent = frame.width + 12
            for sign in [-1, 1] {
                guard let preview = adjacent(sign, in: model) else { continue }
                neighbors[sign] = preview
                let slot = stage.bounds.offsetBy(dx: -CGFloat(sign) * extent, dy: 0)
                page.addSubview(thumbnail(preview, frame: slot, caption: true))
            }
            motion.minimum = neighbors[-1] == nil ? 0 : -1
            motion.maximum = neighbors[1] == nil ? 0 : 1
        case .overview:
            extent = min(350, max(110, frame.height * 0.42))
            model.previews.remember(tab)
            model.overview = true
        case .home:
            extent = min(105, frame.width * 0.21)
            let symbol = UIImageView(image: UIImage(systemName: "house.fill"))
            symbol.tintColor = UIColor(Color.terminalAccent)
            symbol.contentMode = .scaleAspectFit
            symbol.frame = CGRect(x: frame.width / 2 - 26, y: frame.height / 2 - 26, width: 52, height: 52)
            stage.insertSubview(symbol, belowSubview: page)
            icon = symbol
        }
        draw(0)
    }

    private func draw(_ progress: CGFloat) {
        guard let overlay else { return }
        position = progress
        marker.transform = CGAffineTransform(translationX: progress * 100, y: 0)
        if route == .sessions {
            page.transform = CGAffineTransform(translationX: progress * extent, y: 0)
            page.subviews.first?.layer.cornerRadius = min(1, abs(progress) * 5) * 16
            return
        }
        let p = min(1, max(0, progress))
        let card = model.flatMap { $0.destination(for: $0.current) }.flatMap { cardFrames[$0.id] }
        let end = route == .home ? 0.07 : min(0.58, (card?.width ?? overlay.bounds.width * 0.36) / overlay.bounds.width)
        let scale = 1 - (1 - end) * progress
        let dx = route == .overview ? (card?.midX ?? overlay.frame.midX) - overlay.frame.midX : 0
        let dy = route == .overview ? (card?.midY ?? overlay.frame.midY) - overlay.frame.midY : 0
        if !reduced {
            page.transform = CGAffineTransform(translationX: dx * progress, y: dy * progress).scaledBy(x: scale, y: scale)
            page.subviews.first?.layer.cornerRadius = min(60, p * 70)
            page.layer.shadowOpacity = Float(p * 0.32)
        }
        page.alpha = reduced ? 1 - p : min(1, (1 - p) * 4)
        icon?.alpha = p
    }

    func catchAnimation() {
        guard let animator, animator.isRunning else { return }
        animator.pauseAnimation()
        let sample = marker.layer.presentation()?.affineTransform().tx
        animator.stopAnimation(true)
        self.animator = nil
        motion.start = (sample ?? position * 100) / 100
        draw(motion.start)
        caught = true
    }

    func resumeIfUnclaimed() {
        guard caught else { return }
        caught = false
        settle(to: target, velocity: 0)
    }

    @objc private func drag(_ gesture: NavigationGesture) {
        if gesture.state == .began, let value = gesture.route {
            if caught && route != value { abort() }
            if overlay == nil { begin(value) }
            caught = false
        }
        guard overlay != nil, animator == nil else { return }
        let progress = motion.progress(gesture.distance, extent: extent)
        let velocity = gesture.speed / extent
        switch gesture.state {
        case .began, .changed: draw(progress)
        case .ended, .cancelled:
            let result = motion.destination(at: progress, velocity: velocity, cancelled: gesture.state == .cancelled)
            settle(to: result, velocity: velocity)
        default: break
        }
    }

    private func settle(to result: CGFloat, velocity: CGFloat) {
        target = result
        let remaining = result - position
        let speed = abs(remaining) > 0.01 ? max(-6, min(6, velocity / remaining)) : 0
        let spring = UISpringTimingParameters(dampingRatio: 0.89, initialVelocity: CGVector(dx: speed, dy: speed))
        let animator = reduced ? UIViewPropertyAnimator(duration: 0.14, curve: .easeOut)
            : UIViewPropertyAnimator(duration: 0.46, timingParameters: spring)
        animator.addAnimations { [weak self] in self?.draw(result) }
        animator.addCompletion { [weak self] _ in self?.complete(result) }
        self.animator = animator
        animator.startAnimation()
    }

    private func complete(_ result: CGFloat) {
        guard let model, model.selected == source, model.panel == nil else { abort(); return }
        if result != 0 { feedback.selectionChanged() }
        let next = neighbors[Int(result)]
        let stage = overlay
        clear()
        switch route {
        case .sessions: next?.enter(model)
        case .overview: model.overview = result != 0
        case .home: if result != 0 { model.perform("home") }
        }
        if !model.overview && model.selected == source && !(route == .home && result != 0) {
            model.current?.resumePendingClaim()
        }
        if result == 0 { stage?.removeFromSuperview() }
        else {
            UIView.animate(withDuration: 0.14, delay: 0.06, options: [.allowUserInteraction]) {
                stage?.alpha = 0
            } completion: { _ in stage?.removeFromSuperview() }
        }
    }

    func abort() {
        guard let overlay else { return }
        animator?.stopAnimation(true)
        overlay.removeFromSuperview()
        if route == .overview { model?.overview = false }
        else if model?.selected == source { model?.current?.resumePendingClaim() }
        clear()
    }

    private func clear() {
        model?.switching = false
        neighbors.removeAll()
        page = UIView()
        animator = nil
        icon = nil
        overlay = nil
        caught = false
    }

    func zoom(_ item: WorkspaceDestination) {
        guard let model else { return }
        let preview = SessionPreview(item, model: model)
        if !UIAccessibility.isReduceMotionEnabled, let surface, let window = surface.window, let frame = cardFrames[item.id] {
            let end = surface.convert(surface.bounds, to: window)
            let ghost = thumbnail(preview, frame: end, caption: false)
            ghost.isUserInteractionEnabled = false
            ghost.accessibilityElementsHidden = true
            ghost.transform = CGAffineTransform(translationX: frame.midX - end.midX, y: frame.midY - end.midY)
                .scaledBy(x: frame.width / end.width, y: frame.height / end.height)
            window.addSubview(ghost)
            UIView.animate(springDuration: 0.4, bounce: 0.08) { ghost.transform = .identity } completion: { _ in
                UIView.animate(withDuration: 0.12) { ghost.alpha = 0 } completion: { _ in ghost.removeFromSuperview() }
            }
        }
        feedback.selectionChanged()
        preview.enter(model)
    }
}
