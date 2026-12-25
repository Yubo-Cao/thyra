#if canImport(UIKit)
import SessionKit
import UIKit

/// A window has one keyboard and one visible surface. Pane bindings own
/// their ordered streams independently of the lifetime of these renderers.
@MainActor
open class TerminalViewController: UIViewController {
    public typealias PaneLink = PaneTile.PaneLink
    public static let reconnectRequested = PaneTile.reconnectRequested
    public private(set) var activeTile: PaneTile
    private var tiles = [String: PaneTile]()
    private var frames = [String: CGRect]()
    private let canvas = UIView()
    private var reflow = false

    public init(session: any TerminalSession, appearance: TerminalAppearance = TerminalAppearance()) {
        activeTile = PaneTile(session: session, appearance: appearance)
        super.init(nibName: nil, bundle: nil)
    }
    @available(*, unavailable) public required init?(coder: NSCoder) { fatalError() }

    public static func cellSize(_ appearance: TerminalAppearance, scale: CGFloat) -> CGSize {
        PaneViewport.cellSize(font: TerminalFontSet(appearance).normal, pixels: max(1, scale))
    }

    open override var editingInteractionConfiguration: UIEditingInteractionConfiguration { .none }
    open override var keyCommands: [UIKeyCommand]? { activeTile.keyCommands }
    open override func viewDidLoad() {
        super.viewDidLoad()
        view.clipsToBounds = true
        view.addSubview(canvas)
        mount(activeTile)
    }

    private func mount(_ tile: PaneTile) {
        guard tile.parent !== self else { return }
        addChild(tile)
        tile.view.clipsToBounds = true
        canvas.addSubview(tile.view)
        tile.didMove(toParent: self)
    }

    private func remove(_ tile: PaneTile, collapse: Bool) {
        if collapse, let snapshot = tile.view.snapshotView(afterScreenUpdates: false) {
            let frame = tile.view.frame
            snapshot.frame = frame
            snapshot.isUserInteractionEnabled = false
            canvas.addSubview(snapshot)
            let horizontal = frame.width < canvas.bounds.width - 1
            var end = frame
            if horizontal {
                if frame.midX < canvas.bounds.midX { end.origin.x = frame.maxX }
                end.size.width = 0
            } else {
                if frame.midY < canvas.bounds.midY { end.origin.y = frame.maxY }
                end.size.height = 0
            }
            let reduced = UIAccessibility.isReduceMotionEnabled
            Self.reflow(duration: reduced ? 0.16 : Self.reflowDuration) {
                if !reduced { snapshot.frame = end }
                snapshot.alpha = 0
            } completion: { snapshot.removeFromSuperview() }
        }
        tile.reflowing = false
        tile.leavePane()
        tile.willMove(toParent: nil)
        tile.view.removeFromSuperview()
        tile.removeFromParent()
    }

    public func closeQuietly(_ session: any TerminalSession) {
        guard let tile = tiles.values.first(where: { $0.session === session }) else { return }
        tile.closesQuietly = true
        tile.receive(.exited(code: nil, reason: nil))
    }

    public func showPane(_ binding: PaneBinding) {
        if !tiles.isEmpty {
            // When a split becomes one pane, keep that exact grid (including
            // selection and keyboard context) and expand from its old frame.
            let survivor = tiles.values.first { $0.session === binding.session }
            if let survivor, activeTile !== survivor {
                let focused = activeTile.hasKeyboardFocus
                let keepManual = activeTile.manualAccessory
                activeTile.active = false
                activeTile.transferAccessory(to: survivor)
                activeTile = survivor
                if focused { survivor.focusKeyboard(showAccessory: keepManual) }
            }
            for tile in tiles.values where tile !== activeTile { remove(tile, collapse: survivor != nil) }
            reflow = survivor != nil
            tiles.removeAll()
            frames.removeAll()
            activeTile.staged = false
            activeTile.stageScale = nil
            activeTile.header = nil
            activeTile.closesQuietly = false
            activeTile.activate = {}
            activeTile.paneOverlayHeight = 0
            canvas.backgroundColor = .clear
            view.setNeedsLayout()
        }
        activeTile.showPane(binding)
    }

