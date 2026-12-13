#if canImport(UIKit)
import SwiftTerm
import UIKit

@MainActor
final class TerminalGestures: NSObject, UIGestureRecognizerDelegate {
    private unowned let grid: TerminalGridView
    private let hold = UILongPressGestureRecognizer()
    private let drag = UIPanGestureRecognizer()
    private let scroll = UIPanGestureRecognizer()
    private let primaryTap = UITapGestureRecognizer()
    private var focusOnly = false
    private var linkLookup: Task<Void, Never>?
    private var hoverLookup: Task<Void, Never>?
    private var underlines: [UIView] = []
    private var anchor: Position?
    private var dragMode = Terminal.MouseMode.off
    private var momentum: Task<Void, Never>?
    private var initialSize = 14.0

    init(grid: TerminalGridView) {
        self.grid = grid
        super.init()
        let systemGestures = grid.gestureRecognizers ?? []
        let zoom = UIPinchGestureRecognizer(target: self, action: #selector(pinch(_:)))
        // A mostly blank repaint may cover only a few columns of the pane.
        let surface: UIView = grid.host?.viewport ?? grid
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
        scroll.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
        scroll.allowedScrollTypesMask = .all
        for (recognizer, action) in [(hold as UIGestureRecognizer, #selector(selectOrOpen(_:))),
                                     (drag, #selector(pointerDrag(_:))), (scroll, #selector(remoteScroll(_:)))] {
            recognizer.delegate = self
            recognizer.addTarget(self, action: action)
            grid.addGestureRecognizer(recognizer)
        }
        for recognizer in systemGestures where recognizer is UILongPressGestureRecognizer {
            recognizer.require(toFail: hold)
        }
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
        // SwiftTerm adds mouse-mode recognizers dynamically. Claim only the gesture
        // assigned here. Once our recognizer declines, the engine handles it normally.
        (gestureRecognizer === drag || gestureRecognizer === scroll) && other is UIPanGestureRecognizer
            && other !== drag && other !== scroll
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        momentum?.cancel()
        if gestureRecognizer === primaryTap {
            // SwiftTerm forwards even an unfocused tap to a mouse-tracking
            // application. Win its single-tap dependency before it can click.
            let pointer = touch.type == .indirectPointer
            focusOnly = !pointer && !grid.isFirstResponder
            if pointer, grid.terminalInputStateSnapshot()?.mouseMode != Terminal.MouseMode.off {
                return gestureRecognizer.modifierFlags.contains(.command)
            }
        }
        return true
    }

    private func actionableLink(at point: CGPoint) -> TerminalLinkRequest? {
        guard let request = grid.linkRequest(at: point), TerminalLink.url(request.link) != nil else { return nil }
        return request
    }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        if gestureRecognizer === primaryTap {
            return focusOnly || actionableLink(at: primaryTap.location(in: grid)) != nil
        }
        if gestureRecognizer === scroll {
            momentum?.cancel()
            guard grid.host?.session.prefersSemanticKeys == true else { return false }
            if let viewport = grid.host?.viewport {
                let delta = scroll.velocity(in: grid)
                if abs(delta.x) > abs(delta.y) && viewport.pansHorizontally { return false }
                if scroll.numberOfTouches < 2 && viewport.pansVertically { return false }
            }
            // Reporting applications own the wheel; two-finger touch still browses history.
            return scroll.numberOfTouches >= 2 || grid.terminalInputStateSnapshot()?.mouseMode == Terminal.MouseMode.off
        }
        if gestureRecognizer === hold {
            return grid.terminalInputStateSnapshot()?.mouseMode == Terminal.MouseMode.off
                || actionableLink(at: hold.location(in: grid)) != nil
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

    @objc private func activateTap(_ gesture: UITapGestureRecognizer) {
        grid.focusFromTap()
        guard !focusOnly else { return }
        let point = gesture.location(in: grid)
        guard let request = grid.linkRequest(at: point) else { return }
        resolve(point, fallback: request.link, menu: false, explicit: request.isExplicit)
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
        linkLookup = Task { [weak grid] in
            let remote = await lookup?(position.row, position.col)
            guard !Task.isCancelled, let grid, grid.window != nil,
                  let target = remote?.target ?? fallback, let url = TerminalLink.url(target) else { return }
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

    private func select(_ gesture: UIGestureRecognizer, at point: CGPoint) {
        let position = cell(at: point)
        switch gesture.state {
        case .began:
            _ = grid.becomeFirstResponder()
            anchor = position
            fallthrough
        case .changed:
            guard let anchor else { return }
            var first = anchor
            var last = position
            if Position.compare(last, first) == .before { swap(&first, &last) }
            last.col += 1
            grid.setSelectionRange(start: first, end: last)
            grid.requestRedraw()
        case .ended:
            if anchor != nil && grid.hasActiveSelection { grid.showStandardContextMenu(at: point) }
            anchor = nil
        default: anchor = nil
        }
    }

    @objc private func pointerDrag(_ gesture: UIPanGestureRecognizer) {
        var point = gesture.location(in: grid)
        if gesture.state == .began {
            // Pan recognizes after a few points of movement. Preserve the cell
            // where the button actually went down, including small text selections.
            let translation = gesture.translation(in: grid)
            point = CGPoint(x: point.x - translation.x, y: point.y - translation.y)
            dragMode = grid.terminalInputStateSnapshot()?.mouseMode ?? .off
        }
        guard dragMode != .off else {
            select(gesture, at: point)
            return
        }
        let release = gesture.state == .ended || gesture.state == .cancelled
        let motion = gesture.state == .changed
        if motion && !dragMode.sendButtonTracking() || release && !dragMode.sendButtonRelease() { return }
        let size = cellSize
        let location = CGPoint(x: point.x - grid.bounds.minX, y: point.y - grid.bounds.minY)
        let scale = grid.traitCollection.displayScale
        grid.sendMouseEvent(button: 0, release: release, motion: motion, shift: gesture.modifierFlags.contains(.shift),
                            meta: gesture.modifierFlags.contains(.alternate), control: gesture.modifierFlags.contains(.control),
                            col: max(0, min(grid.terminalDimensions.cols - 1, Int(location.x / size.width))),
                            row: max(0, min(grid.terminalDimensions.rows - 1, Int(location.y / size.height))),
                            pixelX: max(0, Int(location.x * scale)), pixelY: max(0, Int(location.y * scale)))
    }

    @objc private func remoteScroll(_ gesture: UIPanGestureRecognizer) {
        let height = cellSize.height
        if gesture.state == .ended {
            var drift = ScrollMomentum(linesPerSecond: gesture.velocity(in: grid).y / height)
            momentum = Task { [weak grid] in
                var last = CACurrentMediaTime()
                while !Task.isCancelled, grid?.window != nil, drift.moving {
                    do { try await Task.sleep(for: .milliseconds(32)) } catch { return }
                    let now = CACurrentMediaTime()
                    let lines = drift.advance(seconds: now - last)
                    if lines != 0 { grid?.host?.scrollHistory(lines) }
                    last = now
                }
            }
            return
        }
        guard gesture.state == .began || gesture.state == .changed else { return }
        let distance = gesture.translation(in: grid).y
        let lines = Int(distance / height)
        if lines != 0 {
            grid.host?.scrollHistory(lines)
            gesture.setTranslation(CGPoint(x: 0, y: distance - CGFloat(lines) * height), in: grid)
        }
    }

    @objc private func pinch(_ gesture: UIPinchGestureRecognizer) {
        guard let host = grid.host else { return }
        if gesture.state == .began { initialSize = host.appearance.fontSize }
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


import Foundation

/// Integrate velocity rather than counting display frames. Keep fractional
/// lines so slow swipes and high refresh rates produce the same result.
struct ScrollMomentum {
    private var velocity: Double
    private var remainder = 0.0
    var moving: Bool { abs(velocity) >= 5 }

    init(linesPerSecond: Double) {
        velocity = max(-150, min(150, linesPerSecond))
    }

    mutating func advance(seconds: Double) -> Int {
        guard moving, seconds > 0, seconds < 0.25 else { velocity = 0; return 0 }
        let next = velocity * exp(-5 * seconds)
        remainder += (velocity - next) / 5
        velocity = next
        let lines = Int(remainder)
        remainder -= Double(lines)
        return lines
    }
}
