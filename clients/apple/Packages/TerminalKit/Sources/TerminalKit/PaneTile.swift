#if canImport(UIKit)
import GameController
import os
import SessionKit
import SwiftTerm
import UIKit

@MainActor
public final class PaneTile: UIViewController, TerminalViewDelegate {
    public override var editingInteractionConfiguration: UIEditingInteractionConfiguration { .none }

    public private(set) var session: any TerminalSession
    public var appearance: TerminalAppearance {
        didSet {
            if oldValue.fontSize != appearance.fontSize || oldValue.fontName != appearance.fontName {
                phoneSizing.fontChanged()
            }
            if oldValue != appearance { appearanceChanged() }
        }
    }
    public var isAppShortcut: (TerminalKey) -> Bool = { _ in false }
    public var onEvent: (SessionEvent) -> Void = { _ in }
    /// Delivered to onEvent when the user taps Reconnect. Hosts supply a fresh session.
    public static let reconnectRequested = SessionEvent.status("Reconnect requested")
    public typealias PaneLink = (target: String, regions: [(row: Int, start: Int, end: Int)])
    public var resolvePaneFile: ((String) async -> String?)?
    public var resolvePaneLink: ((Int, Int) async -> PaneLink?)?
    public var onOpenURL: (URL) -> Void = { UIApplication.shared.open($0) }
    public var onFocusChange: (Bool) -> Void = { _ in }
    public var onDismissKeyboard: () -> Void = {}
    public var onPasteImage: (() -> Void)?
    public var onTerminalTap: () -> Void = {}
    /// The grid this screen would size the pane to, reported as it settles.
    public var onLocalGrid: ((TerminalSize) -> Void)? {
        didSet { reportedGrid = nil; viewIfLoaded?.setNeedsLayout() }
    }
    private var reportedGrid: TerminalSize?
    public var onFontSizeChange: (Double) -> Void = { _ in }
    public var onScrollActivity: () -> Void = {}
    public var predictiveEchoMode: PredictiveEchoMode = .always {
        didSet { if oldValue != predictiveEchoMode { updateEchoPolicy() } }
    }
    public var measuredLinkRTTMs: Int? = nil {
        didSet { if oldValue != measuredLinkRTTMs { updateEchoPolicy() } }
    }
    public var onScreenSummaryChange: ((TerminalScreenSummary) -> Void)? {
        didSet {
            if onScreenSummaryChange == nil { resetScreenSummary() }
            else if oldValue == nil { scheduleScreenSummary() }
        }
    }
    public var remotePaneSize: TerminalSize? {
        didSet {
            if oldValue != remotePaneSize {
                grid?.cancelPredictions()
                cancelScroll()
            }
            if !reflowing { viewport?.remoteSize = remotePaneSize }
        }
    }
    /// Siblings are growing into a closed pane's space. Keep this grid and
    /// its fit as they are, then refit once when the frames settle.
    var reflowing = false {
        didSet {
            guard oldValue != reflowing, !reflowing else { return }
            viewport?.remoteSize = remotePaneSize
            viewport?.stageScale = stageScale
            viewIfLoaded?.setNeedsLayout()
        }
    }
    /// The split stage's shared follow scale.
    var stageScale: CGFloat? {
        didSet { if !reflowing { viewport?.stageScale = stageScale } }
    }
    /// Keep the first line reachable beneath floating pane controls.
    public var paneOverlayHeight: CGFloat = 0 {
        didSet { viewport?.overlayHeight = paneOverlayHeight }
    }
    public var isFollowingPane = true {
        didSet { if oldValue != isFollowingPane { viewport?.apply(appearance, following: isFollowingPane) } }
    }
    // A permission sheet can temporarily hide the keyboard. Keep rendering
    // the old pane until the recorder and keyboard have both settled.
    public var holdPaneSize = false {
        didSet {
            guard holdPaneSize != oldValue else { return }
            resizeTask?.cancel()
            pendingSize = nil
            if !holdPaneSize { viewIfLoaded?.setNeedsLayout() }
        }
    }
    public var toggleMicrophone: (() -> Void)?
    /// Preserve the input context while a modal workspace picker covers the grid.
    private var covered = false
    public var inputSuspended: Bool {
        get { covered || transitioning }
        set {
            guard covered != newValue else { return }
            covered = newValue
            if covered { interruptInput() }
            UIMenuSystem.main.setNeedsRebuild()
        }
    }

    /// The gesture lock must take effect before the next SwiftUI update.
    /// No menu rebuild for a temporary hold.
    public var transitioning = false {
        didSet { if transitioning && !oldValue { interruptInput() } }
    }

    private func interruptInput() {
        grid?.cancelRepeat()
        grid?.cancelPredictions()
    }
    public var onCancelSuspension: () -> Void = {}
    public var hapticBell = false
    public var accessoryLeadingButton: UIButton? {
        didSet { if oldValue !== accessoryLeadingButton { installAccessory() } }
    }
    public var accessoryExtras: [UIAction] = [] {
        didSet { if oldValue != accessoryExtras { installAccessory() } }
    }
    public var accessoryKeys = AccessoryKey.defaults { didSet { if oldValue != accessoryKeys { installAccessory() } } }

    private var grid: TerminalGridView?
    private(set) var viewport: PaneViewport?
    private var gestures: TerminalGestures?
    private let badge = UIStackView()
    private let status = UILabel()
    private let reconnect = UIButton(type: .system)
    private var paneBinding: PaneBinding?
    private var connection: SessionConnection?
    private var resizeTask: Task<Void, Never>?
    private var lastSize: TerminalSize?
    private var pendingSize: TerminalSize?
    private var keyboardSettles = ContinuousClock.now
    private var phoneSizing = PaneKeyboardSizing()
    private var composerPan = false
    public var composerEditing = false {
        didSet {
            guard oldValue != composerEditing else { return }
            updateComposerPan()
        }
    }