    /// Rects are in unit coordinates. Keep the same renderer for each stable
    /// pane ID across activation, rotation, ratio updates and sibling exits.
    public func showStage(active: String, frames: [String: CGRect], bindings: [String: PaneBinding],
                          scale: CGFloat?, configure: (String, PaneTile) -> Void) {
        guard let binding = bindings[active], frames[active] != nil else { return }
        loadViewIfNeeded()
        let previous = activeTile
        let focused = previous.hasKeyboardFocus
        let keepManual = previous.manualAccessory
        if tiles.isEmpty { tiles[active] = previous }
        if tiles[active] == nil { tiles[active] = PaneTile(session: binding.session, appearance: previous.appearance) }
        guard let next = tiles[active] else { return }
        activeTile = next
        if activeTile !== previous { previous.active = false }
        let lost = tiles.keys.filter { frames[$0] == nil }
        reflow = reflow || !lost.isEmpty && !self.frames.isEmpty && frames.keys.contains { self.frames[$0] != nil }
        self.frames = frames
        canvas.backgroundColor = .separator
        for (id, rect) in frames {
            guard let source = bindings[id], !rect.isEmpty else { continue }
            let tile = tiles[id] ?? PaneTile(session: source.session, appearance: previous.appearance)
            tiles[id] = tile
            tile.active = id == active
            tile.staged = true
            tile.showPane(source)
            mount(tile)
            tile.stageScale = scale
            tile.paneOverlayHeight = 30
            configure(id, tile)
        }
        if activeTile !== previous {
            previous.transferAccessory(to: activeTile)
            if focused || hardwareKeyboard { activeTile.focusKeyboard(showAccessory: keepManual) }
        }
        for id in lost {
            if let tile = tiles.removeValue(forKey: id) { remove(tile, collapse: reflow) }
        }
        view.setNeedsLayout()
    }

    private var hardwareKeyboard: Bool { activeTile.hasHardwareKeyboard }

