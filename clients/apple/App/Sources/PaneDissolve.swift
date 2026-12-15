import UIKit

/// All particles sample one frozen image. Core Animation composites the
/// transforms and opacity. No per-particle UIKit snapshots or per-frame layout.
@MainActor
final class PaneDissolve: UIView {
    private let snapshot: UIView
    private let sheet = UIView()
    private let pieces = CALayer()
    private let texture: CGImage?
    private let backing = UIView()
    private let veil = UIView()
    private let reduced: Bool
    private let compactPhone: Bool
    private var started: TimeInterval = 0
    private var step = 0
    private var done: (() -> Void)?
    private weak var underneath: UIView?
    private var clock: MotionClock?
    private var prepared = false
    private var tiles: [CGRect] = []
    private let duration: TimeInterval
    #if DEBUG
    private let manual = ProcessInfo.processInfo.arguments.contains("--closure-frames")
    #else
    private let manual = false
    #endif

    init(window: UIWindow, image: UIView, reduced: Bool, painted: Bool, groupedBackdrop: Bool = false) {
        let phone = !manual && window.traitCollection.userInterfaceIdiom == .phone
        self.compactPhone = phone
        // Capture only the already committed render tree, before changing the
        // destination. Bound texture size even on a full-screen external display.
        if !reduced && painted && !phone {
            let format = UIGraphicsImageRendererFormat()
            format.scale = min(window.traitCollection.displayScale, 2048 / max(window.bounds.width, window.bounds.height))
            format.opaque = true
            let renderer = UIGraphicsImageRenderer(bounds: window.bounds, format: format)
            var valid = false
            let frozen = renderer.image { _ in valid = window.drawHierarchy(in: window.bounds, afterScreenUpdates: false) }
            texture = valid ? frozen.cgImage : nil
        } else { texture = nil }
        self.snapshot = image
        self.reduced = reduced
        duration = reduced ? 0.16 : (phone ? 0.28 : 0.64)
        super.init(frame: window.bounds)
        underneath = window.rootViewController?.view
        backing.backgroundColor = groupedBackdrop ? .systemGroupedBackground : .systemBackground
        backing.frame = bounds
        window.insertSubview(backing, at: 0)
        if texture != nil {
            veil.frame = bounds
            veil.backgroundColor = groupedBackdrop ? .systemGroupedBackground : .secondarySystemBackground
            veil.isUserInteractionEnabled = false
            addSubview(veil)
        }
        sheet.frame = bounds
        sheet.layer.cornerCurve = .continuous
        sheet.clipsToBounds = true
        addSubview(sheet)
        image.frame = bounds
        sheet.addSubview(image)
        pieces.frame = bounds
        pieces.speed = 0
        pieces.isHidden = true
        sheet.layer.addSublayer(pieces)
        if texture != nil {
            let side = max(32, ceil(sqrt(bounds.width * bounds.height / 260)))
            for y in stride(from: CGFloat.zero, to: bounds.height, by: side) {
                for x in stride(from: CGFloat.zero, to: bounds.width, by: side) {
                    tiles.append(bounds.intersection(CGRect(x: x, y: y, width: side, height: side)))
                }
            }
        }
        accessibilityElementsHidden = !manual
    }

    required init?(coder: NSCoder) { fatalError("Use init(window:image:reduced:)") }

    func play(clock: MotionClock, completion: @escaping () -> Void) {
        self.clock = clock
        done = completion
        started = clock.now
        UIImpactFeedbackGenerator(style: .soft).impactOccurred(intensity: 0.6)
        UIAccessibility.post(notification: .announcement, argument: "Pane closed")
        drawFrame(0)
        clock.run(in: window) { [weak self] now in self?.tick(now) }
    }

    private func tick(_ now: TimeInterval) {
        if window?.bounds.size != bounds.size { finish(); return }
        if !prepared {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            // Amortize construction over the initial spring compression.
            let deadline = CACurrentMediaTime() + 0.003
            while let rect = tiles.popLast() {
                addFragment(at: rect)
                if CACurrentMediaTime() > deadline { break }
            }
            prepared = tiles.isEmpty
            CATransaction.commit()
            #if DEBUG
            if manual && prepared {
                clock?.stop()
                let button = UIButton(frame: CGRect(x: bounds.maxX - 64, y: bounds.maxY - 104, width: 54, height: 54))
                button.accessibilityIdentifier = "close.advance"
                button.addAction(UIAction { [weak self] _ in
                    guard let self else { return }
                    step += 1
                    drawFrame(Double(step) * duration / 5)
                }, for: .touchUpInside)
                addSubview(button)
                return
            }
            #endif
        }
        if !manual { drawFrame(now - started) }
    }