    private func updateComposerPan() {
        guard let viewport, !staged, traitCollection.userInterfaceIdiom == .phone else { return }
        // UITextView resigns before the dismiss animation. Keep the full
        // surface through that last guide transition, unless typing directly.
        let covered = view.keyboardLayoutGuide.layoutFrame.minY < view.safeAreaLayoutGuide.layoutFrame.maxY - 1
        let pan = !hasKeyboardFocus && (composerEditing || (composerPan && covered))
        guard composerPan != pan else { return }
        composerPan = pan
        if !pan { viewport.composerKeyboard(inset: 0, promptBottom: nil) }
        anchorSurface()
        view.setNeedsLayout()
    }
    private var keyboardTask: Task<Void, Never>?
    private(set) var exited = false
    var undelivered: ((String) -> Void)?
    public var closesQuietly = false
    public var undeliveredText: (String) -> Void = { _ in }
    public func resignKeyboard() { _ = grid?.resignFirstResponder() }

    public func stopPaneInput(_ collect: @escaping (String) -> Void) {
        undelivered = collect
        exited = true
        grid?.cancelRepeat()
        grid?.cancelPredictions()
        cancelScroll()
        resizeTask?.cancel()
        badge.isHidden = true
    }
    public var isCodingAgent = false
    /// Whether input may go to the program without taking the pane from another device.
    public var ownsPane = true
    public var activate: () -> Void = {}
    public var header: UIView? {
        didSet {
            oldValue?.removeFromSuperview()
            guard let header else { return }
            view.addSubview(header)
            header.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                header.topAnchor.constraint(equalTo: view.topAnchor),
                header.leadingAnchor.constraint(equalTo: view.leadingAnchor),
                header.trailingAnchor.constraint(equalTo: view.trailingAnchor),
                header.heightAnchor.constraint(equalToConstant: 30),
            ])
        }
    }
    var active = true {
        didSet {
            guard active != oldValue else { return }
            if let viewport {
                UIView.animate(withDuration: 0.12, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
                    viewport.alpha = self.active ? 1 : 0.88
                }
            }
            if !active {
                if manualAccessory {
                    manualAccessory = false
                    refreshKeyboard()
                }
                grid?.cancelRepeat()
                grid?.cancelPredictions()
                grid?.accessory?.resetModifiers()
            }
        }
    }
    var staged = false {
        didSet {
            guard oldValue != staged else { return }
            resizeTask?.cancel()
            pendingSize = nil
            lastSize = nil
            if staged {
                composerPan = false
                viewport?.composerKeyboard(inset: 0, promptBottom: nil)
            }
            grid?.accessibilityIdentifier = staged ? "pane.grid" : "terminal.surface"
            if isViewLoaded { anchorSurface() }
        }
    }
    private var anchors = [NSLayoutConstraint]()
    var cursorBottom: CGFloat { viewport?.cursorBottom ?? view.bounds.height }

    func linkMenu(_ url: URL, at point: CGPoint, in source: UIView) {
        (parent as? TerminalViewController)?.linkMenu(url, at: point, in: source)
    }
    private var surfaceAppearance: TerminalAppearance?
    private var lastBell: TimeInterval = -.infinity
    private var summaryTask: Task<Void, Never>?
    private var nextSummary = ContinuousClock.now
    private var lastSummary: TerminalScreenSummary?
    private var lastSurface = CGRect.zero

    public init(session: any TerminalSession, appearance: TerminalAppearance = TerminalAppearance()) {
        self.session = session
        self.appearance = appearance
        super.init(nibName: nil, bundle: nil)
    }
    @available(*, unavailable) public required init?(coder: NSCoder) { fatalError() }

    public func currentScreenSummary() -> TerminalScreenSummary {
        guard let grid, let view = viewIfLoaded else {
            return TerminalScreenSummary(rows: [], cursorRow: 0, cursorCol: 0, cursorVisible: false,
                                         promptBox: nil, promptBoxFrame: nil)
        }
        return grid.screenSummary(in: parent?.view ?? view)
    }

    // Coalesce damage, not snapshots. A continuous stream still publishes
    // the latest frame every 100ms, including a final trailing update.
    // Leaving the alternate screen (a full-screen TUI exiting) publishes right
    // away so prompt overlays disappear without waiting for the throttle.
    func scheduleScreenSummary() {
        guard onScreenSummaryChange != nil, let grid else { return }
        if lastSummary?.isAlternateBuffer == true,
           grid.terminalInputStateSnapshot()?.isAlternateBuffer != true {
            summaryTask?.cancel()
            summaryTask = nil
            nextSummary = .now + .milliseconds(composerPan ? 16 : 100)
            let summary = currentScreenSummary()
            if summary != lastSummary || lastSurface != visibleSurface {
                lastSurface = visibleSurface
                lastSummary = summary
                onScreenSummaryChange?(summary)
            }
            return
        }
        guard summaryTask == nil else { return }
        let deadline = nextSummary
        summaryTask = Task { [weak self] in
            do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
            guard !Task.isCancelled, let self else { return }
            summaryTask = nil
            nextSummary = .now + .milliseconds(composerPan ? 16 : 100)
            let summary = currentScreenSummary()
            guard summary != lastSummary || lastSurface != visibleSurface else { return }
            lastSurface = visibleSurface
            lastSummary = summary
            onScreenSummaryChange?(summary)
        }
    }

    private func resetScreenSummary() {
        summaryTask?.cancel()
        summaryTask = nil
        lastSummary = nil
        nextSummary = .now
    }

    public override func viewDidLoad() {
        super.viewDidLoad()
        badge.translatesAutoresizingMaskIntoConstraints = false
        badge.axis = .horizontal
        badge.alignment = .center
        badge.spacing = 8
        badge.isLayoutMarginsRelativeArrangement = true
        badge.directionalLayoutMargins = .init(top: 3, leading: 10, bottom: 3, trailing: 10)
        badge.layer.cornerRadius = 10
        badge.backgroundColor = .secondarySystemBackground
        badge.isHidden = true
        status.font = .preferredFont(forTextStyle: .footnote)
        status.adjustsFontForContentSizeCategory = true
        status.lineBreakMode = .byTruncatingTail
        status.numberOfLines = 3
        reconnect.setContentCompressionResistancePriority(.required, for: .horizontal)
        status.accessibilityTraits.insert(.updatesFrequently)
        reconnect.setTitle("Reconnect", for: .normal)
        reconnect.addAction(UIAction { [weak self] _ in self?.onEvent(Self.reconnectRequested) }, for: .touchUpInside)
        badge.addArrangedSubview(status)
        badge.addArrangedSubview(reconnect)
        view.addSubview(badge)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            badge.topAnchor.constraint(equalTo: safe.topAnchor, constant: 6),
            badge.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -6),
            badge.leadingAnchor.constraint(greaterThanOrEqualTo: safe.leadingAnchor, constant: 6),
        ])
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (host: PaneTile, _: UITraitCollection) in
            host.applyTheme()
        }
        for name in [NSNotification.Name.GCKeyboardDidConnect, .GCKeyboardDidDisconnect] {
            NotificationCenter.default.addObserver(self, selector: #selector(refreshKeyboard), name: name, object: nil)
        }
        var notifications = [UIResponder.keyboardWillChangeFrameNotification]
        if traitCollection.userInterfaceIdiom == .phone {
            notifications += [UIResponder.keyboardWillShowNotification, UIResponder.keyboardWillHideNotification]
        }
        for name in notifications {
            NotificationCenter.default.addObserver(self, selector: #selector(keyboardWillMove(_:)), name: name, object: nil)
        }
        installGrid()
    }

    // SwiftUI's safe area and UIKit's keyboard guide can settle in different
    // layout passes. Do not commit a transient grid between the two.
    @objc private func keyboardWillMove(_ note: Notification) {
        guard viewport != nil, viewIfLoaded?.window != nil,
              let duration = note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double else { return }
        if staged {
            parent?.view.setNeedsLayout()
            return
        }
        if traitCollection.userInterfaceIdiom == .phone {
            phoneSizing.move(duration: .seconds(duration))
            scheduleKeyboardLayout()
        } else { keyboardSettles = .now + .seconds(duration) }
        resizeTask?.cancel()
        pendingSize = nil
        view.setNeedsLayout()
    }

    public override func viewWillTransition(to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator) {
        super.viewWillTransition(to: size, with: coordinator)
        guard !staged, viewport != nil, traitCollection.userInterfaceIdiom == .phone else { return }
        resizeTask?.cancel()
        pendingSize = nil
        phoneSizing.rotate(duration: .seconds(coordinator.transitionDuration))
        scheduleKeyboardLayout()
    }

    private func scheduleKeyboardLayout() {
        keyboardTask?.cancel()
        if let deadline = phoneSizing.deadline() {
            keyboardTask = Task { [weak self] in
                do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
                self?.viewIfLoaded?.setNeedsLayout()
            }
        }
    }

    private func installGrid() {
        let fonts = TerminalFontSet(appearance)
        let grid = TerminalGridView(frame: .zero, font: fonts.normal,
                                    options: TerminalOptions(scrollback: boundedHistory))
        fonts.apply(to: grid)
        // Both renderers snap box, block and Powerline joins to the device grid.
        grid.customBlockGlyphs = true
        self.grid = grid
        grid.host = self
        grid.terminalDelegate = self
        grid.configureInput()
        if staged { grid.accessibilityIdentifier = "pane.grid" }
        grid.contentInsetAdjustmentBehavior = .never
        if session.descriptor.kind == .thyra {
            viewport = PaneViewport(grid: grid)
            viewport?.remoteSize = remotePaneSize
            viewport?.stageScale = stageScale
            viewport?.alpha = active ? 1 : 0.88
            viewport?.overlayHeight = paneOverlayHeight
        }
        gestures = TerminalGestures(grid: grid)
        let surface: UIView = viewport ?? grid
        surface.translatesAutoresizingMaskIntoConstraints = false
        view.insertSubview(surface, at: 0)
        anchorSurface()
        // SwiftTerm retains its Core Graphics renderer when Metal is unavailable.
        try? grid.setUseMetal(true)
        if active { installAccessory() }
        appearanceChanged()
    }

    private func anchorSurface() {
        guard let grid else { return }
        let surface: UIView = viewport ?? grid
        NSLayoutConstraint.deactivate(anchors)
        let safe = view.safeAreaLayoutGuide
        let top = staged ? view.topAnchor : safe.topAnchor
        let bottom = staged ? view.bottomAnchor : (composerPan ? safe.bottomAnchor : view.keyboardLayoutGuide.topAnchor)
        anchors = [
            surface.topAnchor.constraint(equalTo: top), surface.leadingAnchor.constraint(equalTo: staged ? view.leadingAnchor : safe.leadingAnchor),
            surface.trailingAnchor.constraint(equalTo: staged ? view.trailingAnchor : safe.trailingAnchor),
            surface.bottomAnchor.constraint(equalTo: bottom),
        ]
        NSLayoutConstraint.activate(anchors)
    }

    // Old Herdr owned history for its panes and SwiftTerm only showed the
    // current grid. herdr-core streams raw output, so the engine keeps it.
    private var boundedHistory: Int {
        session.descriptor.kind == .thyra && !session.keepsLocalHistory
            ? 0 : min(100_000, max(0, appearance.scrollbackLines))
    }

    public func appearanceChanged() {
        guard let grid else { return }
        if let viewport { viewport.apply(appearance, following: isFollowingPane) }
        else {
            let fonts = TerminalFontSet(appearance)
            if grid.font != fonts.normal { fonts.apply(to: grid) }
        }
        grid.optionAsMetaKey = appearance.optionIsMeta
        grid.changeScrollback(boundedHistory)
        applyCursor()
        applyTheme()
        view.setNeedsLayout()
    }

    private func applyCursor() {
        let blink = appearance.cursorBlinks
        switch appearance.cursorStyle {
        case .bar: grid?.setCursorStyle(blink ? .blinkBar : .steadyBar)
        case .block: grid?.setCursorStyle(blink ? .blinkBlock : .steadyBlock)
        case .underline: grid?.setCursorStyle(blink ? .blinkUnderline : .steadyUnderline)
        }
    }

    private func applyTheme() {
        guard let grid else { return }
        let theme = TerminalTheme.resolve(appearance.theme, dark: traitCollection.userInterfaceStyle == .dark)
        let log = OSSignposter(subsystem: "fun.yubo.thyra", category: .pointsOfInterest)
        let interval = log.beginInterval("Apply palette", id: log.makeSignpostID())
        defer { log.endInterval("Apply palette", interval) }
        gestures?.appearanceChanged()
        grid.installColors(theme.ansi.map { SwiftTerm.Color(red8: UInt16(($0 >> 16) & 255),
                                                            green8: UInt16(($0 >> 8) & 255), blue8: UInt16($0 & 255)) })
        grid.collapseBrightColorsToBase = false
        grid.nativeForegroundColor = UIColor(rgb: theme.foreground)
        grid.nativeBackgroundColor = UIColor(rgb: theme.background)
        view.backgroundColor = grid.nativeBackgroundColor
        grid.caretColor = UIColor(rgb: theme.cursor)
        grid.caretTextColor = grid.nativeBackgroundColor
        grid.selectedTextBackgroundColor = UIColor(rgb: theme.selection).withAlphaComponent(theme.selectionOpacity)
        grid.selectionHandleColor = grid.caretColor
        grid.keyboardAppearance = theme.isDark ? .dark : .light
        // Local and SSH applications can subscribe directly. Herdr answers
        // OSC 10/11/4 and sends the scheme notification for remote panes.
        grid.updateColorScheme(theme.isDark ? .dark : .light, notify: viewport == nil)
    }

    func transferAccessory(to next: PaneTile) {
        guard let grid else { return }
        let accessory = grid.accessory
        manualAccessory = false
        grid.accessory = nil
        grid.inputAccessoryView = nil
        next.active = false
        next.accessoryKeys = accessoryKeys
        next.accessoryExtras = accessoryExtras
        next.accessoryLeadingButton = accessoryLeadingButton
        next.manualAccessory = false
        next.active = true
        next.installAccessory(accessory)
    }

    private func installAccessory(_ shared: AccessoryBar? = nil) {
        guard active, let grid else { return }
        let accessory = shared ?? (accessoryKeys.isEmpty ? nil : AccessoryBar(
            keys: accessoryKeys, leadingButton: accessoryLeadingButton, extras: accessoryExtras))
        accessory?.send = { [weak self] key in
            guard let self else { return }
            if key.modifiers == .control, key.key.lowercased() == "m", !isAppShortcut(key), let toggleMicrophone {
                self.grid?.cancelPredictions()
                toggleMicrophone()
            } else {
                send(key)
            }
        }
        accessory?.dismiss = { [weak self] in
            self?.onDismissKeyboard()
            _ = self?.grid?.resignFirstResponder()
        }
        grid.accessory = accessory
        grid.inputAssistantItem.leadingBarButtonGroups = []
        grid.inputAssistantItem.trailingBarButtonGroups = []
        refreshKeyboard()
    }

    public var hasHardwareKeyboard: Bool {
        #if DEBUG && targetEnvironment(simulator)
        // XCTest attaches a virtual keyboard even during software input.
        if ProcessInfo.processInfo.arguments.contains("--software-keyboard") { return false }
        #endif
        return GCKeyboard.coalesced != nil
    }

    public private(set) var manualAccessory = false

    func gridResigned() {
        if manualAccessory {
            manualAccessory = false
            refreshKeyboard()
        }
    }

    @objc private func refreshKeyboard() {
        guard let grid else { return }
        grid.cancelRepeat()
        let hardwarePad = traitCollection.userInterfaceIdiom == .pad && hasHardwareKeyboard
        let next = (hardwarePad && !manualAccessory) ? nil : grid.accessory
        guard grid.inputAccessoryView !== next else { return }
        grid.inputAccessoryView = next
        if grid.isFirstResponder { grid.reloadInputViews() }
    }

    public override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        view.setNeedsLayout()
        if active && !staged && hasHardwareKeyboard { focusKeyboard() }
    }

    public override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        // A pane leaves the screen at full height. Report the grid again on return.
        if viewport != nil { lastSize = nil }
        grid?.cancelPredictions()
        cancelScroll()
    }

    public override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        updateComposerPan()
        viewport?.layoutIfNeeded()
        guard let grid, grid.window != nil, grid.bounds.width > 0, grid.bounds.height > 0 else { return }
        grid.layoutIfNeeded()
        if composerPan, !staged, let viewport {
            let inset = max(0, viewport.frame.maxY - view.keyboardLayoutGuide.layoutFrame.minY)
            if viewport.needsComposerUpdate(inset: inset) {
                let frame = currentScreenSummary().promptBoxFrame
                let bottom = frame.map { view.convert($0, from: parent?.view ?? view).maxY - viewport.frame.minY }
                viewport.composerKeyboard(inset: inset, promptBottom: bottom)
            }
        }
        scheduleScreenSummary()
        if staged {
            // The stage negotiates the tab surface once, before any sibling starts.
            if connection == nil, let paneBinding {
                paneBinding.writer.bind(grid.feedSender)
                connection = paneBinding.connect(size: .default, stageManaged: true)
            }
            return
        }
        let dims = grid.terminalDimensions
        guard dims.cols > 0, dims.rows > 0, !exited else { return }
        let scale = grid.traitCollection.displayScale
        // The remote canvas can be hundreds of columns wider than this
        // window. Only the local bounds and the user's font drive resize.
        var size = viewport?.localSize ?? TerminalSize(
            columns: dims.cols, rows: dims.rows,
            pixelWidth: Int((grid.bounds.width * scale).rounded()),
            pixelHeight: Int((grid.bounds.height * scale).rounded()))
        if viewport != nil, traitCollection.userInterfaceIdiom == .phone {
            guard let settled = phoneSizing.grid(size, height: (viewport ?? grid).bounds.height,
                                                 hardware: hasHardwareKeyboard, composer: composerPan) else { return }
            size = settled
        }
        let measured = TerminalSize(columns: size.columns, rows: size.rows)
        if !reflowing, reportedGrid != measured {
            reportedGrid = measured
            onLocalGrid?(measured)
        }
        guard connection != nil else {
            lastSize = size
            if let paneBinding {
                paneBinding.writer.bind(grid.feedSender)
                connection = paneBinding.connect(size: size)
                return
            }
            var fit: (@MainActor @Sendable (PaneExtent) -> Bool)?
            if let viewport {
                fit = { [weak viewport] extent in
                    viewport?.fit(extent)
                    return viewport?.remoteSize != nil
                }
            }
            connection = SessionConnection(session: session, size: size, engine: grid.feedSender, fitPane: fit) { [weak self, weak grid] event in
                guard let self, let grid, self.grid === grid else { return }
                self.receive(event)
            }
            return
        }
        guard viewport == nil || !holdPaneSize, !reflowing else { return }
        func matches(_ previous: TerminalSize?) -> Bool {
            if viewport == nil { return size == previous }
            return size.columns == previous?.columns && size.rows == previous?.rows
        }
        guard !matches(pendingSize) else { return }
        resizeTask?.cancel()
        pendingSize = nil
        guard !matches(lastSize) else { return }
        pendingSize = size
        let deadline = max(.now, keyboardSettles) + .milliseconds(viewport == nil ? 70 : 90)
        resizeTask = Task { [weak self] in
            do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
            guard !Task.isCancelled, let self, !exited, grid === self.grid else { return }
            pendingSize = nil
            lastSize = size
            grid.cancelPredictions()
            connection?.send(.resize(size))
        }
    }

    func applySurfaceAppearance(_ value: TerminalAppearance) {
        guard surfaceAppearance != value else { return }
        surfaceAppearance = value
        if appearance != value { appearance = value }
    }

    /// Switch a server-rendered pane without moving the UITextInput out of
    /// its window. SSH and local sessions keep their own VT history.
    public func showPane(_ binding: PaneBinding) {
        guard binding !== paneBinding else { return }
        header = nil
        closesQuietly = false
        let log = OSSignposter(subsystem: "fun.yubo.thyra", category: .pointsOfInterest)
        let interval = log.beginInterval("Switch pane", id: log.makeSignpostID())
        defer { log.endInterval("Switch pane", interval) }
        // Preserve manual accessory across same-responder pane rebinds so
        // switching panes while the user has the shortcut bar open doesn't
        // desynchronize `manualAccessory` from the installed inputAccessoryView.
        let keepManual = manualAccessory && grid?.isFirstResponder == true
        binding.host?.leavePane()
        leavePane()
        paneBinding = binding
        binding.host = self
        session = binding.session
        undelivered = nil
        exited = false
        badge.isHidden = true
        if keepManual {
            manualAccessory = true
            refreshKeyboard()
        }
        viewIfLoaded?.setNeedsLayout()
    }

    func leavePane() {
        inRemoteHistory = false
        if manualAccessory {
            manualAccessory = false
            refreshKeyboard()
        }
        grid?.cancelPredictions()
        resetScreenSummary()
        guard let paneBinding else { return }
        // Save the learned TUI band transcript & wheel gain BEFORE cancelling
        // scroll state so leaving a pane never overwrites rowsPerWheel with 1.
        gestures?.leavePane()
        connection?.cancelScroll()
        viewport?.scrolling = false
        viewport?.presentScroll(0)
        resizeTask?.cancel()
        pendingSize = nil
        lastSize = nil
        grid?.cancelRepeat()
        grid?.accessory?.resetModifiers()
        if grid?.markedTextRange != nil { grid?.setMarkedText(nil, selectedRange: .init(location: 0, length: 0)) }
        grid?.clearSelection()
        paneBinding.writer.bind(nil)
        paneBinding.host = nil
        self.paneBinding = nil
        connection = nil
        grid?.feedSender.resetScreen()
        viewport?.fit(PaneExtent())
    }

    #if DEBUG
    // The UI tests calculate row positions from the rendered grid, independently
    // of the prompt detector and the overlay's layout.
    public var gridFrameInWindow: CGRect {
        guard let grid else { return .zero }
        return grid.convert(CGRect(origin: .zero, size: grid.getOptimalFrameSize().size), to: nil)
    }
    #endif

    public var keyboardAccessory: UIView? { grid?.accessory }
    public var inputAccessoryHeight: CGFloat { grid?.inputAccessoryView?.bounds.height ?? 0 }
    public var terminalFont: UIFont? {
        guard let grid else { return nil }
        let scale = grid.convert(CGRect(x: 0, y: 0, width: 1, height: 1), to: parent?.view ?? view).height
        return grid.font.withSize(grid.font.pointSize * scale)
    }
    public var promptBackground: UIColor? { grid?.inputBackground ?? view.backgroundColor }
    public var terminalForeground: UIColor? {
        // A TUI may paint a dark prompt even on a light terminal.
        guard let paper = grid?.inputBackground else { return grid?.nativeForegroundColor }
        var white: CGFloat = 0
        guard paper.getWhite(&white, alpha: nil) else { return grid?.nativeForegroundColor }
        return white < 0.5 ? .white : .black
    }
    public var visibleSurface: CGRect {
        guard let surface = (viewport as UIView?) ?? grid else { return .zero }
        var visible = surface.bounds
        if composerPan { visible.size.height = max(0, visible.height - (viewport?.contentInset.bottom ?? 0)) }
        return surface.convert(visible, to: parent?.view ?? view)
    }
    public func forwardKey(_ key: TerminalKey) { send(key) }
    public var hasKeyboardFocus: Bool { grid?.isFirstResponder == true }
    public var isFinding: Bool { findBar != nil }
    /// True when another text input in the same window (e.g. Find, search,
    /// rename, modal sheet) currently holds first responder.
    public var anotherTextInputIsFocused: Bool {
        guard let window = grid?.window else { return false }
        func findFirstResponder(in view: UIView) -> UIView? {
            if view.isFirstResponder { return view }
            for subview in view.subviews {
                if let found = findFirstResponder(in: subview) { return found }
            }
            return nil
        }
        guard let responder = findFirstResponder(in: window), responder !== grid else { return false }
        return responder is UITextInput
    }
    /// Focuses the terminal grid so keys and shortcuts go directly to the PTY,
    /// even when no prompt input box is present on screen. When `showAccessory`
    /// is true, the on-screen shortcut bar (Esc, Tab, Ctrl, arrows) is also
    /// surfaced on iPad hardware-keyboard setups until the keyboard resigns.
    @discardableResult
    public func focusKeyboard(showAccessory: Bool = false) -> Bool {
        guard let grid else { return false }
        if !grid.isFirstResponder {
            let hadManual = manualAccessory
            if showAccessory && !manualAccessory {
                manualAccessory = true
                refreshKeyboard()
            }
            guard grid.becomeFirstResponder() else {
                if manualAccessory || hadManual {
                    manualAccessory = false
                    refreshKeyboard()
                }
                return false
            }
        } else if showAccessory {
            if !manualAccessory { manualAccessory = true }
            refreshKeyboard()
            grid.reloadInputViews()
        }
        return true
    }

    private var echoEnabled = false
    private var inRemoteHistory = false

    func updateEchoPolicy() {
        echoEnabled = predictiveEchoMode.enabled(rttMs: measuredLinkRTTMs, previous: echoEnabled)
        if !echoEnabled { grid?.cancelPredictions() }
    }

    var canPredictInput: Bool {
        !inputSuspended && !exited && !inRemoteHistory && connection != nil && echoEnabled && TerminalCore.bridge != nil
    }

    public func replaceSession(_ replacement: any TerminalSession) {
        guard session !== replacement else { return }
        let focused = grid?.isFirstResponder == true
        detach()
        remotePaneSize = nil
        session = replacement
        surfaceAppearance = nil
        if isViewLoaded {
            badge.isHidden = true
            exited = false
            installGrid()
            if focused { _ = grid?.becomeFirstResponder() }
            view.setNeedsLayout()
        }
    }

    func detach() {
        leavePane()
        cancelScroll()
        resizeTask?.cancel()
        pendingSize = nil
        lastSize = nil
        connection?.stop()
        connection = nil
        grid?.cancelRepeat()
        grid?.terminalDelegate = nil
        _ = grid?.updateUiClosed()
        grid?.removeFromSuperview()
        viewport?.removeFromSuperview()
        viewport = nil
        composerEditing = false
        composerPan = false
        phoneSizing = PaneKeyboardSizing()
        keyboardTask?.cancel()
        gestures = nil
        grid = nil
    }

    isolated deinit {
        keyboardTask?.cancel()
        leavePane()
        summaryTask?.cancel()
        resizeTask?.cancel()
        connection?.stop()
        _ = grid?.updateUiClosed()
    }

    func send(_ key: TerminalKey) {
        guard active else { return }
        if let undelivered, key.modifiers.isSubset(of: [.shift]), key.key.count == 1 {
            undelivered(key.key)
            return
        }
        if inputSuspended {
            // Raw hardware presses and the accessory bar both arrive here.
            if (key.key == "Escape" && key.modifiers.isEmpty) || (key.key == "." && key.modifiers == .command) {
                onCancelSuspension()
            }
            return
        }
        guard !exited, let grid, let connection else { return }
        cancelScroll()
        let edit = TerminalEcho.Edit(key)
        if session.prefersSemanticKeys {
            let seq = session.nextInputSequence()
            grid.predict(edit, seq: seq)
            connection.send(.key(key, seq: seq))
            return
        }
        let mode = grid.terminalInputStateSnapshot()
        let string = KeyEncoder.xterm(key, applicationCursor: mode?.applicationCursor ?? false,
                                     applicationKeypad: mode?.applicationKeypad ?? false)
        // Register input with SwiftTerm too, so typing from history follows the live cursor.
        if !string.isEmpty { grid.sendTyped(Array(string.utf8)[...], edit: edit) }
    }

    func scrollHistory(_ lines: Int, target: TerminalScrollTarget = .history) {
        grid?.cancelPredictions()
        if !exited { connection?.scroll(lines, target: target) }
    }

    /// Whether a gesture moves the engine's own scrollback: the main screen,
    /// unless a one-finger wheel goes to an application tracking the mouse.
    /// Full-screen applications get the wheel or cursor keys remotely.
    func scrollsLocally(_ target: TerminalScrollTarget) -> Bool {
        guard session.keepsLocalHistory, let state = grid?.terminalInputStateSnapshot(),
              !state.isAlternateBuffer else { return false }
        return target == .history || state.mouseMode == Terminal.MouseMode.off
    }

    /// Exact main-screen local scrollback geometry derived from SwiftTerm's
    /// scroll-invariant snapshot bounds: `top` is `yDisp` in `[0, maxTop]`,
    /// `total` is `maxTop + rows`, and `linesTop` is the absolute row index of `yDisp == 0`.
    func localScrollMetrics() -> (rows: Int, total: Int, top: Int, linesTop: Int)? {
        guard let grid,
              let viewportSnap = grid.terminalContentSnapshot(region: .viewport),
              let originSnap = grid.terminalContentSnapshot(region: .rows(0..<0)) else { return nil }
        let rows = max(1, viewportSnap.dimensions.rows)
        let linesTop = originSnap.capturedRange.lowerBound
        let maxTop = max(0, originSnap.liveTopRow - linesTop)
        let top = max(0, min(maxTop, viewportSnap.capturedRange.lowerBound - linesTop))
        return (rows: rows, total: maxTop + rows, top: top, linesTop: linesTop)
    }

    /// Commits SwiftTerm's local main-screen viewport to exact 0-based `row`.
    func scrollLocally(toRow row: Int) {
        guard let grid else { return }
        grid.cancelPredictions()
        grid.scrollTo(row: max(0, row))
    }

    /// Positive lines reveal older history. Returns which ends the view rests at.
    @discardableResult
    func scrollLocally(_ lines: Int) -> (top: Bool, bottom: Bool) {
        guard let grid else { return (true, true) }
        if lines != 0 {
            grid.cancelPredictions()
            if lines > 0 { grid.scrollUp(lines: lines) } else { grid.scrollDown(lines: -lines) }
        }
        guard grid.canScroll else { return (true, true) }
        let position = grid.scrollPosition
        return (position <= 0, position >= 1)
    }

    public func cancelScroll() {
        gestures?.cancelScroll()
        connection?.cancelScroll()
    }

    // UIKit resolves editing and focus commands before delivering raw presses.
    // Claim its conflicting defaults only while the terminal owns the keyboard.
    // The app's shortcuts continue through the surrounding responder chain.
    public override var keyCommands: [UIKeyCommand]? {
        guard let grid, grid.isFirstResponder, grid.markedTextRange == nil else { return super.keyCommands }
        if inputSuspended {
            let escape = UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(cancelSuspension))
            escape.wantsPriorityOverSystemBehavior = true
            let cancel = UIKeyCommand(input: ".", modifierFlags: .command, action: #selector(cancelSuspension))
            cancel.wantsPriorityOverSystemBehavior = true
            return [escape, cancel]
        }
        var commands = super.keyCommands ?? []
        var bindings: [(String, String, String, UIKeyModifierFlags, TerminalKey.Modifiers)] = [
            ("\t", "Tab", "Tab", [], []), ("\t", "Tab", "Tab", .shift, .shift),
            ("\r", "Enter", "Enter", .shift, .shift), ("\r", "Enter", "Enter", .alternate, .option),
            ("j", "j", "KeyJ", .control, .control),
            (" ", " ", "Space", .control, .control),
        ]
        if toggleMicrophone != nil { bindings.append(("m", "m", "KeyM", .control, .control)) }
        for ch in "acvxzbiu." {
            let name = String(ch)
            bindings.append((name, name, "Key" + name.uppercased(), .command, .command))
        }
        for (input, name, code, flags, mods) in bindings {
            let key = TerminalKey(key: name, code: code, modifiers: mods)
            let clipboard = mods == .command && (name == "v" || name == "c" && grid.hasActiveSelection)
            if !clipboard && isAppShortcut(key) { continue }
            let cmd = UIKeyCommand(input: input, modifierFlags: flags, action: #selector(systemBinding(_:)))
            cmd.wantsPriorityOverSystemBehavior = true
            cmd.allowsAutomaticLocalization = false
            cmd.allowsAutomaticMirroring = false
            commands.append(cmd)
        }
        return commands
    }

    @objc private func cancelSuspension() { onCancelSuspension() }

    @objc private func systemBinding(_ command: UIKeyCommand) {
        guard let grid, grid.isFirstResponder, grid.markedTextRange == nil, let input = command.input else { return }
        if input == "m", command.modifierFlags == .control {
            grid.cancelPredictions()
            toggleMicrophone?()
            return
        }
        if command.modifierFlags == .command {
            if input == "v" { grid.paste(nil); return }
            if input == "a" { grid.cancelPredictions(); grid.selectAll(nil); return }
            if input == "." { send(.init(key: "Escape", code: "Escape")); return }
            if input == "c", grid.hasActiveSelection { grid.cancelPredictions(); grid.copy(nil); return }
            send(.init(key: input, code: "Key" + input.uppercased(), modifiers: .command))
        } else if input == "\r" {
            let enter = TerminalKey(key: "Enter", code: "Enter", modifiers: command.modifierFlags == .shift ? .shift : .option)
            send(grid.accessory?.applyingModifiers(to: enter) ?? enter)
        } else if input == "j" {
            let key = TerminalKey(key: "j", code: "KeyJ", modifiers: .control)
            send(grid.accessory?.applyingModifiers(to: key) ?? key)
        } else if input == "\t" {
            let tab = TerminalKey(key: "Tab", code: "Tab", modifiers: command.modifierFlags.contains(.shift) ? .shift : [])
            send(grid.accessory?.applyingModifiers(to: tab) ?? tab)
        } else {
            send(.init(key: " ", code: "Space", modifiers: .control))
        }
    }

    public override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        grid?.released(presses)
        super.pressesEnded(presses, with: event)
    }

    public override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        grid?.released(presses)
        super.pressesCancelled(presses, with: event)
    }

    public func clearTerminal() {
        guard let grid else { return }
        grid.cancelPredictions()
        grid.clearSelection()
        grid.clearScrollback()
        // Ask the line editor to redraw its prompt. Never inject a shell
        // command or reset the remote terminal's modes.
        if grid.terminalInputStateSnapshot()?.mouseMode == Terminal.MouseMode.off {
            send(.init(key: "l", code: "KeyL", modifiers: .control))
        }
    }

    private var findBar: UIStackView?
    private let query = UITextField()
    private let result = UILabel()

    public func showFind() {
        guard findBar == nil else { query.becomeFirstResponder(); return }
        query.placeholder = "Find in Scrollback"
        query.borderStyle = .roundedRect
        query.autocorrectionType = .no
        query.autocapitalizationType = .none
        query.returnKeyType = .search
        query.clearButtonMode = .whileEditing
        query.removeTarget(self, action: nil, for: .allEvents)
        query.addTarget(self, action: #selector(findNextMatch), for: .editingDidEndOnExit)
        result.font = .preferredFont(forTextStyle: .caption2)
        result.text = nil
        result.setContentCompressionResistancePriority(.required, for: .horizontal)
        func button(_ label: String, _ symbol: String, _ action: @escaping @MainActor () -> Void) -> UIButton {
            let button = UIButton(type: .system, primaryAction: UIAction(image: UIImage(systemName: symbol)) { _ in action() })
            button.accessibilityLabel = label
            button.widthAnchor.constraint(equalToConstant: 38).isActive = true
            return button
        }
        let bar = UIStackView(arrangedSubviews: [query, result,
            button("Previous", "chevron.up") { [weak self] in self?.find(previous: true) },
            button("Next", "chevron.down") { [weak self] in self?.findNextMatch() },
            button("Done", "xmark") { [weak self] in
                guard let self else { return }
                findBar?.removeFromSuperview()
                findBar = nil
                grid?.clearSearch()
                _ = grid?.becomeFirstResponder()
            }])
        findBar = bar
        bar.backgroundColor = .secondarySystemBackground
        bar.isLayoutMarginsRelativeArrangement = true
        bar.directionalLayoutMargins = .init(top: 5, leading: 8, bottom: 5, trailing: 4)
        bar.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(bar)
        NSLayoutConstraint.activate([
            bar.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            bar.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            bar.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
        ])
        query.becomeFirstResponder()
    }

    @objc private func findNextMatch() { find(previous: false) }

    private func find(previous: Bool) {
        guard let grid, let text = query.text, !text.isEmpty else { return }
        let matched = previous ? grid.findPrevious(text) : grid.findNext(text)
        let summary = grid.searchMatchSummary(text)
        result.text = matched ? "\(summary.index)/\(summary.total)" : "No match"
    }

    public var pasteToPane: (@Sendable (String) async -> Void)?

    public func paste(_ text: String) {
        guard active else { return }
        if let undelivered { undelivered(text); return }
        guard !inputSuspended else { return }
        guard !exited else { undeliveredText(text); return }
        grid?.cancelPredictionsForInput(seq: nil)
        cancelScroll()
        if let pasteToPane { connection?.send(.paste { await pasteToPane(text) }) }
        else { grid?.pasteText(text) }
    }
    public func copySelection() -> String? { grid?.getSelection() }
    func selectionCopied(_ text: String) { gestures?.copied(text) }

    func openLink(_ target: String) {
        if let url = TerminalLink.url(target) { onOpenURL(url) }
    }

    private func showBadge(_ visible: Bool) {
        guard visible == badge.isHidden || badge.alpha != (visible ? 1 : 0) else { return }
        let small = UIAccessibility.isReduceMotionEnabled ? CGAffineTransform.identity
            : CGAffineTransform(scaleX: 0.9, y: 0.9)
        if badge.isHidden {
            badge.alpha = 0
            badge.transform = small
            badge.isHidden = false
        }
        UIView.animate(withDuration: 0.25, delay: 0, usingSpringWithDamping: 0.95,
                       initialSpringVelocity: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
            self.badge.alpha = visible ? 1 : 0
            self.badge.transform = visible ? .identity : small
        } completion: { finished in
            if finished && !visible { self.badge.isHidden = true }
        }
    }

    func receive(_ event: SessionEvent) {
        switch event {
        case .title(let title): self.title = title
        case .status(let message):
            if !exited {
                status.text = message?.hasPrefix("Reconnecting.") == true ? "Reconnecting" : message
                reconnect.isHidden = true
                showBadge(message?.isEmpty == false)
            }
        case .bell: flash()
        case .exited(let code, let reason):
            guard !exited else { return }
            cancelScroll()
            exited = true
            grid?.cancelRepeat()
            grid?.cancelPredictions()
            grid?.programStatusProcessExited()
            grid?.resetMousePointerShapes()
            let exit = SessionExit(kind: session.descriptor.kind, code: code, reason: reason)
            exit.log()
            // The app knows whether silent retries were exhausted, including
            // for parked sessions that had no controller when the stream ended.
            if closesQuietly || session.descriptor.kind == .thyra {
                badge.isHidden = true
                break
            }
            status.text = "[exited] " + exit.message
            showBadge(true)
            reconnect.isHidden = false
            UIAccessibility.post(notification: .announcement, argument: status.text)
        case .reset:
            cancelScroll()
            grid?.clearSelection()
            gestures?.terminalReset()
            applyCursor()
        case .inputEcho(let seq): grid?.acknowledgeInput(seq)
        case .scrollPosition(let position):
            inRemoteHistory = position.map { $0.top < $0.maximum } ?? false
            if inRemoteHistory { grid?.cancelPredictions() }
            gestures?.receive(position)
        case .output, .agentState: break
        }
        onEvent(event)
    }

    private func flash() {
        let now = ProcessInfo.processInfo.systemUptime
        guard now - lastBell >= 0.1, let grid else { return }
        lastBell = now
        if hapticBell { UIImpactFeedbackGenerator(style: .soft, view: grid).impactOccurred(intensity: 0.45) }
        let surface: UIView = viewport ?? grid
        let flash = UIView(frame: surface.frame)
        flash.isUserInteractionEnabled = false
        flash.backgroundColor = grid.nativeForegroundColor.withAlphaComponent(0.12)
        view.insertSubview(flash, aboveSubview: surface)
        UIView.animate(withDuration: 0.14, animations: { flash.alpha = 0 }, completion: { _ in flash.removeFromSuperview() })
    }

    public func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
        grid?.cancelPredictions()
        gestures?.appearanceChanged()
        view.setNeedsLayout()
    }
    public func setTerminalTitle(source: TerminalView, title: String) { receive(.title(title)) }
    public func send(source: TerminalView, data: ArraySlice<UInt8>) {
        guard active, !inputSuspended, !exited else { return }
        if data.first != 0x1b { cancelScroll() }
        guard !data.isEmpty, let connection, let grid, grid === source else { return }
        let seq = session.nextInputSequence()
        grid.predictBytes(data, seq: seq)
        connection.send(.bytes(Data(data), seq: seq))
    }
    public func clipboardCopy(source: TerminalView, content: Data) {
        guard let text = String(data: content, encoding: .utf8), gestures?.accepts(text) != false else { return }
        UIPasteboard.general.string = text
    }
    public func requestOpenLink(source: TerminalView, request: TerminalLinkRequest) { openLink(request.link) }
    public func bell(source: TerminalView) { receive(.bell) }
    public func rangeChanged(source: TerminalView, startY: Int, endY: Int) {
        guard source === grid else { return }
        gestures?.frameChanged()
        grid?.predictionFrameChanged()
        scheduleScreenSummary()
    }
    public func scrolled(source: TerminalView, position: Double) {
        if position < 1, source.canScroll { grid?.cancelPredictions() }
        scheduleScreenSummary()
    }
    public func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
}

private extension UIColor {
    convenience init(rgb: UInt32) {
        self.init(red: CGFloat((rgb >> 16) & 255) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
                  blue: CGFloat(rgb & 255) / 255, alpha: 1)
    }
}
#endif