    open override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if !tiles.isEmpty && hardwareKeyboard { focusKeyboard() }
    }

    /// Siblings grow into a closed pane's space along an ease-out cubic.
    static let reflowDuration = 0.2

    static func reflow(duration: TimeInterval, _ changes: @escaping @MainActor () -> Void,
                       completion: @escaping @MainActor () -> Void) {
        let timing = UICubicTimingParameters(controlPoint1: CGPoint(x: 0.33, y: 1), controlPoint2: CGPoint(x: 0.68, y: 1))
        let animator = UIViewPropertyAnimator(duration: duration, timingParameters: timing)
        animator.addAnimations { MainActor.assumeIsolated { changes() } }
        animator.addCompletion { _ in MainActor.assumeIsolated { completion() } }
        animator.startAnimation()
    }

    /// Animate the frames, holding each grid at its size until they settle:
    /// one refit at the end instead of one per step. Reduce Motion lays out
    /// at once.
    private func reflow(_ tiles: [PaneTile], _ layout: @escaping @MainActor () -> Void) {
        guard reflow && !UIAccessibility.isReduceMotionEnabled else { layout(); return }
        reflowGeneration += 1
        let generation = reflowGeneration
        for tile in tiles {
            tile.reflowing = true
            reflowingTiles.append(tile)
        }
        Self.reflow(duration: Self.reflowDuration, layout) { [weak self] in
            guard let self, reflowGeneration == generation else { return }
            for tile in reflowingTiles { tile.reflowing = false }
            reflowingTiles.removeAll()
        }
    }
    private var reflowGeneration = 0
    private var reflowingTiles: [PaneTile] = []

    open override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard !tiles.isEmpty else {
            canvas.frame = view.bounds
            let tile = activeTile
            reflow([tile]) {
                tile.view.frame = self.canvas.bounds
                tile.view.layoutIfNeeded()
            }
            reflow = false
            return
        }
        let bounds = view.safeAreaLayoutGuide.layoutFrame
        guard bounds.width > 0, bounds.height > 0 else { return }
        let layout: @MainActor () -> Void = {
            self.canvas.frame = bounds
            for (id, tile) in self.tiles {
                guard let rect = self.frames[id] else { continue }
                let x = (rect.minX * bounds.width).rounded(), y = (rect.minY * bounds.height).rounded()
                let right = (rect.maxX * bounds.width).rounded() - (rect.maxX < 0.99999 ? 1 : 0)
                let bottom = (rect.maxY * bounds.height).rounded() - (rect.maxY < 0.99999 ? 1 : 0)
                tile.view.frame = CGRect(x: x, y: y, width: max(1, right - x), height: max(1, bottom - y))
                tile.view.layoutIfNeeded()
            }
            let cursor = bounds.minY + self.activeTile.view.frame.minY + self.activeTile.cursorBottom
            let keyboard = self.view.keyboardLayoutGuide.layoutFrame
            // A hidden keyboard guide can still cover the home indicator
            // after rotation, even in a host with zero local safe insets.
            let inset = self.view.window?.safeAreaInsets.bottom ?? self.view.safeAreaInsets.bottom
            if keyboard.height > max(36, inset + 1) && keyboard.minY < bounds.maxY {
                self.canvas.frame.origin.y -= max(0, cursor - keyboard.minY + 4)
            }
        }
        reflow(Array(tiles.values), layout)
        reflow = false
    }

    public var session: any TerminalSession { activeTile.session }
    public var hasHardwareKeyboard: Bool { activeTile.hasHardwareKeyboard }
    #if DEBUG
    public var gridFrameInWindow: CGRect { activeTile.gridFrameInWindow }
    #endif
    public var keyboardAccessory: UIView? { activeTile.keyboardAccessory }
    public var inputAccessoryHeight: CGFloat { activeTile.inputAccessoryHeight }
    public var terminalFont: UIFont? { activeTile.terminalFont }
    public var promptBackground: UIColor? { activeTile.promptBackground }
    public var terminalForeground: UIColor? { activeTile.terminalForeground }
    public var visibleSurface: CGRect { activeTile.visibleSurface }
    public func forwardKey(_ key: TerminalKey) { activeTile.forwardKey(key) }
    public func cancelScroll() { activeTile.cancelScroll() }
    public func resignKeyboard() { activeTile.resignKeyboard() }
    public func stopPaneInput(_ collect: @escaping (String) -> Void) { activeTile.stopPaneInput(collect) }
    public var hasKeyboardFocus: Bool { activeTile.hasKeyboardFocus }
    public var hasManualAccessory: Bool { activeTile.manualAccessory }
    public var isFinding: Bool { activeTile.isFinding }
    public var anotherTextInputIsFocused: Bool { activeTile.anotherTextInputIsFocused }
    @discardableResult
    public func focusKeyboard(showAccessory: Bool = false) -> Bool {
        activeTile.focusKeyboard(showAccessory: showAccessory)
    }
    public func showFind() { activeTile.showFind() }
    public func clearTerminal() { activeTile.clearTerminal() }
    public func currentScreenSummary() -> TerminalScreenSummary { activeTile.currentScreenSummary() }
    public func replaceSession(_ session: any TerminalSession) { activeTile.replaceSession(session) }
    func applySurfaceAppearance(_ appearance: TerminalAppearance) { activeTile.applySurfaceAppearance(appearance) }
    func detach() {
        if tiles.isEmpty { activeTile.detach() }
        else { for tile in tiles.values { tile.detach() } }
    }
    open func paste(_ text: String) { activeTile.paste(text) }
    open func copySelection() -> String? { activeTile.copySelection() }

    public var appearance: TerminalAppearance {
        get { activeTile.appearance }
        set { activeTile.appearance = newValue }
    }
    public var isAppShortcut: (TerminalKey) -> Bool {
        get { activeTile.isAppShortcut }
        set { activeTile.isAppShortcut = newValue }
    }
    public var onEvent: (SessionEvent) -> Void {
        get { activeTile.onEvent }
        set { activeTile.onEvent = newValue }
    }
    public var resolvePaneFile: ((String) async -> String?)? {
        get { activeTile.resolvePaneFile }
        set { activeTile.resolvePaneFile = newValue }
    }
    public var resolvePaneLink: ((Int, Int) async -> PaneLink?)? {
        get { activeTile.resolvePaneLink }
        set { activeTile.resolvePaneLink = newValue }
    }
    public var onOpenURL: (URL) -> Void {
        get { activeTile.onOpenURL }
        set { activeTile.onOpenURL = newValue }
    }
    public var onFocusChange: (Bool) -> Void {
        get { activeTile.onFocusChange }
        set { activeTile.onFocusChange = newValue }
    }
    public var onDismissKeyboard: () -> Void {
        get { activeTile.onDismissKeyboard }
        set { activeTile.onDismissKeyboard = newValue }
    }
    public var onPasteImage: (() -> Void)? {
        get { activeTile.onPasteImage }
        set { activeTile.onPasteImage = newValue }
    }
    public var onTerminalTap: () -> Void {
        get { activeTile.onTerminalTap }
        set { activeTile.onTerminalTap = newValue }
    }
    /// The grid this screen would size the pane to, as it settles.
    public var onLocalGrid: ((TerminalSize) -> Void)? {
        get { activeTile.onLocalGrid }
        set { activeTile.onLocalGrid = newValue }
    }
    public var onFontSizeChange: (Double) -> Void {
        get { activeTile.onFontSizeChange }
        set { activeTile.onFontSizeChange = newValue }
    }
    public var onScrollActivity: () -> Void {
        get { activeTile.onScrollActivity }
        set { activeTile.onScrollActivity = newValue }
    }
    public var predictiveEchoMode: PredictiveEchoMode {
        get { activeTile.predictiveEchoMode }
        set { activeTile.predictiveEchoMode = newValue }
    }
    public var measuredLinkRTTMs: Int? {
        get { activeTile.measuredLinkRTTMs }
        set { activeTile.measuredLinkRTTMs = newValue }
    }
    public var onScreenSummaryChange: ((TerminalScreenSummary) -> Void)? {
        get { activeTile.onScreenSummaryChange }
        set { activeTile.onScreenSummaryChange = newValue }
    }
    public var remotePaneSize: TerminalSize? {
        get { activeTile.remotePaneSize }
        set { activeTile.remotePaneSize = newValue }
    }
    public var paneOverlayHeight: CGFloat {
        get { activeTile.paneOverlayHeight }
        set { activeTile.paneOverlayHeight = newValue }
    }
    public var isFollowingPane: Bool {
        get { activeTile.isFollowingPane }
        set { activeTile.isFollowingPane = newValue }
    }
    public var holdPaneSize: Bool {
        get { activeTile.holdPaneSize }
        set { activeTile.holdPaneSize = newValue }
    }
    public var toggleMicrophone: (() -> Void)? {
        get { activeTile.toggleMicrophone }
        set { activeTile.toggleMicrophone = newValue }
    }
    public var inputSuspended: Bool {
        get { activeTile.inputSuspended }
        set {
            activeTile.inputSuspended = newValue
            for tile in tiles.values { tile.inputSuspended = newValue }
        }
    }
    public var transitioning: Bool {
        get { activeTile.transitioning }
        set {
            activeTile.transitioning = newValue
            for tile in tiles.values { tile.transitioning = newValue }
        }
    }
    public var onCancelSuspension: () -> Void {
        get { activeTile.onCancelSuspension }
        set { activeTile.onCancelSuspension = newValue }
    }
    public var hapticBell: Bool {
        get { activeTile.hapticBell }
        set { activeTile.hapticBell = newValue }
    }
    public var accessoryLeadingButton: UIButton? {
        get { activeTile.accessoryLeadingButton }
        set { activeTile.accessoryLeadingButton = newValue }
    }
    /// Extra actions appear in More on iPhone and inline on iPad.
    public var accessoryExtras: [UIAction] {
        get { activeTile.accessoryExtras }
        set { activeTile.accessoryExtras = newValue }
    }
    public var accessoryKeys: [AccessoryKey] {
        get { activeTile.accessoryKeys }
        set { activeTile.accessoryKeys = newValue }
    }
    public var pasteToPane: (@Sendable (String) async -> Void)? {
        get { activeTile.pasteToPane }
        set { activeTile.pasteToPane = newValue }
    }
    public var closesQuietly: Bool {
        get { activeTile.closesQuietly }
        set { activeTile.closesQuietly = newValue }
    }
    public var undeliveredText: (String) -> Void {
        get { activeTile.undeliveredText }
        set { activeTile.undeliveredText = newValue }
    }
}
#endif
