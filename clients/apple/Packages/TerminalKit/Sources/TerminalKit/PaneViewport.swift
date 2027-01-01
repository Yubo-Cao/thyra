#if canImport(UIKit)
import SessionKit
import UIKit

/// A preserve-size attachment can be much larger than the detail column.
/// Scale its canvas, leaving SwiftTerm in untransformed cell coordinates
/// for hit testing, selection, IME placement and Metal's drawable size.
@MainActor
final class PaneViewport: UIScrollView {
    override var editingInteractionConfiguration: UIEditingInteractionConfiguration { .none }

    private let canvas = UIView()
    private let grid: TerminalGridView
    private var extent = PaneExtent()
    // Use scroll insets so the overlay can never affect localSize or
    // the size we send when the server hands the pane back to us.
    var overlayHeight: CGFloat = 0 {
        didSet {
            guard overlayHeight != oldValue else { return }
            let atTop = contentOffset.y <= -oldValue + 0.5
            contentInset.top = overlayHeight
            if atTop || contentOffset.y < -overlayHeight { contentOffset.y = -overlayHeight }
        }
    }
    var remoteSize: TerminalSize? {
        didSet {
            guard oldValue != remoteSize else { return }
            revealCursor = true
            if let requested { apply(requested) }
        }
    }
    private var columns: CGFloat { CGFloat(max(2, remoteSize?.columns ?? extent.columns)) }
    private var rows: CGFloat { CGFloat(max(2, remoteSize?.rows ?? extent.rows)) }
    private var requested: TerminalFontSet?
    private var localFont: UIFont?
    private var followBase: CGFloat?
    private var revealCursor = false
    private var lastBoundsSize = CGSize.zero
    private var composerOrigin: CGFloat?
    private var composerLimit: CGFloat?
    private var composerSize = CGSize.zero

    func needsComposerUpdate(inset: CGFloat) -> Bool {
        contentInset.bottom != inset || (inset > 0 && composerSize != bounds.size)
    }

    /// Change the scrollable window, never the canvas, grid or backing store.
    /// Only follow a changing guide; repeated layout during a pan must not
    /// drag the user back to the input box.
    func composerKeyboard(inset: CGFloat, promptBottom: CGFloat?) {
        guard needsComposerUpdate(inset: inset) else { return }
        composerSize = bounds.size
        let old = contentOffset.y
        if inset <= 0 {
            contentInset.bottom = 0
            if let composerOrigin { contentOffset.y = composerOrigin }
            composerOrigin = nil
            composerLimit = nil
            return
        }
        let origin = composerOrigin ?? old
        composerOrigin = origin
        let edge = promptBottom.map { $0 + old - origin } ?? bounds.height
        let travel = PaneKeyboardSizing.shift(promptBottom: edge, height: bounds.height, inset: inset,
                                              scale: traitCollection.displayScale)
        contentInset.bottom = inset
        composerLimit = origin + travel
        contentOffset.y = origin + travel
    }

    static func cellSize(font: UIFont, pixels: CGFloat) -> CGSize {
        CGSize(width: max(1, ("W".size(withAttributes: [.font: font]).width * pixels).rounded() / pixels),
               height: max(1, ceil(CTFontGetAscent(font) + CTFontGetDescent(font) + CTFontGetLeading(font))))
    }

    var cursorBottom: CGFloat {
        guard let cursor = extent.cursor else { return bounds.height }
        return min(bounds.height, CGFloat(cursor.row) * rowHeight - contentOffset.y)
    }

    var stageScale: CGFloat? { didSet { if stageScale != oldValue { setNeedsLayout() } } }

    var localSize: TerminalSize {
        let pixels = max(1, traitCollection.displayScale)
        let font = localFont ?? grid.font
        // Match SwiftTerm's pixel-snapped iOS metrics, including when the
        // displayed font has a follower floor or a smaller backing texture.
        let cell = Self.cellSize(font: font, pixels: pixels)
        return TerminalSize(columns: max(2, Int(bounds.width / cell.width)), rows: max(2, Int(bounds.height / cell.height)),
                            pixelWidth: Int((bounds.width * pixels).rounded()), pixelHeight: Int((bounds.height * pixels).rounded()))
    }

    var rowHeight: CGFloat { max(1, contentSize.height / rows) }
    var scrolling = false

    /// The canvas can be scaled independently of SwiftTerm's backing texture.
    /// A translation in viewport points keeps input coordinates, layout and
    /// the negotiated terminal size stable between whole-row repaints.
    func presentScroll(_ lines: Double) {
        let pixels = max(1, traitCollection.displayScale)
        let y = (lines * rowHeight * pixels).rounded() / pixels
        if canvas.layer.position.y != y { canvas.layer.position.y = y }
    }

    /// A cover in grid coordinates, scaled and panned with the grid.
    func hostOverlay(_ overlay: UIView, above view: UIView) {
        canvas.insertSubview(overlay, aboveSubview: view)
    }

    /// One continuous drag can cross either end of an oversized shared pane.
    /// Leave horizontal scrolling to UIKit and pass only vertical overflow on.
    func panVertically(_ points: CGFloat) -> CGFloat {
        let first = -contentInset.top
        let last = max(first, composerLimit ?? (contentSize.height - bounds.height + contentInset.bottom))
        guard last > first else { return points }
        let old = contentOffset.y
        let next = min(last, max(first, old - points))
        if next != old { contentOffset.y = next }
        return points + next - old
    }

