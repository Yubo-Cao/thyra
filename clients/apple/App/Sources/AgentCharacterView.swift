import SwiftUI

/// Draws one agent's creature in layers and hands its moves to the render
/// server: the app does no work per frame. The parts, moods and timing are
/// those of the web's AgentCharacter.
final class AgentCharacterView: UIView {
    struct Look: Equatable {
        let brand: PaneBrand
        let dark: Bool
        let side: CGFloat
        let scale: CGFloat
    }

    enum Part: CaseIterable {
        case move, pose, prop
        case leftLeg, rightLeg, evenLegs, torso, eyes, mouth, leftArm, rightArm
        case blossom, face, chevron, dash
        case cube, cubeTurn, pointer, click
    }

    private var look: Look?
    private var mood = AgentMood.still
    private var paneID = ""
    private var moves = false
    /// A finish or a failure seen to happen, which plays once.
    private var arrived = false
    private(set) var parts: [Part: CALayer] = [:]

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        // The system drops a background app's animations.
        for name in [UIApplication.willEnterForegroundNotification, .NSProcessInfoPowerStateDidChange] {
            NotificationCenter.default.addObserver(self, selector: #selector(refresh), name: name, object: nil)
        }
    }

    required init?(coder: NSCoder) { nil }

    func show(_ look: Look, mood: AgentMood, id: String, moves: Bool) {
        let redraw = look != self.look || mood != self.mood
        guard redraw || id != paneID || moves != self.moves else { return }
        arrived = self.look != nil && id == paneID && mood != self.mood && self.mood != .still
        (self.look, self.mood, self.moves, paneID) = (look, mood, moves, id)
        if redraw { draw(look) }
        animate()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        // Coming back on screen is not finishing again.
        if window == nil { arrived = false }
        animate()
    }

    /// Low Power Mode is reported from any thread.
    @objc nonisolated private func refresh() {
        Task { @MainActor [weak self] in
            self?.arrived = false
            self?.animate()
        }
    }

    private func animate() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        parts.values.forEach { $0.removeAllAnimations() }
        let fallen = AgentPlay.fallen(look?.brand, mood)
        parts[.pose]?.transform = fallen.transform(in: bounds.width)
        guard window != nil, moves, !ProcessInfo.processInfo.isLowPowerModeEnabled, let look else { return }
        let now = CACurrentMediaTime()
        for (part, play) in AgentPlay.cast(look.brand, mood, arrived: arrived) {
            guard let layer = parts[part] else { continue }
            // Its keyframes end in the fallen pose, so they start from none.
            if play.once, part == .pose { layer.transform = CATransform3DIdentity }
            for animation in play.animations(side: look.side, rest: part == .pose ? fallen : .rest,
                                             now: now + AgentPlay.offset(paneID)) {
                layer.add(animation, forKey: animation.keyPath)
            }
        }
    }
}

// MARK: - Art

