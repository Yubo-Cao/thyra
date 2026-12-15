import ThyraKit
import SessionKit
import SwiftUI
import TerminalKit
import UIKit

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
    private weak var heldController: TerminalViewController?
    private weak var slot: PreviewSlot?
    private struct Reference { weak var view: PreviewSlot? }
    private var anchors: [Route: [AnchorKey: Reference]] = [:]
    private var anchorKey: AnchorKey?
    private var windowSize = CGSize.zero
    private var overlay: UIView?
    private var dissolve: PaneDissolve?
    private var pendingDismiss: (() -> Void)?

    var hasPresentation: Bool {
        (surface ?? placeholder)?.window?.rootViewController?.presentedViewController != nil
    }

    func resignKeyboard() {
        (model?.current?.controller as? TerminalViewController)?.resignKeyboard()
        surface?.window?.endEditing(true)
    }

    func dismissPane(groupedBackdrop: Bool = false, landing: () -> Void, completion: @escaping () -> Void) {
        guard let window = surface?.window else { landing(); completion(); return }
        let painted = model?.current?.binding?.hasRepaint != false
        let image = painted ? window.snapshotView(afterScreenUpdates: false)
            : model?.previews.snapshot(model?.selected, route: .overview)
        guard let image else { landing(); completion(); return }
        var reduced = UIAccessibility.isReduceMotionEnabled
        #if DEBUG
        reduced = reduced || ProcessInfo.processInfo.arguments.contains("--reduce-motion")
        #endif
        let effect = PaneDissolve(window: window, image: image, reduced: reduced, painted: painted,
                                  groupedBackdrop: groupedBackdrop)
        dissolve = effect
        window.addSubview(effect)
        landing()
        effect.play(clock: clock) { [weak self] in
            self?.dissolve = nil
            completion()
        }
    }

    private let cover = UIView()
    private var page = UIView()
    private var crop = PreviewSlot()
    private var geometry: ZoomGeometry?
    private var preview: SessionPreview?
    private var route: Route { machine.route }
    private var motion = NavigationMotion()
    private var neighbors: [Int: SessionPreview] = [:]
    private var borrowed: [(PreviewSlot, UIView)] = []
    private let clock = MotionClock()
    private var machine = TransitionMachine<(AppEnvironment) -> Void>()
    private var extent: CGFloat = 1
    private var target: CGFloat { machine.target }
    private var source: UUID?
    private var reduced = false
    private var wait: Task<Void, Never>?
    private var fade = MotionValue()
    private var carried: UIView?
    private var bridge: (frame: CGRect, backdrop: CGFloat, progress: MotionValue)?
    private var neighborViews: [Int: UIView] = [:]
    private var visiblePage: UIView {
        route == .sessions ? (neighborViews[Int(machine.position.value.rounded())] ?? crop) : page
    }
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

    func register(_ slot: PreviewSlot, id: ID, route: Route, key: AnchorKey? = nil) {
        anchors[route, default: [:]][key ?? .workspace(id)] = Reference(view: slot)
    }

    private func anchor(_ key: AnchorKey?, route: Route) -> PreviewSlot? {
        guard let key, let view = anchors[route]?[key]?.view, view.window != nil else { return nil }
        return view
    }

    private func liveRect(in window: UIWindow) -> CGRect? {
        guard let view = anchor(anchorKey, route: route), view.window === window else { return nil }
        let rect = view.layer.convert(view.bounds, to: window.layer)
        return window.bounds.intersects(rect) ? rect : nil
    }

    func onStage(_ view: UIView?) -> Bool { overlay != nil && view === overlay }

    private func recognize(on view: UIView, reversing: Route? = nil) {
        let gesture = NavigationGesture(target: self, action: #selector(drag(_:)))
        gesture.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
        gesture.driver = self
        gesture.delegate = gesture
        gesture.reversing = reversing
        view.addGestureRecognizer(gesture)
    }

    private func adjacent(_ direction: Int, in model: AppEnvironment) -> SessionPreview? {
        let current = preview?.workspace.flatMap { workspace in
            preview?.pane.map { SessionDescriptor.pane($0, server: workspace.server) }
        } ?? model.current.map(model.routingDescriptor)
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
        let tabs = model.tabs.filter { !$0.ended }
        guard let index = tabs.firstIndex(where: { $0.id == model.selected }),
              tabs.indices.contains(index - direction) else { return nil }
        return SessionPreview(tabs[index - direction], model: model)
    }

    private func thumbnail(_ preview: SessionPreview, frame: CGRect, caption: Bool) -> UIView {
        guard let model else { return UIView() }
        let view = PreviewSlot(frame: frame)
        let card = preview.workspace.flatMap { anchor(.workspace($0.id), route: .overview) }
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

    /// The most recent different-route intent wins. Repaint handoffs can
    /// finish immediately, since they have already committed their selection.
    @discardableResult
    func enqueueIfMoving(_ command: @escaping (AppEnvironment) -> Void) -> Bool {
        if machine.phase == .handoff { clear() }
        guard overlay != nil else { return false }
        machine.enqueue(command)
        return true
    }

    func toggleOverview() {
        if overlay != nil && route == .overview && machine.phase != .handoff {
            settle(to: target == 1 ? 0 : 1)
        } else if model?.overview == true { dismissOverview() }
        else { showOverview() }
    }

    func reverse() {
        if machine.phase == .handoff { clear(); return }
        guard overlay != nil else { return }
        settle(to: motion.origin)
    }

    func showOverview() { dismiss(to: .overview) }
    func showHome() { dismiss(to: .home) }

    func dismiss(to value: Route, afterDismiss: (() -> Void)? = nil) {
        guard let model else { afterDismiss?(); return }
        if overlay != nil, route == value, machine.phase != .handoff {
            if let afterDismiss { pendingDismiss = afterDismiss }
            settle(to: 1)
            return
        }
        if enqueueIfMoving({ $0.navigation.dismiss(to: value, afterDismiss: afterDismiss) }) { return }
        model.dismissSidebarOverlay()
        if model.showTerminal, !model.overview, begin(value) {
            pendingDismiss = afterDismiss
            settle(to: 1)
        } else {
            model.overview = value == .overview
            if value == .home { model.showTerminal = false }
            afterDismiss?()
        }
    }

    func dismissOverview() {
        guard let model else { return }
        if overlay != nil, route == .overview, machine.phase != .handoff { settle(to: 0); return }
        if enqueueIfMoving({ $0.navigation.dismissOverview() }) { return }
        if model.showTerminal && begin(.overview, closing: true) { settle(to: 0) }
        else { model.overview = false }
    }

    func zoom(_ item: WorkspaceDestination, from key: AnchorKey? = nil) {
        guard let model else { return }
        let requested: ThyraWorkspaceModel.Pane?
        if case .pane(_, let pane) = key { requested = item.panes.first { $0.paneID == pane } }
        else { requested = nil }
        let selection = SessionPreview(item, model: model, pane: requested)
        if let stage = overlay, route != .sessions, machine.phase != .handoff {
            let next = key ?? .workspace(item.id)
            if anchorKey != next {
                let old = page.frame
                let oldFace = crop.content
                let origin = slot
                preview = selection
                anchorKey = next
                slot = anchor(next, route: route)
                let face = slot?.content ?? thumbnail(selection, frame: geometry?.pane ?? stage.bounds, caption: false)
                crop.mount(face, animated: !reduced)
                if let oldFace { origin?.mount(oldFace) }
                startBridge(at: old, alpha: destination?.alpha ?? 0)
            }
            settle(to: 0)
            return
        }
        if enqueueIfMoving({ $0.navigation.zoom(item, from: key) }) { return }
        if begin(model.overview ? .overview : .home, closing: true, selection: selection, key: key) {
            settle(to: 0)
        } else { selection.enter(model) }
    }

    func tap(at point: CGPoint) {
        guard machine.phase == .held, route != .sessions, let model, let window = overlay?.window else { return }
        for (key, ref) in anchors[route] ?? [:] {
            guard let view = ref.view, view.window === window,
                  view.layer.convert(view.bounds, to: window.layer).contains(point) else { continue }
            if case .workspace(let id) = key, let item = model.destinations.first(where: { $0.id == id }) {
                if item.workspace.tabs.count == 1 || (route == .overview && model.destination(for: model.current)?.id == id) {
                    zoom(item)
                } else {
                    model.disclose(item, on: route)
                    settle(to: 1)
                }
                return
            }
            if case .pane(let server, let pane) = key,
               let item = model.destinations.first(where: { $0.server.id == server && $0.panes.contains { $0.paneID == pane } }) {
                zoom(item, from: key)
                return
            }
        }
    }

    // Explicit tab removal is synchronous (window transfers return the tab).
    // Cover the change with the last painted frame rather than mounting a
    // second renderer while the old one is being withdrawn.
    func present(tab: OpenTerminal?, replacing old: OpenTerminal) {
        guard let model else { return }
        let snapshot = model.previews.remember(old)
        if let tab { model.select(tab.id) }
        else { model.selected = nil; model.showTerminal = false }
        guard overlay == nil, let snapshot, let surface, let window = surface.window else { return }
        let stage = UIView(frame: surface.convert(surface.bounds, to: window))
        snapshot.frame = stage.bounds
        stage.addSubview(snapshot)
        window.addSubview(stage)
        overlay = stage
        model.switching = true
        handoff()
    }

    /// Reading an anchor never creates, selects, presents or sizes a session.
    @discardableResult
    private func begin(_ value: Route, closing: Bool = false, selection: SessionPreview? = nil,
                       key: AnchorKey? = nil, reusing existing: UIView? = nil) -> Bool {
        model?.dismissSidebarOverlay()
        guard let model, overlay == nil || existing != nil, model.panel == nil, model.credentials.requests.isEmpty,
              let pane = model.showTerminal ? surface : placeholder,
              let window = pane.window, window.rootViewController?.presentedViewController == nil, !pane.bounds.isEmpty else { return false }
        let frame = pane.convert(pane.bounds, to: window)
        windowSize = window.bounds.size
        let stage = existing ?? NavigationStage(frame: value == .sessions ? frame : window.bounds)
        heldController = model.current?.controller as? TerminalViewController
        heldController?.transitioning = true
        heldController?.cancelScroll()
        stage.accessibilityElementsHidden = !clock.manual
        stage.clipsToBounds = true
        source = model.selected
        machine.track(value, from: closing ? 1 : 0)
        preview = selection
        reduced = UIAccessibility.isReduceMotionEnabled
        motion = NavigationMotion(start: closing ? 1 : 0, origin: closing ? 1 : 0, minimum: 0)
        page = UIView()
        crop = PreviewSlot()
        if value == .sessions {
            if existing == nil { stage.backgroundColor = .secondarySystemBackground }
            page.frame = existing == nil ? stage.bounds : frame
            let snapshot = carried ?? model.previews.remember(model.current)
                ?? model.current.map { thumbnail(SessionPreview($0, model: model), frame: pane.bounds, caption: false) }
                ?? UIView(frame: pane.bounds)
            crop.frame = page.bounds
            crop.mount(snapshot)
            page.addSubview(crop)
            extent = frame.width + 12
            for sign in [-1, 1] {
                guard let preview = adjacent(sign, in: model) else { continue }
                neighbors[sign] = preview
                let rect = page.bounds.offsetBy(dx: -CGFloat(sign) * extent, dy: 0)
                let neighbor = thumbnail(preview, frame: rect, caption: true)
                neighborViews[sign] = neighbor
                page.addSubview(neighbor)
            }
            motion.minimum = neighbors[-1] == nil ? 0 : -1
            motion.maximum = neighbors[1] == nil ? 0 : 1
        } else {
            destination = value == .overview ? grid : home
            let id = selection?.workspace?.id ?? model.destination(for: model.current)?.id
            anchorKey = key ?? id.map(AnchorKey.workspace)
            let anchor = anchor(anchorKey, route: value)
            slot = anchor?.hasPreview == true ? anchor : nil
            let rect = anchor.map { $0.convert($0.bounds, to: window) }
            let center = frame.insetBy(dx: frame.width * 0.04, dy: frame.height * 0.04)
            let end = rect.flatMap { window.bounds.intersects($0) ? $0 : nil } ?? center
            geometry = ZoomGeometry(pane: frame, card: end)
            extent = value == .overview ? min(350, max(110, frame.height * 0.42)) : min(95, frame.width * 0.19)
            let image: UIView
            if let carried { image = carried }
            else if closing {
                let donor = slot == nil ? self.anchor(anchorKey, route: .overview) : nil
                if let donor, let face = donor.content { borrowed.append((donor, face)) }
                image = slot?.content ?? donor?.content ?? model.previews.snapshot(selection?.tab ?? source, route: value)
                    ?? selection.map { thumbnail($0, frame: pane.bounds, caption: false) }
                    ?? model.previews.remember(model.current, route: value) ?? UIView(frame: pane.bounds)
            } else {
                image = model.previews.remember(model.current, route: value) ?? slot?.content
                    ?? model.current.map { thumbnail(SessionPreview($0, model: model), frame: pane.bounds, caption: false) }
                    ?? UIView(frame: pane.bounds)
            }
            // The moving snapshot is the card face. Leaving a second image
            // underneath produces doubled text before the two frames meet.
            let still = reduced && closing ? slot?.snapshotView(afterScreenUpdates: false) : nil
            slot?.content?.removeFromSuperview()
            crop.mount(image)
            if let still { slot?.mount(still) }
            if reduced && !closing, model.current?.binding?.hasRepaint != false, slot != nil, let copy = pane.snapshotView(afterScreenUpdates: false) {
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
        carried = nil
        if existing == nil {
            recognize(on: stage, reversing: value)
            window.addSubview(stage)
            if let host = stage as? NavigationStage, model.current?.composerEditing != true,
               (model.current?.controller as? TerminalViewController)?.hasKeyboardFocus != true {
                host.driver = self
                host.becomeFirstResponder()
            }
        } else {
            (stage.gestureRecognizers?.first as? NavigationGesture)?.reversing = value
        }
        overlay = stage
        #if DEBUG
        if clock.manual && existing == nil {
            stage.accessibilityElementsHidden = false
            let y = heldController?.hasKeyboardFocus == true ? window.safeAreaInsets.top + 12 : stage.bounds.height - 88
            let button = UIButton(frame: CGRect(x: stage.bounds.width - 56, y: y, width: 52, height: 52))
            button.accessibilityIdentifier = "navigation.advance"
            button.addAction(UIAction { [weak self] _ in self?.clock.advance(6) }, for: .touchUpInside)
            stage.addSubview(button)
            let end = UIButton(frame: button.frame.offsetBy(dx: -60, dy: 0))
            end.accessibilityIdentifier = "navigation.finish"
            end.addAction(UIAction { [weak self] _ in self?.clock.advance(120) }, for: .touchUpInside)
            stage.addSubview(end)
        } else if clock.manual {
            for button in stage.subviews where button is UIButton { stage.bringSubviewToFront(button) }
        }
        #endif
        model.switching = true
        feedback.prepare()
        draw(motion.start)
        return true
    }

    private func draw(_ progress: CGFloat) {
        machine.drag(to: progress)
        #if DEBUG
        if clock.manual {
            crop.isAccessibilityElement = true
            crop.accessibilityIdentifier = "navigation.page"
            crop.accessibilityValue = "\(route.rawValue) \(target) \(machine.phase)"
            if let overlay, let window = overlay.window {
                for (key, reference) in anchors[route] ?? [:] {
                    guard case .workspace(let id) = key, let slot = reference.view else { continue }
                    let name = "navigation.card." + id.workspace
                    let marker = overlay.subviews.first { $0.accessibilityIdentifier == name } ?? UIView()
                    marker.accessibilityIdentifier = name
                    marker.isAccessibilityElement = true
                    marker.isUserInteractionEnabled = false
                    marker.frame = slot.layer.convert(slot.bounds, to: window.layer)
                    overlay.addSubview(marker)
                }
            }
        }
        #endif
        let mix = bridge?.progress.value ?? 1
        if route == .sessions {
            let rect = page.bounds.offsetBy(dx: page.center.x - page.bounds.midX, dy: page.center.y - page.bounds.midY)
            let start = bridge?.frame ?? rect
            let frame = ZoomGeometry(pane: start, card: rect).frame(at: mix)
            page.transform = CGAffineTransform(translationX: frame.minX - rect.minX + progress * extent,
                                               y: frame.minY - rect.minY)
            crop.frame = CGRect(origin: .zero, size: frame.size)
            crop.layer.cornerRadius = min(1, abs(progress) * 5 + 1 - mix) * 16
            for (sign, view) in neighborViews {
                let distance = min(1, abs(progress - CGFloat(sign)) * 5)
                view.alpha = mix
                view.layer.cornerRadius = 18 * distance
                view.subviews.last?.alpha = distance
            }
            if let bridge { destination?.alpha = bridge.backdrop * (1 - mix) }
            return
        }
        guard var geometry else { return }
        let p = min(1, max(0, progress))
        let scale = reduced ? 1 : 0.93 + 0.07 * p
        // Clear the old toolbar before bringing the new title into focus.
        destination?.alpha = reduced ? p : min(1, p * 5)
        // Scaling the hosting view changes its safe area on the next pass,
        // shifting the iPad title and every anchor by the previous frame's inset.
        // Keep UIKit geometry fixed and scale only the composited children.
        destination?.layer.sublayerTransform = CATransform3DMakeScale(scale, scale, 1)
        destination?.subviews.first?.alpha = reduced ? 1 : max(0, (p - 0.12) / 0.88)
        accessory?.alpha = 1 - p
        if let window = overlay?.window, let card = liveRect(in: window) {
            geometry = ZoomGeometry(pane: geometry.pane, card: card)
        }
        let rect = geometry.frame(at: reduced ? 0 : progress)
        page.frame = bridge.map { ZoomGeometry(pane: $0.frame, card: rect).frame(at: mix) } ?? rect
        crop.frame = page.bounds
        crop.layer.cornerRadius = reduced ? 0 : p * ZoomGeometry.radius
        crop.layoutIfNeeded()
        page.layer.shadowPath = UIBezierPath(roundedRect: page.bounds, cornerRadius: crop.layer.cornerRadius).cgPath
        page.layer.shadowOffset = CGSize(width: 0, height: 3 * p)
        page.layer.shadowRadius = 6 + 14 * sin(.pi * p)
        page.layer.shadowOpacity = reduced ? 0 : Float(0.12 * p + 0.30 * sin(.pi * p))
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
        if index == 5 { machine.settle(1, at: clock.now); complete() }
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
        guard machine.phase == .settling else { return }
        clock.stop()
        machine.catchPage(at: clock.now)
        motion.start = machine.position.value
    }

    func resumeIfUnclaimed() {
        guard machine.phase == .held else { return }
        machine.resume(at: clock.now, reduced: reduced)
        run()
    }

    private func startBridge(at frame: CGRect, alpha: CGFloat) {
        var blend = MotionValue()
        blend.retarget(to: 1, at: clock.now, params: .critical)
        bridge = (frame, alpha, blend)
        run()
    }

    // Preserve both the original owner and the recognizer. Only the visible
    // face crosses the route boundary, never a live renderer or a display claim.
    private func transfer(to next: Route) {
        guard let stage = overlay, let window = stage.window else { return }
        let visible = visiblePage
        let frame = visible.convert(visible.bounds, to: window)
        let alpha = destination?.alpha ?? 0
        let pending = route == .sessions ? neighbors[Int(machine.position.value.rounded())] : preview
        let speed = machine.position.velocity * extent
        carried = (visible as? PreviewSlot)?.content ?? crop.content
        if let slot, let carried { borrowed.append((slot, carried)) }
        for (card, image) in borrowed where image !== carried { card.mount(image) }
        borrowed.removeAll { $0.1 !== carried }
        slot = nil
        page.removeFromSuperview()
        neighbors.removeAll()
        neighborViews.removeAll()
        stage.frame = window.bounds
        stage.backgroundColor = .clear
        if next != .sessions { resetDestination() }
        guard begin(next, selection: pending, reusing: stage) else { clear(); return }
        machine.track(next, from: 0, velocity: speed / extent)
        startBridge(at: frame, alpha: alpha)
        draw(0)
    }

    @objc private func drag(_ gesture: NavigationGesture) {
        if gesture.state == .began, let value = gesture.route {
            if machine.phase == .handoff {
                let face = visiblePage
                carried = (face as? PreviewSlot)?.content ?? crop.content
                slot = nil
                clear()
            }
            if machine.phase == .held && route != value {
                transfer(to: value)
            } else if machine.phase == .held {
                machine.track(value, from: motion.start, velocity: machine.position.velocity)
            } else if overlay == nil {
                begin(value, closing: model?.overview == true)
            }
        }
        guard overlay != nil, machine.phase == .tracking else { return }
        let progress = motion.progress(gesture.distance, extent: extent)
        let velocity = motion.releaseVelocity(points: gesture.speed, at: progress, extent: extent)
        switch gesture.state {
        case .began, .changed: draw(progress)
        case .ended, .cancelled:
            let result = motion.destination(at: progress, velocity: velocity, cancelled: gesture.state == .cancelled)
            settle(to: result, velocity: velocity)
        default: break
        }
    }

    private func settle(to result: CGFloat, velocity: CGFloat? = nil) {
        if machine.phase == .settling && target == result { return }
        if result != motion.origin { feedback.selectionChanged() }
        machine.settle(result, at: clock.now, velocity: velocity, reduced: reduced)
        #if DEBUG
        if clock.manual { draw(machine.position.value) }
        #endif
        run()
    }

    private func run() {
        clock.run(in: overlay?.window) { [weak self] in self?.tick($0) }
    }

    private func tick(_ now: TimeInterval) {
        if machine.phase == .handoff {
            fade.sample(at: now)
            overlay?.alpha = 1 - fade.value
            if fade.isResting(extent: 100, at: now) { clear() }
            return
        }
        guard model?.selected == source else { handoff(); return }
        if model?.panel != nil || model?.credentials.requests.isEmpty == false || overlay?.window?.bounds.size != windowSize {
            finishImmediately()
            return
        }
        bridge?.progress.sample(at: now)
        let resting = machine.sample(at: now, extent: route == .sessions ? extent : geometry?.travel ?? extent)
        draw(machine.position.value)
        if resting { complete() }
        else if machine.phase == .tracking && bridge?.progress.isResting(extent: 1200, at: now) == true { clock.stop() }
    }

    private func complete(animated: Bool = true) {
        guard let model else { clear(); return }
        let afterDismiss = pendingDismiss
        pendingDismiss = nil
        let entry = route == .sessions ? neighbors[Int(target)] ?? preview : (target == 0 ? preview : nil)
        if route == .overview { model.overview = target == 1 }
        if route == .home && target == 1 {
            model.showTerminal = false
            afterDismiss?()
        }
        if let entry {
            let change = entry.tab != source || !model.showTerminal
            entry.enter(model)
            if animated && change && model.showTerminal { handoff(); return }
        }
        clear()
    }

    private func handoff() {
        machine.handoff()
        if clock.manual { clear(); return }
        clock.stop()
        cover.removeFromSuperview()
        overlay?.isUserInteractionEnabled = false
        // Repaint is protected by the writer lock. Poll at low frequency
        // while the display link sleeps, never block on the renderer.
        wait = Task { [weak self] in
            let start = ContinuousClock.now
            var spinner: UIActivityIndicatorView?
            repeat {
                do { try await Task.sleep(for: .milliseconds(35)) } catch { return }
                guard let self, let stage = overlay else { return }
                let elapsed = start.duration(to: .now)
                let tabStage = model?.current?.stage
                let ready = tabStage?.hasRepaint ?? model?.current?.binding?.hasRepaint ?? true
                if ready || elapsed >= (tabStage == nil ? .seconds(1) : .milliseconds(300)) { break }
                if elapsed > .milliseconds(250), spinner == nil {
                    let mark = UIActivityIndicatorView(style: .medium)
                    mark.center = CGPoint(x: stage.bounds.midX, y: stage.bounds.midY)
                    stage.addSubview(mark)
                    mark.startAnimating()
                    spinner = mark
                }
            } while true
            guard let self else { return }
            spinner?.removeFromSuperview()
            fade = MotionValue()
            fade.retarget(to: 1, at: clock.now, params: .fade)
            run()
        }
    }

    func finishImmediately() {
        if let dissolve { dissolve.finish(); return }
        guard overlay != nil else { return }
        if machine.phase == .handoff || machine.phase == .tracking { clear() }
        else { complete(animated: false) }
    }

    func cancelSurface() {
        guard overlay != nil, machine.phase != .handoff else { return }
        clear(runCommand: false)
    }

    private func restoreFace() {
        if let image = crop.content, let slot { slot.mount(image) }
    }

    private func resetDestination() {
        destination?.layer.sublayerTransform = CATransform3DIdentity
        destination?.subviews.first?.alpha = 1
        destination = nil
        if let grid { sync(grid, visible: model?.overview == true) }
        if let home { sync(home, visible: model?.homeVisible == true) }
    }

    private func clear(runCommand: Bool = true) {
        clock.stop()
        wait?.cancel()
        wait = nil
        pendingDismiss = nil
        bridge = nil
        restoreFace()
        cover.removeFromSuperview()
        overlay?.removeFromSuperview()
        resetDestination()
        for (card, image) in borrowed { card.mount(image) }
        borrowed.removeAll()
        neighbors.removeAll()
        neighborViews.removeAll()
        page = UIView()
        crop = PreviewSlot()
        slot = nil
        anchorKey = nil
        preview = nil
        geometry = nil
        overlay = nil
        heldController?.transitioning = false
        heldController = nil
        if let controller = model?.current?.controller as? TerminalViewController {
            controller.inputSuspended = model?.covered == true
            controller.transitioning = false
        }
        model?.switching = false
        let command = machine.finish()
        if runCommand, let model { command?(model); model.drainClosures() }
    }
}