    init(grid: TerminalGridView) {
        self.grid = grid
        super.init(frame: .zero)
        contentInsetAdjustmentBehavior = .never
        isDirectionalLockEnabled = true
        panGestureRecognizer.maximumNumberOfTouches = 1
        grid.panGestureRecognizer.require(toFail: panGestureRecognizer)
        addSubview(canvas)
        canvas.addSubview(grid)
        canvas.layer.anchorPoint = .zero
        canvas.layer.position = .zero
        // A tap in the letterbox should still bring up the keyboard.
        let tap = UITapGestureRecognizer(target: self, action: #selector(focus))
        tap.cancelsTouchesInView = false
        addGestureRecognizer(tap)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    @objc private func focus(_ tap: UITapGestureRecognizer) {
        if !grid.bounds.contains(tap.location(in: grid)) { grid.focusFromTap() }
    }

    func fit(_ extent: PaneExtent) {
        let smaller = extent.rows < self.extent.rows || extent.columns < self.extent.columns
        if self.extent.cursor != extent.cursor {
            revealCursor = true
            if grid.host?.active == true, grid.host?.staged == true { grid.host?.parent?.view.setNeedsLayout() }
        }
        self.extent = extent
        if smaller, let requested { apply(requested) }
        setNeedsLayout()
        layoutIfNeeded()
    }

    func apply(_ appearance: TerminalAppearance, following: Bool) {
        let local = TerminalFontSet(appearance)
        localFont = local.normal
        followBase = following ? (followBase ?? local.normal.pointSize) : nil
        var displayed = appearance
        displayed.fontSize = appearance.paneFontSize(following: following, phone: traitCollection.userInterfaceIdiom == .phone)
        apply(displayed == appearance ? local : TerminalFontSet(displayed))
    }

    private func apply(_ fonts: TerminalFontSet) {
        if requested?.normal != fonts.normal {
            if scrolling { grid.host?.cancelScroll() }
            revealCursor = true
        }
        requested = fonts
        // SwiftTerm normally resizes the buffer synchronously against the
        // old frame when setting a font. A larger font would temporarily
        // shrink the grid and discard the right and bottom of the pane.
        // Measure first, then install the new grid frame in one layout.
        if grid.font != fonts.normal {
            grid.frame = .zero
            fonts.apply(to: grid)
        }
        setNeedsLayout()
        layoutIfNeeded()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.width > 0, bounds.height > 0 else { return }
        guard let requested else { return }
        // A pan or scale changes the prompt's controller-space rectangle
        // without necessarily causing terminal damage.
        defer { grid.host?.scheduleScreenSummary() }
        var size = canvasSize()
        // The composited layer can be small while its backing texture is
        // enormous. Bound the drawable even at maximum pinch on a 3x phone.
        let pixels = traitCollection.displayScale
        while grid.font.pointSize > 1 && (max(size.width, size.height) * pixels > 8192
            || size.width * size.height * pixels * pixels > 18_000_000) {
            let smaller = TerminalFontSet(resizing: grid.font, to: max(1, floor(grid.font.pointSize * 0.75)))
            grid.frame = .zero
            smaller.apply(to: grid)
            size = canvasSize()
        }
        guard size.width > 0, size.height > 0 else { return }
        if canvas.bounds.size != size || grid.frame.size != size {
            canvas.bounds.size = size
            grid.frame = canvas.bounds
            grid.layoutIfNeeded()
        }
        // Scale a follower's complete canvas, leaving the remote grid and
        // hit-test coordinates intact. Pinching zooms from that initial fit.
        var scale = requested.normal.pointSize / grid.font.pointSize
        if let stageScale { scale *= stageScale }
        else if let followBase, let localFont, remoteSize != nil {
            let zoom = localFont.pointSize / followBase
            let fit = min(bounds.width / size.width, max(1, bounds.height - overlayHeight) / size.height)
            scale = min(scale, fit * zoom)
        }
        let transform = CGAffineTransform(scaleX: scale, y: scale)
        if canvas.transform != transform { canvas.transform = transform }
        let content = CGSize(width: size.width * scale, height: size.height * scale)
        if contentSize != content { contentSize = content }
        if lastBoundsSize != bounds.size {
            if scrolling { grid.host?.cancelScroll() }
            lastBoundsSize = bounds.size
            revealCursor = true
        }
        // Manual panning must survive repaints with a stationary cursor.
        if scrolling || composerOrigin != nil { revealCursor = false; return }
        guard revealCursor, !isDragging, !isDecelerating else { return }
        revealCursor = false
        guard let cursor = extent.cursor else { return }
        let width = content.width / columns
        let height = content.height / rows
        let rect = CGRect(x: CGFloat(cursor.column - 1) * width, y: CGFloat(cursor.row - 1) * height,
                          width: width, height: height)
        if rect.minY < bounds.minY + overlayHeight {
            contentOffset.y = max(-overlayHeight, rect.minY - overlayHeight)
        }
        if !bounds.contains(rect) { scrollRectToVisible(rect, animated: false) }
    }

    private func canvasSize() -> CGSize {
        let dims = grid.terminalDimensions
        guard dims.cols > 0, dims.rows > 0 else { return .zero }
        let natural = grid.getOptimalFrameSize().size
        let cell = CGSize(width: natural.width / CGFloat(dims.cols), height: natural.height / CGFloat(dims.rows))
        // Fall back to painted bounds for engines without frame metadata.
        if remoteSize == nil && extent.rows == 0 { return bounds.size }
        return CGSize(width: columns * cell.width, height: rows * cell.height)
    }
}
#endif
