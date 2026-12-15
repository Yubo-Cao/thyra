import UIKit
import Testing
import ThyraKit
@testable import Thyra

@Test func lockLeavesVerticalHistoryAndFontZoomAlone() {
    #expect(NavigationMotion.lock(fingers: 2, dx: 3, dy: 4, contraction: 0) == .pending)
    for count in [2, 3] {
        #expect(NavigationMotion.lock(fingers: count, dx: -10, dy: 6, contraction: 1) == .route(.sessions))
        #expect(NavigationMotion.lock(fingers: count, dx: -10, dy: 9, contraction: 0) == .yield)
    }
    #expect(NavigationMotion.lock(fingers: 2, dx: 0, dy: -9, contraction: 1) == .yield)
    #expect(NavigationMotion.lock(fingers: 2, dx: 10, dy: 1, contraction: 8) == .yield)
    #expect(NavigationMotion.lock(fingers: 1, dx: 30, dy: 0, contraction: 0) == .yield)
    #expect(NavigationMotion.lock(fingers: 4, dx: 4, dy: -17, contraction: 2) == .route(.overview))
    #expect(NavigationMotion.lock(fingers: 4, dx: 1, dy: -7, contraction: 10) == .route(.home))
}

@Test func springProjectionInterruptionAndCancellation() {
    var motion = NavigationMotion()
    #expect(motion.progress(-90, extent: 300) == -0.3)
    #expect(motion.destination(at: -0.35, velocity: 0, cancelled: false) == 0)
    #expect(motion.destination(at: -0.36, velocity: 0, cancelled: false) == -1)
    #expect(motion.destination(at: 0.1, velocity: 2, cancelled: false) == 1)
    #expect(motion.destination(at: 0.55, velocity: -2, cancelled: false) == 0)
    #expect(motion.destination(at: -0.9, velocity: -4, cancelled: true) == 0)
    motion.start = 0.75
    #expect(motion.progress(0, extent: 400) == 0.75)
    #expect(motion.progress(-200, extent: 400) == 0.25)
    motion.minimum = 0
    let edge = motion.progress(-900, extent: 400)
    #expect(edge < 0 && edge > -0.14)
    #expect(motion.destination(at: edge, velocity: -5, cancelled: false) == 0)
}

@Test func contactSettlingAndScrollOwnership() {
    var intent = NavigationMotion.Intent()
    intent.began(count: 2, at: 1)
    #expect(intent.move(count: 2, at: 1.02, dx: 0, dy: -10, contraction: 0) == .pending)
    intent.began(count: 3, at: 1.03)
    #expect(intent.move(count: 3, at: 1.04, dx: 0, dy: -2, contraction: 0) == .pending)
    #expect(intent.move(count: 3, at: 1.05, dx: 3, dy: -12, contraction: 1) == .route(.overview))
    #expect(intent.move(count: 3, at: 1.06, dx: 0, dy: 10, contraction: 30) == .route(.overview))

    intent = .init()
    intent.began(count: 2, at: 0)
    #expect(intent.move(count: 2, at: 0.05, dx: 0, dy: -11, contraction: 1) == .yield)
    intent.began(count: 3, at: 0.06)
    #expect(intent.move(count: 3, at: 0.07, dx: 0, dy: -40, contraction: 20) == .yield)
    #expect(NavigationMotion.lock(fingers: 3, dx: 1, dy: -6, contraction: 10) == .route(.home))
    #expect(NavigationMotion.lock(fingers: 3, dx: 1, dy: 16, contraction: 1, reversing: .overview) == .route(.overview))
    #expect(NavigationMotion.lock(fingers: 3, dx: 1, dy: 0, contraction: -11, reversing: .home) == .route(.home))
}

@Test func closingSpringReturnsToItsOwnOriginOnCancel() {
    let motion = NavigationMotion(start: 1, origin: 1, minimum: 0)
    #expect(motion.destination(at: 0.1, velocity: -5, cancelled: true) == 1)
    #expect(motion.destination(at: 0.7, velocity: -2, cancelled: false) == 0)
    #expect(motion.destination(at: 0.7, velocity: 0, cancelled: false) == 1)
}

@Test func zoomMapsTheWholePaneAndClipsAtTheTopLeadingCorner() {
    let pane = CGRect(x: 330, y: 98, width: 800, height: 1100)
    let card = CGRect(x: 20, y: 152, width: 240, height: 190)
    let zoom = ZoomGeometry(pane: pane, card: card)
    #expect(zoom.frame(at: 0) == pane)
    #expect(zoom.frame(at: 1) == card)
    #expect(zoom.frame(at: 0.5) == CGRect(x: 175, y: 125, width: 520, height: 645))
    #expect(ZoomGeometry.fill(pane.size, in: pane) == pane)
    #expect(ZoomGeometry.fill(pane.size, in: card) == CGRect(x: 20, y: 152, width: 240, height: 330))
    let landscape = ZoomGeometry.fill(CGSize(width: 1200, height: 600), in: card)
    #expect(landscape.minY == card.minY && landscape.minX == card.minX && landscape.height == card.height)
    let extra = zoom.frame(at: 1.12)
    #expect(extra.width > 0 && extra.width < card.width && extra.midY < card.midY)
}

