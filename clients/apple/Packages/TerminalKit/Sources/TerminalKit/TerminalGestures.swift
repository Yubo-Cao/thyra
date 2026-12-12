#if canImport(UIKit)
import SwiftTerm
import UIKit

@MainActor
final class TerminalGestures: NSObject, UIGestureRecognizerDelegate {
    private unowned let grid: TerminalGridView
    private let hold = UILongPressGestureRecognizer()
    private let drag = UIPanGestureRecognizer()
    private let scroll = UIPanGestureRecognizer()
    private var anchor: Position?
    private var dragMode = Terminal.MouseMode.off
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
        hold.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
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

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        if gestureRecognizer === scroll {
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
                || grid.linkRequest(at: hold.location(in: grid)) != nil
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

    @objc private func selectOrOpen(_ gesture: UILongPressGestureRecognizer) {
        let point = gesture.location(in: grid)
        if gesture.state == .began, let request = grid.linkRequest(at: point) {
            anchor = nil
            grid.host?.openLink(request.link)
            return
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
            if anchor != nil { grid.showStandardContextMenu(at: point) }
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
        guard gesture.state == .began || gesture.state == .changed else { return }
        let height = cellSize.height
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
