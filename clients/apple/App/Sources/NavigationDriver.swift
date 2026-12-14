import SwiftUI
import TerminalKit
import UIKit

/// One progress value drives the clip, backing scale, shadow and chrome on
/// every display tick. A touch stops the clock at the last displayed sample.
struct NavigationSpring {
    let start: CGFloat
    let target: CGFloat
    let velocity: CGFloat

    func value(after t: CGFloat) -> CGFloat {
        let delta = start - target
        return target + exp(-16 * t) * (delta * cos(8 * t) + (velocity + 16 * delta) / 8 * sin(8 * t))
    }
}

@MainActor
final class NavigationDriver: NSObject {
    typealias Route = NavigationMotion.Route
    typealias ID = WorkspaceDestination.ID
    weak var model: AppEnvironment?
    weak var surface: UIView?
    weak var placeholder: UIView?
    private weak var grid: UIView?
    private weak var home: UIView?
    private weak var destination: UIView?
    private weak var slot: PreviewSlot?
    private struct Reference { weak var view: PreviewSlot? }
    private var cards: [ID: Reference] = [:]
    private var rows: [ID: Reference] = [:]
    private var overlay: UIView?
    private let cover = UIView()
    private var page = UIView()
    private var crop = PreviewSlot()
    private var geometry: ZoomGeometry?
    private var preview: SessionPreview?
    private var route = Route.sessions
    private var motion = NavigationMotion()
    private var neighbors: [Int: SessionPreview] = [:]
    private var borrowed: [(PreviewSlot, UIView)] = []
    private var clock: CADisplayLink?
    private var spring: NavigationSpring?
    private var since: CFTimeInterval = 0
    private var position: CGFloat = 0
    private var extent: CGFloat = 1
    private var target: CGFloat = 0
    private var caught = false
    private var source: UUID?
    private var reduced = false
    private var fadeAt: CFTimeInterval?
    private let feedback = UISelectionFeedbackGenerator()
    private var accessory: UIView? { (model?.current?.controller as? TerminalViewController)?.keyboardAccessory }

    func install(on surface: UIView, model: AppEnvironment) {
        guard self.surface !== surface else { return }
        self.surface = surface
        self.model = model
        recognize(on: surface)
    }

    func install(layer view: UIView, route: Route) {
        if route == .overview { grid = view; recognize(on: view, reversing: route) }
        else { home = view }
    }

    func sync(_ view: UIView, visible: Bool) {
        guard destination !== view else { return }
        view.isHidden = !visible
        view.alpha = visible ? 1 : 0
        view.isUserInteractionEnabled = visible
        view.accessibilityElementsHidden = !visible
        view.accessibilityElements = visible ? nil : []
        if view === grid { accessory?.alpha = visible ? 0 : 1 }
    }

    func register(_ slot: PreviewSlot, id: ID, route: Route) {
        if route == .home { rows[id] = Reference(view: slot) }
        else { cards[id] = Reference(view: slot) }
    }