@Test func interruptedSpringCatchesTheDisplayedFrame() {
    let first = MotionSpring(start: 0.21, target: 1, velocity: 1.5)
    let value = first.value(after: 0.06)
    let caught = NavigationMotion(start: value, minimum: 0)
    let reversed = MotionSpring(start: caught.progress(0, extent: 200), target: 0, velocity: -1)
    #expect(value > 0.21 && value < 1)
    #expect(abs(reversed.value(after: 0) - value) < 0.00001)
    #expect(abs(reversed.value(after: 0.42)) < 0.003)
    let overshoot = NavigationMotion(start: 1.07, minimum: 0)
    #expect(abs(overshoot.progress(0, extent: 200) - 1.07) < 0.00001)
}

@MainActor @Test func zoomLiftsHomeCardsAndReturnsBorrowedPhoneFacesOnCancel() throws {
    let model = layoutFixture()
    let server = try #require(model.settings.value.servers.first)
    model.installSamples(on: server, arguments: ["--home"])
    let item = try #require(model.destinations.first)
    let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = UIWindow(windowScene: scene)
    let controller = UIViewController()
    window.rootViewController = controller
    window.isHidden = false
    defer { window.isHidden = true }
    let pane = UIView(frame: CGRect(x: 0, y: 80, width: 330, height: 500))
    controller.view.addSubview(pane)
    model.navigation.placeholder = pane
    let card = PreviewSlot(frame: CGRect(x: 12, y: 140, width: 140, height: 160))
    let home = PreviewSlot(frame: card.frame)
    let overviewFace = UIView(frame: pane.bounds)
    let homeFace = UIView(frame: pane.bounds)
    controller.view.addSubview(card)
    controller.view.addSubview(home)
    model.navigation.register(card, id: item.id, route: .overview)
    model.navigation.register(home, id: item.id, route: .home)
    card.mount(overviewFace)
    let selection = model.selected
    for hasFace in [true, false] {
        if hasFace { home.mount(homeFace) } else { homeFace.removeFromSuperview() }
        model.navigation.zoom(item)
        #expect(model.switching && !model.showTerminal && selection == model.selected)
        #expect(home.content == nil)
        #expect((card.content === overviewFace) == hasFace)
        let moving = hasFace ? homeFace : overviewFace
        if !UIAccessibility.isReduceMotionEnabled {
            #expect(moving.superview?.superview?.alpha == (hasFace ? 1 : 0))
        }
        model.navigation.cancelSurface()
        #expect((home.content === homeFace) == hasFace)
        #expect(card.content === overviewFace)
        #expect(!model.switching && !model.showTerminal && selection == model.selected)
    }
}

@MainActor @Test func landscapeCardsKeepThePromptAndLeadingColumns() {
    let pane = UIView(frame: CGRect(x: 0, y: 0, width: 1376, height: 950))
    let slot = PreviewSlot(frame: CGRect(x: 0, y: 0, width: 300, height: 300 * pane.bounds.height / pane.bounds.width))
    slot.mount(pane)
    slot.layoutIfNeeded()
    let visible = slot.convert(slot.bounds, to: pane)
    #expect(abs(visible.minX) < 0.01 && abs(visible.minY) < 0.01)
    // Account for pixel rounding at the card edge. The last cell of the
    // last row must be inside the clip, as well as the first cell.
    #expect(visible.contains(CGPoint(x: 1376 - 4, y: 950 - 8)))
    let output = (1...55).map(String.init).joined(separator: "\n") + "\n$ "
    let rows = PreviewImage.rows(output, height: 950, lineHeight: 17)
    #expect(rows.count == 55 && rows.first == "2" && rows.last == "$ ")
    let padded = "line 1\n$ \n   \n\n\t\n"
    let trimmed = PreviewImage.rows(padded, height: 950, lineHeight: 17)
    #expect(trimmed.map(String.init) == ["line 1", "$ "])
}

