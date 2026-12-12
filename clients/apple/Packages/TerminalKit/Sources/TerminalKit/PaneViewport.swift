#if canImport(UIKit)
import UIKit

/// A preserve-size attachment can be much larger than the detail column.
/// Scale its canvas, leaving SwiftTerm in untransformed cell coordinates
/// for hit testing, selection, IME placement and Metal's drawable size.
@MainActor
final class PaneViewport: UIScrollView {
    private let canvas = UIView()
    private let grid: TerminalGridView
    private var extent = PaneExtent()
    private var requested: TerminalFontSet?

    init(grid: TerminalGridView) {
        self.grid = grid
        super.init(frame: .zero)
        contentInsetAdjustmentBehavior = .never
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
        if !grid.bounds.contains(tap.location(in: grid)) { _ = grid.becomeFirstResponder() }
    }

    func fit(_ extent: PaneExtent) {
        let smaller = extent.rows < self.extent.rows || extent.columns < self.extent.columns
        self.extent = extent
        if smaller, let requested { apply(requested) }
        setNeedsLayout()
        layoutIfNeeded()
    }

    func apply(_ fonts: TerminalFontSet) {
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
        let zoom = requested.normal.pointSize / TerminalAppearance().fontSize
        let scale = min(requested.normal.pointSize / grid.font.pointSize,
                        zoom * min(bounds.width / size.width, bounds.height / size.height))
        canvas.transform = CGAffineTransform(scaleX: scale, y: scale)
        let content = CGSize(width: size.width * scale, height: size.height * scale)
        if contentSize != content { contentSize = content }
    }

    private func canvasSize() -> CGSize {
        let dims = grid.terminalDimensions
        guard dims.cols > 0, dims.rows > 0 else { return .zero }
        let natural = grid.getOptimalFrameSize().size
        let cell = CGSize(width: natural.width / CGFloat(dims.cols), height: natural.height / CGFloat(dims.rows))
        // Keep the unused portion of the grid small. A delta can grow it
        // before parsing if the server previously trimmed trailing blanks.
        return extent.rows == 0 ? bounds.size : CGSize(
            width: max(2, CGFloat(extent.columns)) * cell.width,
            height: max(2, CGFloat(extent.rows)) * cell.height)
    }
}
#endif