    private func recognize(on view: UIView, reversing: Route? = nil) {
        let gesture = NavigationGesture(target: self, action: #selector(drag(_:)))
        gesture.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
        gesture.driver = self
        gesture.delegate = gesture
        gesture.reversing = reversing
        view.addGestureRecognizer(gesture)
    }

    private func adjacent(_ direction: Int, in model: AppEnvironment) -> SessionPreview? {
        let current = model.current.map(model.routingDescriptor)
        if current?.kind == .thyra, let next = WorkspaceDestination.neighbor(
            in: model.destinations, of: current, forward: direction < 0
        ) {
            return SessionPreview(next, model: model)
        }
        if let item = model.destination(for: model.current),
           let i = item.workspace.tabs.firstIndex(where: { $0.panes.contains { $0.id == current?.target } }),
           item.workspace.tabs.indices.contains(i - direction) {
            let tab = item.workspace.tabs[i - direction]
            var subset = item.workspace
            subset.title = tab.title
            subset.tabs = [tab]
            return SessionPreview(.init(server: item.server, workspace: subset), model: model)
        }
        guard let index = model.tabs.firstIndex(where: { $0.id == model.selected }),
              model.tabs.indices.contains(index - direction) else { return nil }
        return SessionPreview(model.tabs[index - direction], model: model)
    }

    private func thumbnail(_ preview: SessionPreview, frame: CGRect, caption: Bool) -> UIView {
        guard let model else { return UIView() }
        let view = PreviewSlot(frame: frame)
        let card = preview.workspace.flatMap { cards[$0.id]?.view }
        // Reuse an already measured card. A two-workspace loop can put the
        // same neighbor on both sides, so borrow a view only once.
        let matchingText = card?.terminal == preview.pane?.paneID && card?.text?.isEmpty == false
        let saved = model.previews.snapshot(preview.tab, route: .overview) ?? (matchingText ? card?.content : nil)
        if let saved, saved.superview == nil || saved.superview === card {
            if let card, saved.superview === card { borrowed.append((card, saved)) }
            view.mount(saved)
        } else {
            let image = UIHostingConfiguration {
                NeighborPreview(model: model, preview: preview)
            }.margins(.all, 0).makeContentView()
            image.frame = view.bounds
            view.mount(image)
        }
        if caption {
            let label = UIHostingConfiguration {
                Color.clear.overlay(alignment: .top) {
                    HStack {
                        AgentMark(brand: preview.brand)
                        Text(preview.title).font(.headline).lineLimit(1)
                    }.padding(.horizontal, 16).padding(.vertical, 10)
                        .background(.regularMaterial, in: Capsule()).padding(12)
                }
            }.margins(.all, 0).makeContentView()
            label.frame = view.bounds
            view.addSubview(label)
        }
        view.layer.cornerRadius = caption ? 18 : 0
        return view
    }

    func showOverview() {
        guard let model, overlay == nil else { return }
        if model.showTerminal && begin(.overview) { settle(to: 1, velocity: 0) }
        else { model.overview = true }
    }

    func dismissOverview() {
        guard let model else { return }
        if overlay != nil {
            if route == .overview && fadeAt == nil { settle(to: 0, velocity: 0) }
        } else if model.showTerminal && begin(.overview, closing: true) {
            settle(to: 0, velocity: 0)
        } else { model.overview = false }
    }

    func showHome() {
        guard let model, overlay == nil else { return }
        if model.showTerminal && begin(.home) { settle(to: 1, velocity: 0) }
        else { model.showTerminal = false }
    }

    func zoom(_ item: WorkspaceDestination) {
        guard let model, overlay == nil else { return }
        let selection = SessionPreview(item, model: model)
        if begin(model.overview ? .overview : .home, closing: true, selection: selection) {
            settle(to: 0, velocity: 0)
        } else { selection.enter(model) }
    }

    /// Reading an anchor never creates, selects, presents or sizes a session.
    @discardableResult
    private func begin(_ value: Route, closing: Bool = false, selection: SessionPreview? = nil) -> Bool {
        model?.dismissSidebarOverlay()
        guard let model, overlay == nil, model.panel == nil, model.credentials.requests.isEmpty,
              let pane = model.showTerminal ? surface : placeholder,
              let window = pane.window, !pane.bounds.isEmpty else { return false }
        let frame = pane.convert(pane.bounds, to: window)
        let stage = UIView(frame: value == .sessions ? frame : window.bounds)
        stage.accessibilityElementsHidden = true
        stage.clipsToBounds = true
        source = model.selected
        route = value
        preview = selection
        reduced = UIAccessibility.isReduceMotionEnabled
        motion = NavigationMotion(start: closing ? 1 : 0, origin: closing ? 1 : 0, minimum: 0)
        page = UIView()
        crop = PreviewSlot()
        if value == .sessions {
            stage.backgroundColor = .secondarySystemBackground
            page.frame = stage.bounds
            let snapshot = model.previews.remember(model.current) ?? UIView()
            snapshot.frame = stage.bounds
            snapshot.clipsToBounds = true
            page.addSubview(snapshot)
            extent = frame.width + 12
            for sign in [-1, 1] {
                guard let preview = adjacent(sign, in: model) else { continue }
                neighbors[sign] = preview
                let rect = stage.bounds.offsetBy(dx: -CGFloat(sign) * extent, dy: 0)
                page.addSubview(thumbnail(preview, frame: rect, caption: true))
            }
            motion.minimum = neighbors[-1] == nil ? 0 : -1
            motion.maximum = neighbors[1] == nil ? 0 : 1
        } else {
            destination = value == .overview ? grid : home
            let id = selection?.workspace?.id ?? model.destination(for: model.current)?.id
            let anchor = id.flatMap { value == .overview ? cards[$0]?.view : rows[$0]?.view }
            slot = anchor?.hasPreview == true ? anchor : nil
            let rect = anchor.map { $0.convert($0.bounds, to: window) }
            let center = CGRect(x: window.bounds.midX - 18, y: window.bounds.midY - 18, width: 36, height: 36)
            let end = rect.flatMap { window.bounds.intersects($0) ? $0 : nil } ?? center
            geometry = ZoomGeometry(pane: frame, card: end)
            extent = value == .overview ? min(350, max(110, frame.height * 0.42)) : min(95, frame.width * 0.19)
            let image: UIView
            if closing {
                let donor = slot == nil ? id.flatMap { cards[$0]?.view } : nil
                if let donor, let face = donor.content { borrowed.append((donor, face)) }
                image = slot?.content ?? donor?.content ?? model.previews.snapshot(selection?.tab ?? source, route: value)
                    ?? selection.map { thumbnail($0, frame: pane.bounds, caption: false) }
                    ?? pane.snapshotView(afterScreenUpdates: false) ?? UIView(frame: pane.bounds)
            } else {
                image = model.previews.remember(model.current, route: value) ?? UIView(frame: pane.bounds)
            }
            // The moving snapshot is the card face. Leaving a second image
            // underneath produces doubled text before the two frames meet.
            let still = reduced && closing ? slot?.snapshotView(afterScreenUpdates: false) : nil
            slot?.content?.removeFromSuperview()
            crop.mount(image)
            if let still { slot?.mount(still) }
            if reduced && !closing, slot != nil, let copy = pane.snapshotView(afterScreenUpdates: false) {
                slot?.mount(copy)
            }
            page.layer.shadowColor = UIColor.black.cgColor
            page.addSubview(crop)
            if model.showTerminal {
                cover.frame = pane.bounds
                cover.backgroundColor = model.current?.controller?.view.backgroundColor ?? .systemBackground
                cover.isUserInteractionEnabled = false
                pane.addSubview(cover)
            }
            destination?.isHidden = false
            destination?.isUserInteractionEnabled = false
        }
        stage.addSubview(page)
        recognize(on: stage, reversing: value)
        window.addSubview(stage)
        overlay = stage
        model.switching = true
        feedback.prepare()
        draw(motion.start)
        return true
    }

    private func draw(_ progress: CGFloat) {
        position = progress
        if route == .sessions {
            page.transform = CGAffineTransform(translationX: progress * extent, y: 0)
            page.subviews.first?.layer.cornerRadius = min(1, abs(progress) * 5) * 16
            return
        }
        guard let geometry else { return }
        let p = min(1, max(0, progress))
        let scale = reduced ? 1 : 0.93 + 0.07 * p
        // Clear the old toolbar before bringing the new title into focus.
        destination?.alpha = reduced ? p : min(1, p * 5)
        destination?.subviews.first?.transform = CGAffineTransform(scaleX: scale, y: scale)
        destination?.subviews.first?.alpha = reduced ? 1 : max(0, (p - 0.12) / 0.88)
        accessory?.alpha = 1 - p
        page.frame = geometry.frame(at: reduced ? 0 : progress)
        crop.frame = page.bounds
        crop.layer.cornerRadius = reduced ? 0 : p * ZoomGeometry.radius
        crop.layoutIfNeeded()
        page.layer.shadowPath = UIBezierPath(roundedRect: page.bounds, cornerRadius: crop.layer.cornerRadius).cgPath
        page.layer.shadowOffset = CGSize(width: 0, height: 3 * p)
        page.layer.shadowRadius = 6 + 14 * sin(.pi * p)
        page.layer.shadowOpacity = reduced ? 0 : Float(0.30 * sin(.pi * p))
        page.alpha = reduced ? 1 - p : (slot == nil ? min(1, (1 - p) * 5) : 1)
    }

    #if DEBUG
    // Advance real geometry without racing the display clock in XCUITest.
    private var step = 0
    func advanceFrame() {
        guard model?.fake == true else { return }
        let index = step % 6
        if index == 0 {
            guard begin(step == 0 ? .overview : .home) else { return }
            overlay?.isUserInteractionEnabled = false
        }
        if index == 5 { target = 1; complete() }
        else {
            draw(CGFloat(index) / 4)
            overlay?.accessibilityElementsHidden = false
            crop.isAccessibilityElement = true
            crop.accessibilityIdentifier = "navigation.face"
            crop.accessibilityValue = slot == nil ? "row" : String(Double(page.alpha))
        }
        step += 1
    }
    #endif

    func catchAnimation() {
        if fadeAt != nil { clear(); return }
        guard let clock else { return }
        clock.invalidate()
        self.clock = nil
        motion.start = position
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
            if overlay == nil {
                if gesture.reversing != nil && value != .overview { return }
                begin(value, closing: model?.overview == true)
            }
            caught = false
        }
        guard overlay != nil, clock == nil else { return }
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
        clock?.invalidate()
        target = result
        since = CACurrentMediaTime()
        spring = NavigationSpring(start: position, target: result, velocity: max(-5, min(5, velocity)))
        let link = CADisplayLink(target: self, selector: #selector(tick(_:)))
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
        clock = link
        link.add(to: .main, forMode: .common)
    }

    @objc private func tick(_ link: CADisplayLink) {
        let now = link.targetTimestamp
        if let fadeAt {
            // Keep the final snapshot until the committed renderer has its own
            // base. A stalled connection must still reveal its status and retry UI.
            let stage = model?.current?.stage
            let ready = stage?.hasRepaint ?? model?.current?.binding?.hasRepaint ?? true
            if !ready && now - since < (stage == nil ? 1 : 0.3) { self.fadeAt = now + 0.035; return }
            let alpha = 1 - max(0, now - fadeAt) / 0.13
            overlay?.alpha = alpha
            if alpha <= 0 { clear() }
            return
        }
        guard let spring, model?.selected == source, model?.panel == nil else { abort(); return }
        let elapsed = max(0, now - since)
        let duration = reduced ? 0.16 : 0.42
        if elapsed >= duration {
            draw(target)
            complete()
        } else {
            draw(reduced ? spring.start + (target - spring.start) * elapsed / duration : spring.value(after: elapsed))
        }
    }

    private func complete() {
        guard let model else { clear(); return }
        if target != motion.origin { feedback.selectionChanged() }
        let entry = route == .sessions ? neighbors[Int(target)] : (target == 0 ? preview : nil)
        if route == .overview { model.overview = target == 1 }
        if route == .home && target == 1 { model.showTerminal = false }
        if let entry {
            let change = entry.tab != source || !model.showTerminal
            entry.enter(model)
            if change && model.showTerminal {
                since = CACurrentMediaTime()
                fadeAt = since + 0.035
                overlay?.isUserInteractionEnabled = false
                cover.removeFromSuperview()
                return
            }
        }
        clear()
    }

    func abort() {
        guard overlay != nil else { return }
        clear()
    }

    private func clear() {
        clock?.invalidate()
        clock = nil
        fadeAt = nil
        spring = nil
        if let image = crop.content, let slot { slot.mount(image) }
        cover.removeFromSuperview()
        overlay?.removeFromSuperview()
        destination?.subviews.first?.transform = .identity
        destination?.subviews.first?.alpha = 1
        destination = nil
        if let grid { sync(grid, visible: model?.overview == true) }
        if let home { sync(home, visible: model?.showTerminal == false) }
        model?.switching = false
        for (card, image) in borrowed { card.mount(image) }
        borrowed.removeAll()
        neighbors.removeAll()
        page = UIView()
        crop = PreviewSlot()
        slot = nil
        preview = nil
        geometry = nil
        overlay = nil
        caught = false
    }
}