@MainActor @Test func ipadPreviewCanvasFollowsWindowOrientationAndSnapshotFreshness() {
    let model = layoutFixture()
    model.paneSize = .zero
    model.layout = WindowLayout(width: 1194, height: 834, horizontal: .regular, vertical: .regular, phone: false)
    let cold = model.previewCanvasSize
    #expect(cold.width > cold.height)
    #expect(abs(cold.width - 1194) < 1)
    #expect(cold.height > 600 && cold.height < 834)
    #expect(model.paneAspect > 1.2)

    // Rotate to iPad portrait while paneSize still holds the old landscape measurement.
    model.paneSize = CGSize(width: 1194, height: 740)
    model.layout = WindowLayout(width: 834, height: 1194, horizontal: .regular, vertical: .regular, phone: false)
    let rotated = model.previewCanvasSize
    #expect(rotated.height > rotated.width)
    #expect(model.paneAspect < 1)

    // Live snapshots stay fresh until newer pane activity arrives or the pane changes.
    let cache = PreviewCache()
    let id = UUID()
    let t0 = Date(timeIntervalSince1970: 1_700_000_000)
    var pane = ThyraWorkspaceModel.Pane(id: "p1", title: "Shell", focused: true)
    pane.lastActivity = t0
    cache.store(UIView(), for: id, paneID: "p1", capturedAt: t0, route: .overview)
    #expect(cache.isFresh(id, pane: pane, route: .overview, selected: nil))

    var newer = pane
    newer.lastActivity = t0.addingTimeInterval(5)
    #expect(!cache.isFresh(id, pane: newer, route: .overview, selected: nil))
    #expect(cache.isFresh(id, pane: newer, route: .overview, selected: id))

    var switched = pane
    switched.paneID = "p2"
    #expect(!cache.isFresh(id, pane: switched, route: .overview, selected: nil))
}

@MainActor @Test func previewFontUsesTerminalSizeRangeAndDisablesCodingLigatures() throws {
    var appearance = layoutFixture().settings.value.appearance
    appearance.fontSize = 4
    let font = PreviewImage.font(appearance)
    #expect(font.pointSize == 8)
    #expect(font.fontName == "MapleMono-NF-Regular")
    // Core Text normalizes some OpenType tags to numeric selectors. Test
    // the shaped glyphs against the font's individual character glyphs.
    let code = "a -> b != c === d => e"
    let line = CTLineCreateWithAttributedString(NSAttributedString(string: code, attributes: [.font: font]))
    let runs = try #require(CTLineGetGlyphRuns(line) as? [CTRun])
    var actual: [CGGlyph] = []
    for run in runs {
        var glyphs = [CGGlyph](repeating: 0, count: CTRunGetGlyphCount(run))
        CTRunGetGlyphs(run, CFRange(), &glyphs)
        actual += glyphs
    }
    var expected = [CGGlyph](repeating: 0, count: code.utf16.count)
    #expect(CTFontGetGlyphsForCharacters(font, Array(code.utf16), &expected, code.utf16.count))
    #expect(actual == expected)
    appearance.fontSize = 60
    #expect(PreviewImage.font(appearance).pointSize == 48)
}

private final class EscapeKey: UIKey {
    override var keyCode: UIKeyboardHIDUsage { .keyboardEscape }
}

private final class EscapePress: UIPress {
    override var key: UIKey? { MainActor.assumeIsolated { EscapeKey() } }
}

// XCTest's unmodified Escape key can be intercepted by the simulator.
// Exercise the two UIKit delivery paths independently and on the same zoom.
enum EscapeDelivery { case press, command }

@MainActor @Test(arguments: [[EscapeDelivery.press], [.command], [.press, .command], [.command, .press]])
func stageEscapeCancelsAnOpeningZoom(deliveries: [EscapeDelivery]) throws {
    let model = layoutFixture()
    let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = UIWindow(windowScene: scene)
    let previous = scene.keyWindow
    let root = UIViewController()
    window.rootViewController = root
    window.makeKeyAndVisible()
    defer { window.isHidden = true; previous?.makeKey() }
    model.showTerminal = true
    model.navigation.install(on: root.view, model: model)
    model.navigation.showOverview()
    let stage = try #require(window.subviews.compactMap { $0 as? NavigationStage }.first)
    #expect(stage.isFirstResponder && model.switching)
    let commands = stage.keyCommands?.filter { $0.input == UIKeyCommand.inputEscape && $0.modifierFlags.isEmpty }
    #expect(commands?.count == 1)
    let command = try #require(commands?.first)
    #expect(command.repeatBehavior == .nonRepeatable)
    let action = try #require(command.action)
    for delivery in deliveries {
        if delivery == .press {
            stage.pressesBegan([EscapePress()], with: nil)
        } else {
            let sent = UIApplication.shared.sendAction(action, to: nil, from: command, for: nil)
            #expect(sent)
        }
    }
    model.navigation.finishImmediately()
    #expect(!model.overview && !model.switching && model.showTerminal)
}