    // Break every line of type before revealing text behind the fragments.
    static func delay(height: CGFloat, noise: CGFloat) -> TimeInterval {
        0.105 + 0.05 * (1 - height) + 0.045 * noise
    }

    static func reveal(at elapsed: TimeInterval) -> CGFloat {
        let t = min(1, max(0, (elapsed - 0.245) / 0.19))
        return t * t * (3 - 2 * t)
    }

    private func addFragment(at rect: CGRect) {
        let fragment = CALayer()
        fragment.contents = texture
        fragment.contentsRect = CGRect(x: rect.minX / bounds.width, y: rect.minY / bounds.height,
                                       width: rect.width / bounds.width, height: rect.height / bounds.height)
        fragment.frame = rect
        pieces.addSublayer(fragment)
        let x = rect.midX / bounds.width - 0.5
        let y = rect.midY / bounds.height
        let noise = sin(rect.midX * 12.9898 + rect.midY * 78.233) * 43758.5453
        let seed = noise - floor(noise)
        let delay = Self.delay(height: y, noise: seed)
        let drift = CGAffineTransform(translationX: x * 115 + 52 * (seed - 0.5), y: -42 - 95 * seed)
            .rotated(by: (seed - 0.5) * 2.4).scaledBy(x: 0.04, y: 0.04)
        let transform = CABasicAnimation(keyPath: "transform")
        transform.fromValue = CATransform3DIdentity
        transform.toValue = CATransform3DMakeAffineTransform(drift)
        transform.timingFunction = CAMediaTimingFunction(name: .easeOut)
        let opacity = CABasicAnimation(keyPath: "opacity")
        opacity.fromValue = 1
        opacity.toValue = 0
        opacity.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        for animation in [transform, opacity] {
            animation.beginTime = delay
            animation.duration = 0.36 + 0.07 * seed
            animation.fillMode = .both
            animation.isRemovedOnCompletion = false
            fragment.add(animation, forKey: animation.keyPath)
        }
    }

    private func drawFrame(_ elapsed: TimeInterval) {
        guard elapsed < duration else { finish(); return }
        let t = max(0, elapsed)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        if reduced {
            let p = t / duration
            sheet.alpha = 1 - p * p * (3 - 2 * p)
            return
        }
        if compactPhone {
            let p = t / duration
            let ease = 1 - pow(1 - p, 3)
            let scale = 1 - 0.08 * ease
            sheet.transform = CGAffineTransform(translationX: 0, y: -10 * ease).scaledBy(x: scale, y: scale)
            sheet.layer.cornerRadius = 28 * ease
            sheet.alpha = 1 - pow(p, 1.5)
            // Keep UIKit geometry and safe areas fixed; scale only composited children.
            let base = 0.97 + 0.03 * ease
            underneath?.layer.sublayerTransform = CATransform3DMakeScale(base, base, 1)
            return
        }
        let spring = MotionSpring(start: 0, target: 1, velocity: 0, params: .critical).value(after: t)
        let scale = 1 - 0.08 * spring
        sheet.transform = CGAffineTransform(scaleX: scale, y: scale)
        sheet.layer.cornerRadius = 32 * spring
        let revealTime = texture == nil ? t : max(0, t - 0.245)
        veil.alpha = 1 - Self.reveal(at: t)
        let base = 0.94 + 0.06 * MotionSpring(start: 0, target: 1, velocity: 0).value(after: revealTime)
        underneath?.layer.sublayerTransform = CATransform3DMakeScale(base, base, 1)
        if prepared && t >= 0.105 && texture != nil {
            sheet.alpha = 1
            sheet.clipsToBounds = false
            snapshot.isHidden = true
            pieces.isHidden = false
            pieces.timeOffset = t
        } else {
            sheet.alpha = min(1, (duration - t) / 0.4)
        }
    }

    // Drop out of the hit-test path on touch-down so UIKit can dispatch
    // this very touch to the destination in the same window.
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        if manual, let button = subviews.last as? UIButton, button.frame.contains(point) { return button }
        if event?.type == .touches { finish(); return nil }
        return super.hitTest(point, with: event)
    }

    func finish() {
        guard let completion = done else { return }
        done = nil
        clock?.stop()
        backing.removeFromSuperview()
        underneath?.layer.sublayerTransform = CATransform3DIdentity
        removeFromSuperview()
        completion()
    }
}