extension AgentCharacterView {
    private func draw(_ look: Look) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        layer.sublayers?.forEach { $0.removeFromSuperlayer() }
        parts = [:]
        let move = add(.move, to: layer), pose = add(.pose, to: move)
        switch look.brand {
        case .claude: drawClaude(in: pose)
        case .codex: drawCodex(in: pose)
        case .cursor: drawCursor(in: pose)
        default: pose.contents = Self.image(look)
        }
        drawProp()
    }

    /// A part the size of the whole icon, turning about its own pivot.
    @discardableResult
    private func add(_ part: Part?, to parent: CALayer, pivot: CGPoint = CGPoint(x: 0.5, y: 0.5),
                     layer: CALayer = CALayer()) -> CALayer {
        let side = look?.side ?? 0
        layer.bounds = CGRect(x: 0, y: 0, width: side, height: side)
        layer.anchorPoint = pivot
        layer.position = CGPoint(x: side * pivot.x, y: side * pivot.y)
        layer.contentsScale = look?.scale ?? 1
        // Tilted images and cube faces would show stairs along their edges.
        layer.allowsEdgeAntialiasing = true
        parent.addSublayer(layer)
        if let part { parts[part] = layer }
        return layer
    }

    @discardableResult
    private func shape(_ part: Part?, to parent: CALayer, box: CGFloat = 24, pivot: CGPoint = CGPoint(x: 0.5, y: 0.5),
                       fill: UIColor? = nil, stroke: UIColor? = nil, width: CGFloat = 0,
                       _ outline: (inout Path) -> Void) -> CALayer {
        let unit = (look?.side ?? 0) / box
        var path = Path()
        outline(&path)
        let layer = CAShapeLayer()
        layer.path = path.applying(CGAffineTransform(scaleX: unit, y: unit)).cgPath
        layer.fillColor = fill?.cgColor
        layer.strokeColor = stroke?.cgColor
        layer.lineWidth = width * unit
        layer.lineCap = .round
        layer.lineJoin = .round
        return add(part, to: parent, pivot: pivot, layer: layer)
    }

    /// The critter on its pixel grid, where 1.5 units are one of 16 pixels.
    private func drawClaude(in pose: CALayer) {
        let skin = UIColor(red: 0.851, green: 0.467, blue: 0.341, alpha: 1)
        let ink = UIColor(red: 0.141, green: 0.075, blue: 0.051, alpha: 1)
        func pixels(_ part: Part?, _ parent: CALayer, _ color: UIColor, pivot: CGPoint = CGPoint(x: 0.5, y: 0.5),
                    _ rects: CGRect...) {
            shape(part, to: parent, pivot: pivot, fill: color) { path in rects.forEach { path.addRect($0) } }
        }
        pixels(.leftLeg, pose, skin, CGRect(x: 4.5, y: 15, width: 1.5, height: 4.5))
        pixels(.rightLeg, pose, skin, CGRect(x: 15, y: 15, width: 1.5, height: 4.5))
        pixels(.evenLegs, pose, skin, CGRect(x: 7.5, y: 15, width: 1.5, height: 4.5),
               CGRect(x: 18, y: 15, width: 1.5, height: 4.5))
        let torso = add(.torso, to: pose)
        pixels(.leftArm, torso, skin, CGRect(x: 0, y: 10.5, width: 4.5, height: 3))
        pixels(.rightArm, torso, skin, CGRect(x: 19.5, y: 10.5, width: 4.5, height: 3))
        pixels(nil, torso, skin, CGRect(x: 3, y: 4.5, width: 18, height: 12))
        pixels(.eyes, torso, ink, pivot: CGPoint(x: 0.5, y: 0.375), CGRect(x: 6, y: 7.5, width: 1.5, height: 3),
               CGRect(x: 16.5, y: 7.5, width: 1.5, height: 3))
        pixels(.mouth, torso, ink, CGRect(x: 10.5, y: 10.5, width: 3, height: 3))
        parts[.mouth]?.opacity = 0
        if mood == .error { parts[.eyes]?.transform = CATransform3DMakeScale(1, 0.3, 1) }
    }

    /// The blossom, whose >_ is its face.
    private func drawCodex(in pose: CALayer) {
        add(.blossom, to: pose).contents = Self.image(look, named: "agent-codex-blossom")
        let face = add(.face, to: pose)
        shape(.chevron, to: face, box: 19.2, pivot: CGPoint(x: 0.32, y: 0.505), stroke: .white, width: 1.6) {
            $0.addLines([CGPoint(x: 5.5, y: 7.1), CGPoint(x: 7, y: 9.7), CGPoint(x: 5.5, y: 12.2)])
        }
        shape(.dash, to: face, box: 19.2, pivot: CGPoint(x: 0.622, y: 0.635), stroke: .white, width: 1.6) {
            $0.addLines([CGPoint(x: 10.2, y: 12.2), CGPoint(x: 13.7, y: 12.2)])
        }
        if mood == .error { parts[.chevron]?.transform = CATransform3DMakeScale(1, 0.3, 1) }
    }

    /// The logo is a cube drawn only from outside, two of its faces cut to half.
    /// The notch they leave is an arrow, which steps out as a pointer.
    private func drawCursor(in pose: CALayer) {
        guard let look else { return }
        let traits = UITraitCollection(userInterfaceStyle: look.dark ? .dark : .light)
        let ink = UIColor.label.resolvedColor(with: traits)
        let cube = add(.cube, to: pose)
        // It turns about an axis 30 degrees off the vertical.
        let axis = add(nil, to: cube, layer: CATransformLayer())
        axis.transform = CATransform3DMakeRotation(-.pi / 6, 0, 0, 1)
        let turn = add(.cubeTurn, to: axis, layer: CATransformLayer())
        let body = add(nil, to: turn, layer: CATransformLayer())
        var corner = CATransform3DMakeRotation(.pi / 6, 0, 0, 1)
        corner = CATransform3DRotate(corner, -35.26 * .pi / 180, 1, 0, 0)
        body.transform = CATransform3DRotate(corner, .pi / 4, 0, 1, 0)

        // Ten pixels of sixteen a side. Where two faces meet they reach past
        // their edge, so that no seam shows between them.
        let whole: [(Double, Double)] = [(-4.8, -5.3), (4.8, -5.3), (5.3, -4.8), (5.3, 4.8),
                                         (4.8, 5.3), (-4.8, 5.3), (-5.3, 4.8), (-5.3, -4.8)]
        let left = [(-5, -5), (5, -5), (5, 5), (4.8, 5.3), (-4.8, 5.3), (-5.3, 4.8), (-5.3, -4.8)]
        let right = [(5, -5), (5.3, -4.8), (5.3, 4.8), (4.8, 5.3), (-4.8, 5.3), (-5, 5)]
        let top = [(-5, -5), (-4.8, -5.3), (4.8, -5.3), (5.3, -4.8), (5.3, 4.8), (5, 5)]
        let faces: [(outline: [(Double, Double)], angle: Double, x: CGFloat, y: CGFloat)] = [
            (left, -.pi / 2, 0, 1), (right, 0, 0, 1), (top, .pi / 2, 1, 0),
            (whole, .pi / 2, 0, 1), (whole, .pi, 0, 1), (whole, -.pi / 2, 1, 0),
        ]
        for face in faces {
            let layer = shape(nil, to: body, box: 16, fill: ink) {
                $0.addLines(face.outline.map { CGPoint(x: 8 + $0.0, y: 8 + $0.1) })
                $0.closeSubpath()
            }
            layer.isDoubleSided = false
            layer.transform = CATransform3DTranslate(CATransform3DMakeRotation(face.angle, face.x, face.y, 0),
                                                     0, 0, look.side * 5 / 16)
        }

        if mood == .working || mood == .blocked {
            let pointer = add(.pointer, to: pose)
            pointer.opacity = 0
            let accent = UIColor(Color.terminalAccent).resolvedColor(with: traits)
            shape(.click, to: pointer, pivot: CGPoint(x: 0.9375, y: 0.25), stroke: accent, width: 1.8) {
                $0.addEllipse(in: CGRect(x: 17.5, y: 1, width: 10, height: 10))
            }
            parts[.click]?.opacity = 0
            shape(nil, to: pointer, fill: ink) {
                $0.addLines([(1.5, 6), (22.5, 6), (12, 24), (12, 12)].map { CGPoint(x: $0.0, y: $0.1) })
                $0.closeSubpath()
            }
        }
        if mood == .error { pose.opacity = 0.55 }
    }

    /// What floats above the shoulder in some moods.
    private func drawProp() {
        guard let look else { return }
        let traits = UITraitCollection(userInterfaceStyle: look.dark ? .dark : .light)
        func color(_ color: UIColor) -> UIColor { color.resolvedColor(with: traits) }
        var strokes: [[CGPoint]] = []
        var ink = UIColor.clear, width: CGFloat = 1.7
        switch mood {
        case .background:
            ink = color(.label)
            strokes = [[CGPoint(x: 18.5, y: 0), CGPoint(x: 23, y: 0), CGPoint(x: 18.5, y: 5), CGPoint(x: 23, y: 5)]]
        case .blocked:
            (ink, width) = (color(.systemRed), 2.6)
            strokes = [[CGPoint(x: 22, y: -1), CGPoint(x: 22, y: 3)], [CGPoint(x: 22, y: 6.4), CGPoint(x: 22, y: 6.5)]]
        case .done:
            ink = color(.systemYellow)
            strokes = [((2, -1), (2, 3)), ((0, 1), (4, 1)), ((22, -2), (22, 2)), ((20, 0), (24, 0)),
                       ((12, -4), (12, -1)), ((-2, 9), (1, 9)), ((23, 9), (26, 9))]
                .map { [CGPoint(x: $0.0.0, y: $0.0.1), CGPoint(x: $0.1.0, y: $0.1.1)] }
        default: return
        }
        func outline(_ path: inout Path) { strokes.forEach { path.addLines($0) } }
        let prop = add(.prop, to: layer, pivot: CGPoint(x: 0.5, y: mood == .done ? 0.4 : 0.5))
        if mood == .done {
            prop.opacity = 0
        } else {
            // A halo in the row's tone keeps the mark legible over the icon.
            shape(nil, to: prop, stroke: color(.systemBackground), width: width + 2.6, outline)
        }
        shape(nil, to: prop, stroke: ink, width: width, outline)
    }

    /// A static mark drawn once per look, for the brands without parts.
    private static let images = NSCache<NSString, CGImage>()

    private static func image(_ look: Look?, named name: String? = nil) -> CGImage? {
        guard let look else { return nil }
        let key = "\(name ?? look.brand.rawValue) \(look.dark) \(look.side) \(look.scale)" as NSString
        if let image = images.object(forKey: key) { return image }
        let mark = Group {
            if let name { Image(name).resizable().scaledToFit() } else { AgentMark(brand: look.brand) }
        }
        .frame(width: look.side, height: look.side)
        .environment(\.colorScheme, look.dark ? .dark : .light)
        let renderer = ImageRenderer(content: mark)
        renderer.scale = look.scale
        guard let image = renderer.cgImage else { return nil }
        images.setObject(image, forKey: key)
        return image
    }
}
