#if canImport(UIKit)
import SessionKit
import SwiftTerm
import UIKit

/// A touch can stop a fling without ever becoming a pan.
private final class ScrollPan: UIPanGestureRecognizer {
    var onReset: (() -> Void)?
    override func reset() {
        super.reset()
        onReset?()
    }
}

@MainActor
final class TerminalGestures: NSObject, UIGestureRecognizerDelegate {
    private unowned let grid: TerminalGridView
    private let hold = UILongPressGestureRecognizer()
    private let drag = UIPanGestureRecognizer()
    private let scroll = ScrollPan()
    private let primaryTap = UITapGestureRecognizer()
    private var focusOnly = false
    private var linkLookup: Task<Void, Never>?
    private var hoverLookup: Task<Void, Never>?
    private var underlines: [UIView] = []
    private var anchor: Position?
    private var origin = CGPoint.zero
    private var dragMode = Terminal.MouseMode.off
    private var agentDrag = false
    /// The ends of a finished selection in an agent, in the viewport, until it
    /// is copied.
    private var finished: (from: CGPoint, to: CGPoint)?
    /// A copy the program's own may still replace.
    private var drawnCopy: AgentCopy?
    private let clock = FrameClock()
    private var motion = PaneScroll()
    private var carry: CoreFlick?
    private var interrupted = false
    private var historyLines = 0
    private lazy var band: TuiBandScroller = {
        let scroller = TuiBandScroller(grid: grid)
        scroller.onWakeClock = { [weak self] in
            if let self, let viewport = self.grid.host?.viewport {
                self.present(in: viewport)
            }
        }
        return scroller
    }()
    private lazy var localOverscan = LocalScrollOverscan(grid: grid)
    private var localModel: CoreLocalScroll?
    private var localFrame: CoreLocalScroll.Frame?
    private var localCommittedTop: Int?
    private var target = TerminalScrollTarget.history
    /// The engine's own scrollback moves: no round trip, no position events.
    private var local = false
    /// Sub-row travel shown by translating the canvas, strictly backed by
    /// materialized adjacent rows (0 whenever adjacent pixels are unavailable).
    private var localOffset = 0.0
    private var directTouch = false
    private var tracking = false
    private var lastTranslation: CGFloat = 0
    private var initialSize = 14.0

    init(grid: TerminalGridView) {
        self.grid = grid
        super.init()
        clock.tick = { [weak self] in self?.animateScroll() }
        let systemGestures = grid.gestureRecognizers ?? []
        let zoom = UIPinchGestureRecognizer(target: self, action: #selector(pinch(_:)))
        // A mostly blank repaint may cover only a few columns of the pane.
        let surface: UIView = grid.host?.viewport ?? grid
        zoom.delegate = self
        surface.addGestureRecognizer(zoom)
        hold.minimumPressDuration = 0.45
        grid.addGestureRecognizer(UIHoverGestureRecognizer(target: self, action: #selector(hover(_:))))
        primaryTap.delegate = self
        primaryTap.addTarget(self, action: #selector(activateTap(_:)))
        grid.addGestureRecognizer(primaryTap)
        for tap in systemGestures.compactMap({ $0 as? UITapGestureRecognizer }) {
            if tap.numberOfTapsRequired > 1 { primaryTap.require(toFail: tap) }
            else {
                tap.require(toFail: primaryTap)
                tap.addTarget(self, action: #selector(checkPaneLink(_:)))
            }
        }
        drag.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.indirectPointer.rawValue)]
        drag.maximumNumberOfTouches = 1
        scroll.onReset = { [weak self] in self?.lift() }
        scroll.maximumNumberOfTouches = 2
        scroll.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
        scroll.allowedScrollTypesMask = .all
        for (recognizer, action) in [(hold as UIGestureRecognizer, #selector(selectOrOpen(_:))),
                                     (drag, #selector(pointerDrag(_:))), (scroll, #selector(remoteScroll(_:)))] {
            recognizer.delegate = self
            recognizer.addTarget(self, action: action)
            (recognizer === scroll ? surface : grid).addGestureRecognizer(recognizer)
        }
        for recognizer in systemGestures where recognizer is UILongPressGestureRecognizer {
            recognizer.require(toFail: hold)
        }
    }

    isolated deinit { clock.invalidate() }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
        // SwiftTerm adds mouse-mode recognizers dynamically. Claim only the gesture
        // assigned here. Once our recognizer declines, the engine handles it normally.
        (gestureRecognizer === drag || gestureRecognizer === scroll) && other is UIPanGestureRecognizer
            && other !== drag && other !== scroll
            && (other.view === grid || other.view === grid.host?.viewport)
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        // A third contact joining established history must not change the
        // pan centroid or cancel the scroll and start another gesture.
        if gestureRecognizer === scroll && tracking && scroll.numberOfTouches >= 2 { return false }
        if gestureRecognizer === scroll, !tracking, !interrupted, let viewport = grid.host?.viewport {
            let now = CACurrentMediaTime()
            let speed = band.active ? band.velocity : (localModel != nil ? (localFrame?.velocity ?? 0) : motion.velocity(now))
            carry = CoreFlick(speed: speed, now: now, rowHeight: viewport.rowHeight)
            if motion.active || band.active || localModel != nil {
                interrupted = true
                if band.active {
                    band.touch(now: now)
                } else if let localModel {
                    localModel.touch(now: now)
                } else {
                    motion.begin()
                }
                present(in: viewport)
            }
        }
        if gestureRecognizer === primaryTap {
            // SwiftTerm forwards even an unfocused tap to a mouse-tracking
            // application. Win its single-tap dependency before it can click.
            if grid.host?.active == false { focusOnly = true; return true }
            let pointer = touch.type == .indirectPointer
            let command = gestureRecognizer.modifierFlags.contains(.command)
            focusOnly = !grid.isFirstResponder && !(pointer && command)
            if !pointer, touch.tapCount == 1 { highlight(at: touch.location(in: grid)) }
            if pointer, grid.terminalInputStateSnapshot()?.mouseMode != Terminal.MouseMode.off {
                if focusOnly { return true }
                if !command { grid.host?.onTerminalTap() }
                return command
            }
        }
        return true
    }

    /// What the screen shows has been copied. Give the program the drag as well,
    /// but never take over a pane that another device sizes.
    func copied(_ text: String) {
        defer { finished = nil }
        guard let finished, let mode = grid.terminalInputStateSnapshot()?.mouseMode, mode.sendButtonTracking(),
              mode.sendButtonRelease(), grid.host?.ownsPane == true else { return }
        drawnCopy = AgentCopy(text: text, until: CACurrentMediaTime() + AgentCopy.window)
        report(finished.from)
        report(finished.to, motion: true)
        report(finished.to, release: true)
    }

    /// Whether text the program copies belongs on the clipboard: always, unless
    /// it answers a drag under which the screen had moved on.
    func accepts(_ text: String) -> Bool {
        guard let copy = drawnCopy, CACurrentMediaTime() < copy.until else { return true }
        drawnCopy = nil
        guard AgentCopy.samePassage(copy.text, text) else { return false }
        // The program highlights the same passage now.
        grid.clearSelection()
        grid.requestRedraw()
        return true
    }

    private func actionableLink(at point: CGPoint) -> TerminalLinkRequest? {
        guard let request = grid.linkRequest(at: point), TerminalLink.url(request.link) != nil else { return nil }
        return request
    }

    // SSH has no pane metadata. Check the live prompt once per gesture.
    private var agentPane: Bool {
        guard let host = grid.host else { return false }
        return host.isCodingAgent || host.currentScreenSummary().promptBox != nil
    }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        if gestureRecognizer is UIPinchGestureRecognizer { return gestureRecognizer.numberOfTouches == 2 }
        if gestureRecognizer === primaryTap {
            return focusOnly || actionableLink(at: primaryTap.location(in: grid)) != nil
        }
        if gestureRecognizer === scroll {
            guard let viewport = grid.host?.viewport, grid.host?.session.prefersSemanticKeys == true else { return false }
            let velocity = scroll.velocity(in: viewport)
            // Keep horizontal pans and the navigation edge swipe available.
            return abs(velocity.y) * (scroll.numberOfTouches == 2 ? 1.45 : 1) >= abs(velocity.x)
        }
        if gestureRecognizer === hold {
            return grid.terminalInputStateSnapshot()?.mouseMode == Terminal.MouseMode.off
                || agentPane || actionableLink(at: hold.location(in: grid)) != nil
        }
        return true
    }

    private var cellSize: CGSize {
        let size = grid.getOptimalFrameSize().size
        let dimensions = grid.terminalDimensions
        return CGSize(width: max(1, size.width / CGFloat(max(1, dimensions.cols))),
                      height: max(1, size.height / CGFloat(max(1, dimensions.rows))))
    }

    private func cell(at point: CGPoint) -> Position {
        let cell = cellSize
        return Position(col: max(0, min(grid.terminalDimensions.cols - 1, Int(floor(point.x / cell.width)))),
                        row: max(0, Int(floor(point.y / cell.height))))
    }

    private func printed(at position: Position) -> (value: String, range: Range<Int>)? {
        guard grid.host?.resolvePaneFile != nil, position.row < grid.terminalDimensions.rows,
              let row = grid.visibleRowsText(position.row..<(position.row + 1)).first else { return nil }
        if row.utf8.count == row.count { return TerminalPath.token(in: row, column: position.col) }
        // Wide glyphs and combining marks make character offsets differ from cell indices.
        guard let rows = grid.terminalContentSnapshot(region: .viewport)?.rows,
              rows.indices.contains(position.row) else { return nil }
        let cells = rows[position.row].cells
        var text = ""
        var columns: [Int] = []
        for (index, cell) in cells.enumerated() where cell.width > 0 {
            let value = cell.text.isEmpty ? " " : cell.text
            text += value
            columns += Array(repeating: index, count: value.count)
        }
        guard let offset = columns.lastIndex(where: { $0 <= position.col }),
              let token = TerminalPath.token(in: text, column: offset) else { return nil }
        columns.append(cells.count)
        return (token.value, columns[token.range.lowerBound]..<columns[token.range.upperBound])
    }

    private func highlight(at point: CGPoint) {
        let pos = cell(at: point)
        let range = printed(at: pos)?.range
        guard range != nil || actionableLink(at: point) != nil else { return }
        let size = cellSize
        let mark = UIView(frame: CGRect(x: CGFloat(range?.lowerBound ?? pos.col) * size.width,
            y: CGFloat(pos.row) * size.height, width: CGFloat(range?.count ?? 1) * size.width, height: size.height))
        mark.isUserInteractionEnabled = false
        mark.backgroundColor = grid.tintColor.withAlphaComponent(0.18)
        mark.layer.cornerRadius = 3
        grid.addSubview(mark)
        UIView.animate(withDuration: 0.16, delay: 0.16, options: [.allowUserInteraction]) {
            mark.alpha = 0
        } completion: { _ in mark.removeFromSuperview() }
    }

    @objc private func activateTap(_ gesture: UITapGestureRecognizer) {
        if let host = grid.host, !host.active { host.activate(); return }
        let point = gesture.location(in: grid)
        let request = actionableLink(at: point)
        let tracking = grid.terminalInputStateSnapshot()?.mouseMode != Terminal.MouseMode.off
        if focusOnly && tracking { grid.focusFromTap(); return }
        if request == nil { grid.focusFromTap() }
        guard request != nil || (!tracking && grid.host?.resolvePaneLink != nil) else { return }
        resolve(point, fallback: request?.link, menu: false, explicit: request?.isExplicit == true)
    }

    // Herdr can wrap URLs at a different column from the local viewer and
    // may supply an OSC 8 target only through terminal.link.resolve.
    @objc private func checkPaneLink(_ gesture: UITapGestureRecognizer) {
        guard gesture.state == .ended else { return }
        grid.focusFromTap()
        guard grid.host?.resolvePaneLink != nil,
              grid.terminalInputStateSnapshot()?.mouseMode == Terminal.MouseMode.off || gesture.modifierFlags.contains(.command)
        else { return }
        let point = gesture.location(in: grid)
        if actionableLink(at: point) == nil { resolve(point, fallback: nil, menu: false) }
    }

    private func resolve(_ point: CGPoint, fallback: String?, menu: Bool, explicit: Bool = false) {
        linkLookup?.cancel()
        let position = cell(at: point)
        let lookup = explicit ? nil : grid.host?.resolvePaneLink
        let file = grid.host?.resolvePaneFile
        let token = printed(at: position)?.value
        let row = position.row..<(position.row + 1)
        let original = grid.visibleRowsText(row)
        linkLookup = Task { [weak grid] in
            let found = await lookup?(position.row, position.col)
            guard !Task.isCancelled, let grid, grid.window != nil else { return }
            // The pane may have repainted since. What was under the finger still
            // opens, but not what the server finds in that cell now.
            let remote = grid.visibleRowsText(row) == original ? found : nil
            let target = remote?.target ?? fallback ?? token
            var result = target.flatMap(TerminalLink.url)
            if !explicit, remote == nil, result == nil || result?.isFileURL == true,
               let token, let path = TerminalPath(token), let file {
                if path.path.hasPrefix("/") {
                    result = path.url(resolved: path.path)
                } else if let resolved = await file(path.path) {
                    result = path.url(resolved: resolved)
                }
            }
            guard !Task.isCancelled, grid.window != nil, let url = result else { return }
            if menu {
                grid.clearSelection()
                grid.host?.linkMenu(url, at: point, in: grid)
            } else { grid.host?.onOpenURL(url) }
        }
    }

    @objc private func hover(_ gesture: UIHoverGestureRecognizer) {
        hoverLookup?.cancel()
        underlines.forEach { $0.removeFromSuperview() }
        underlines.removeAll()
        guard gesture.state == .changed || gesture.state == .began, let lookup = grid.host?.resolvePaneLink else { return }
        let point = gesture.location(in: grid)
        let pos = cell(at: point)
        let size = cellSize
        hoverLookup = Task { [weak self, weak grid] in
            do { try await Task.sleep(for: .milliseconds(75)) } catch { return }
            guard let link = await lookup(pos.row, pos.col), !Task.isCancelled, let self, let grid,
                  TerminalLink.url(link.target) != nil else { return }
            for region in link.regions where (0..<grid.terminalDimensions.rows).contains(region.row)
                && region.start >= 0 && region.end >= region.start && region.end < grid.terminalDimensions.cols {
                let line = UIView(frame: CGRect(x: CGFloat(region.start) * size.width, y: CGFloat(region.row + 1) * size.height - 1,
                                                width: CGFloat(region.end - region.start + 1) * size.width, height: 1))
                line.isUserInteractionEnabled = false
                line.backgroundColor = grid.tintColor
                grid.addSubview(line)
                underlines.append(line)
            }
        }
    }

    @objc private func selectOrOpen(_ gesture: UILongPressGestureRecognizer) {
        let point = gesture.location(in: grid)
        if gesture.state == .began {
            if let request = actionableLink(at: point) {
                anchor = nil
                resolve(point, fallback: request.link, menu: true, explicit: request.isExplicit)
                return
            }
            if grid.host?.resolvePaneLink != nil { resolve(point, fallback: nil, menu: true) }
        } else if gesture.state == .changed, let anchor, Position.compare(anchor, cell(at: point)) != .equal {
            linkLookup?.cancel()
        }
        select(gesture, at: point)
    }

    private func select(_ gesture: UIGestureRecognizer, at point: CGPoint, origin: CGPoint? = nil) {
        var position = cell(at: point)
        if gesture === drag && agentDrag {
            position.row = min(position.row, grid.terminalDimensions.rows - 1)
        }
        switch gesture.state {
        case .began:
            _ = grid.becomeFirstResponder()
            self.origin = origin ?? point
            anchor = cell(at: self.origin)
            finished = nil
            drawnCopy = nil
            fallthrough
        case .changed:
            guard let anchor else { return }
            var first = anchor
            var last = position
            if Position.compare(last, first) == .before { swap(&first, &last) }
            last.col += 1
            grid.cancelPredictions()
            grid.setSelectionRange(start: first, end: last)
            grid.requestRedraw()
        case .ended:
            if anchor != nil && grid.hasActiveSelection {
                if agentPane { finished = (inViewport(self.origin), inViewport(point)) }
                if gesture === drag && agentDrag {
                    if let text = grid.getSelection(), !text.isEmpty {
                        UIPasteboard.general.string = text
                        copied(text)
                    }
                } else { grid.showStandardContextMenu(at: point) }
            }
            anchor = nil
        default: anchor = nil
        }
    }

    @objc private func pointerDrag(_ gesture: UIPanGestureRecognizer) {
        let current = gesture.location(in: grid)
        var point = current
        if gesture.state == .began {
            // Pan recognizes after a few points of movement. Preserve the cell
            // where the button actually went down, including small text selections.
            let translation = gesture.translation(in: grid)
            point = CGPoint(x: point.x - translation.x, y: point.y - translation.y)
            dragMode = grid.terminalInputStateSnapshot()?.mouseMode ?? .off
            agentDrag = dragMode != .off && !gesture.modifierFlags.contains(.alternate) && agentPane
        }
        guard dragMode != .off && !agentDrag else {
            select(gesture, at: current, origin: point)
            return
        }
        let release = gesture.state == .ended || gesture.state == .cancelled
        let motion = gesture.state == .changed
        if motion && !dragMode.sendButtonTracking() || release && !dragMode.sendButtonRelease() { return }
        report(inViewport(point), release: release, motion: motion, flags: gesture.modifierFlags)
    }

    private func inViewport(_ point: CGPoint) -> CGPoint {
        CGPoint(x: point.x - grid.bounds.minX, y: point.y - grid.bounds.minY)
    }

    private func report(_ location: CGPoint, release: Bool = false, motion: Bool = false, flags: UIKeyModifierFlags = []) {
        let size = cellSize
        let scale = grid.traitCollection.displayScale
        grid.sendMouseEvent(button: 0, release: release, motion: motion, shift: flags.contains(.shift),
                            meta: flags.contains(.alternate), control: flags.contains(.control),
                            col: max(0, min(grid.terminalDimensions.cols - 1, Int(location.x / size.width))),
                            row: max(0, min(grid.terminalDimensions.rows - 1, Int(location.y / size.height))),
                            pixelX: max(0, Int(location.x * scale)), pixelY: max(0, Int(location.y * scale)))
    }

    func leavePane() {
        linkLookup?.cancel()
        hoverLookup?.cancel()
        underlines.forEach { $0.removeFromSuperview() }
        underlines.removeAll()
        anchor = nil
        finished = nil
        drawnCopy = nil
        agentDrag = false
        historyLines = 0
        tracking = false
        interrupted = false
        local = false
        localOffset = 0
        localModel = nil
        localFrame = nil
        localCommittedTop = nil
        localOverscan.clear()
        motion = PaneScroll()
        band.leavePane()
    }

    /// The grid's size, font or colors changed.
    func appearanceChanged() {
        localOffset = 0
        localOverscan.invalidate()
        grid.host?.viewport?.presentScroll(0)
        band.forget()
    }

    /// Underlying terminal reset or replacement: cancel every active or
    /// coasting local/remote scroll so the replacement terminal starts cleanly.
    func terminalReset() {
        tracking = false
        interrupted = false
        historyLines = 0
        local = false
        localOffset = 0
        localModel = nil
        localFrame = nil
        localCommittedTop = nil
        localOverscan.invalidate()
        motion.cancel()
        grid.host?.viewport?.scrolling = false
        grid.host?.viewport?.presentScroll(0)
        band.terminalReset()
    }

    func cancelScroll() {
        tracking = false
        interrupted = false
        historyLines = 0
        local = false
        localOffset = 0
        localModel = nil
        localFrame = nil
        localCommittedTop = nil
        localOverscan.hide()
        motion.cancel()
        grid.host?.viewport?.scrolling = false
        grid.host?.viewport?.presentScroll(0)
        band.reset()
    }

    private func lift() {
        guard interrupted, let viewport = grid.host?.viewport else { return }
        interrupted = false
        end(velocity: 0, in: viewport, now: CACurrentMediaTime())
        present(in: viewport)
    }

    private func end(velocity: Double, in viewport: PaneViewport, now: Double) {
        if band.active {
            band.release(velocity: velocity, now: now)
        } else if let localModel {
            localModel.release(velocity: velocity, now: now)
            stepLocalModel(now: now, in: viewport)
        } else {
            if TerminalCore.bridge == nil { localOffset = 0 }
            motion.end(velocity: velocity, now: now, rowHeight: viewport.rowHeight, scale: grid.traitCollection.displayScale)
        }
    }

    /// The engine drew new content.
    func frameChanged() {
        localOverscan.markDirty()
        if local, let viewport = grid.host?.viewport {
            if localModel != nil {
                stepLocalModel(now: CACurrentMediaTime(), in: viewport)
                viewport.presentScroll(localOffset)
            } else if abs(localOffset) > 1e-4 {
                localOffset = 0
                localOverscan.hide()
                viewport.presentScroll(0)
            }
        }
        band.frameChanged()
    }

    func receive(_ position: TerminalScrollPosition?) {
        motion.receive(position)
        if let viewport = grid.host?.viewport { present(in: viewport) }
    }

    private func ensureLocalModel(now: Double, viewport: PaneViewport, dragging: Bool) -> (CoreLocalScroll, (rows: Int, total: Int, top: Int, linesTop: Int))? {
        guard let metrics = grid.host?.localScrollMetrics() else { return nil }
        if let existing = localModel {
            existing.sync(rows: metrics.rows, total: metrics.total,
                          availableStart: 0, availableEnd: metrics.total)
            return (existing, metrics)
        }
        guard let created = CoreLocalScroll(
            rows: metrics.rows,
            total: metrics.total,
            top: Double(metrics.top),
            rowHeight: viewport.rowHeight,
            scale: grid.traitCollection.displayScale,
            now: now,
            availableStart: 0,
            availableEnd: metrics.total,
            dragging: dragging
        ) else { return nil }
        localModel = created
        localCommittedTop = metrics.top
        return (created, metrics)
    }

    private func stepLocalModel(now: Double, in viewport: PaneViewport) {
        guard let localModel, let metrics = grid.host?.localScrollMetrics() else {
            localOffset = 0
            localOverscan.hide()
            return
        }
        localModel.sync(rows: metrics.rows, total: metrics.total,
                        availableStart: 0, availableEnd: metrics.total)
        guard let frame = localModel.frame(now: now) else {
            localOffset = 0
            localOverscan.hide()
            self.localModel = nil
            localFrame = nil
            return
        }
        localFrame = frame
        if localCommittedTop != frame.commitTop || metrics.top != frame.commitTop {
            grid.host?.scrollLocally(toRow: frame.commitTop)
            localCommittedTop = frame.commitTop
        }
        // Strictly materialize adjacent row pixels BEFORE translating canvas.
        // If adjacent pixels cannot be materialized, localOffset clamps to 0.
        localOffset = localOverscan.cover(
            offsetRows: frame.offsetRows,
            commitTop: frame.commitTop,
            rows: metrics.rows,
            linesTop: metrics.linesTop,
            total: metrics.total,
            in: viewport
        )
        if !frame.active && !tracking {
            self.localModel = nil
            localFrame = nil
            localOffset = 0
            localOverscan.hide()
        }
    }

    @objc private func remoteScroll(_ gesture: UIPanGestureRecognizer) {
        guard let viewport = grid.host?.viewport else { return }
        switch gesture.state {
        case .began:
            interrupted = false
            grid.host?.onScrollActivity()
            grid.cancelPredictions()
            tracking = true
            lastTranslation = 0
            directTouch = gesture.numberOfTouches > 0
            let point = gesture.location(in: grid)
            let cell = cell(at: CGPoint(x: point.x - grid.bounds.minX, y: point.y - grid.bounds.minY))
            let nextTarget: TerminalScrollTarget = gesture.numberOfTouches >= 2 ? .history :
                .wheel(column: cell.col, row: min(max(0, grid.terminalDimensions.rows - 1), cell.row))
            let nextLocal = grid.host?.scrollsLocally(nextTarget) == true
            if local != nextLocal || (target == .history) != (nextTarget == .history) {
                band.reset()
                motion.cancel()
                localModel = nil
                localFrame = nil
                localCommittedTop = nil
                localOffset = 0
                localOverscan.hide()
            }
            target = nextTarget
            local = nextLocal
            let now = CACurrentMediaTime()
            if band.active {
                band.touch(now: now)
            } else if local {
                if let (model, _) = ensureLocalModel(now: now, viewport: viewport, dragging: true) {
                    model.touch(now: now)
                } else {
                    motion.begin()
                }
            } else {
                motion.begin()
            }
            viewport.scrolling = true
            fallthrough
        case .changed, .ended:
            guard tracking else { return }
            let now = CACurrentMediaTime()
            // Resetting UIPanGestureRecognizer's translation also resets its
            // velocity estimate, including on the final touch sample.
            let translation = gesture.translation(in: viewport).y
            if translation != lastTranslation {
                grid.host?.onScrollActivity()
                carry?.move(now: now)
            }
            move(translation - lastTranslation, in: viewport, now: now)
            lastTranslation = translation
            if gesture.state == .ended {
                tracking = false
                // Trackpads already supply their own deceleration.
                let coast = directTouch && !UIAccessibility.isReduceMotionEnabled
                let speed = coast ? gesture.velocity(in: viewport).y / viewport.rowHeight : 0
                end(velocity: carry?.release(speed) ?? speed, in: viewport, now: now)
                carry = nil
            }
            present(in: viewport)
        default: grid.host?.cancelScroll()
        }
    }

    private func move(_ points: CGFloat, in viewport: PaneViewport, now: Double) {
        let excess = target == .history ? points : viewport.panVertically(points)
        guard excess != 0 else { return }
        if local {
            if let (model, _) = ensureLocalModel(now: now, viewport: viewport, dragging: tracking) {
                model.drag(excess / viewport.rowHeight, now: now)
                stepLocalModel(now: now, in: viewport)
                return
            }
            // Fallback before termglide VM finishes warming up: strict whole-row scroll,
            // zero speculative blank translation.
            let lines = motion.travel(excess / viewport.rowHeight, history: false, now: now)
            guard let ends = grid.host?.scrollLocally(lines) else { return }
            motion.clampBoundary(top: ends.top, bottom: ends.bottom, now: now)
            localOffset = 0
            localOverscan.hide()
            return
        }
        let state = grid.terminalInputStateSnapshot()
        let app = state?.isAlternateBuffer == true || (state?.mouseMode ?? .off) != Terminal.MouseMode.off
        if app || band.active {
            // A coast can cross the edge of a shared viewport.
            let speed = motion.velocity(now)
            guard band.drag(excess / viewport.rowHeight, now: now, rowHeight: viewport.rowHeight) else {
                historyLines += motion.travel(excess / viewport.rowHeight, history: false, now: now)
                return
            }
            motion.cancel()
            if !tracking { band.release(velocity: speed, now: now) }
        } else {
            historyLines += motion.travel(excess / viewport.rowHeight, history: true, now: now)
        }
    }

    private func present(in viewport: PaneViewport) {
        let localActive = localModel != nil && (tracking || localFrame?.active == true)
        viewport.scrolling = tracking || band.active || localActive || motion.active
        viewport.presentScroll(local ? localOffset : motion.offset)
        if band.active || localActive || motion.needsFrame || historyLines != 0 { clock.schedule() }
    }

    private func animateScroll() {
        guard let viewport = grid.host?.viewport, viewport.window?.windowScene?.activationState == .foregroundActive
        else { grid.host?.cancelScroll(); return }
        let now = clock.time
        if band.active || localModel != nil || motion.active {
            // Keep foreground scroll busy lease alive across flings and settles.
            grid.host?.onScrollActivity()
        }
        if localModel != nil {
            stepLocalModel(now: now, in: viewport)
        } else if motion.moving {
            let lines = motion.coast(now: now)
            move(lines * viewport.rowHeight, in: viewport, now: now)
        }
        motion.settle(now: now, rttMs: grid.host?.measuredLinkRTTMs)
        let lines = band.active ? band.frame(now: now) : historyLines
        historyLines = 0
        if lines != 0 { grid.host?.scrollHistory(lines, target: target) }
        present(in: viewport)
    }

    @objc private func pinch(_ gesture: UIPinchGestureRecognizer) {
        guard let host = grid.host else { return }
        if gesture.state == .began {
            host.cancelScroll()
            initialSize = host.appearance.fontSize
        }
        if gesture.state == .cancelled {
            host.appearance.fontSize = initialSize
            return
        }
        let size = min(48, max(8, (initialSize * gesture.scale).rounded()))
        if host.appearance.fontSize != size { host.appearance.fontSize = size }
        if gesture.state == .ended { host.onFontSizeChange(size) }
    }
}
#endif
