import PencilKit
import SwiftUI

struct SnipCanvas: UIViewRepresentable {
    let image: UIImage
    let ink: SnipInk

    func makeUIView(context: Context) -> Board { Board(image: image, ink: ink) }
    func updateUIView(_ view: Board, context: Context) {}
    static func dismantleUIView(_ view: Board, coordinator: ()) { view.disconnect() }

    final class Board: UIView, PKToolPickerObserver, PKCanvasViewDelegate {
        let ink: SnipInk
        let paper: UIImageView
        let picker = PKToolPicker()

        init(image: UIImage, ink: SnipInk) {
            self.ink = ink
            paper = UIImageView(image: image)
            super.init(frame: .zero)
            clipsToBounds = true
            addSubview(paper)
            paper.isUserInteractionEnabled = true
            paper.backgroundColor = .white
            let canvas = ink.canvas
            paper.addSubview(canvas)
            canvas.backgroundColor = .clear
            canvas.isOpaque = false
            canvas.isScrollEnabled = false
            canvas.drawingPolicy = .anyInput
            canvas.delegate = self
            canvas.accessibilityIdentifier = "snip.canvas"
            // PencilKit's adaptive ink must match the exported colors over the fixed artwork.
            canvas.overrideUserInterfaceStyle = .light
            picker.colorUserInterfaceStyle = .light
            picker.addObserver(canvas)
            picker.addObserver(self)
        }
        required init?(coder: NSCoder) { fatalError() }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window != nil {
                picker.setVisible(true, forFirstResponder: ink.canvas)
                ink.canvas.becomeFirstResponder()
            }
        }

        func disconnect() {
            picker.setVisible(false, forFirstResponder: ink.canvas)
            picker.removeObserver(ink.canvas)
            picker.removeObserver(self)
            ink.canvas.resignFirstResponder()
        }

        func toolPickerFramesObscuredDidChange(_ toolPicker: PKToolPicker) { setNeedsLayout() }
        func toolPickerVisibilityDidChange(_ toolPicker: PKToolPicker) { setNeedsLayout() }

        override func layoutSubviews() {
            super.layoutSubviews()
            guard let image = paper.image, !bounds.isEmpty else { return }
            var available = bounds
            let covered = picker.frameObscured(in: self).intersection(bounds)
            if !covered.isEmpty {
                if covered.width >= bounds.width * 0.8 { available.size.height -= covered.height }
                else if covered.height >= bounds.height * 0.8 {
                    available.size.width -= covered.width
                    if covered.minX == 0 { available.origin.x += covered.width }
                }
            }
            guard !available.isEmpty else { return }
            // Keep one drawing coordinate system, including when the keyboard changes
            // the sheet size. Scale both layers together without rewriting undo history.
            let canvas = ink.canvas
            if canvas.bounds.isEmpty {
                let fit = min(available.width / image.size.width, available.height / image.size.height)
                paper.bounds.size = CGSize(width: image.size.width * fit, height: image.size.height * fit)
                canvas.frame = paper.bounds
            }
            let scale = min(available.width / paper.bounds.width, available.height / paper.bounds.height)
            paper.transform = CGAffineTransform(scaleX: scale, y: scale)
            paper.center = CGPoint(x: available.midX, y: available.midY)
        }

        func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) {
            DispatchQueue.main.async { [weak self] in self?.ink.updateHistory() }
        }
    }
}

@MainActor @Observable final class SnipInk {
    let canvas = PKCanvasView()
    var hasInk = false
    var canUndo = false
    var canRedo = false

    func updateHistory() {
        hasInk = !canvas.drawing.strokes.isEmpty
        canUndo = canvas.undoManager?.canUndo == true
        canRedo = canvas.undoManager?.canRedo == true
    }

    func replace(with drawing: PKDrawing) {
        let old = canvas.drawing
        canvas.undoManager?.registerUndo(withTarget: self) { ink in ink.replace(with: old) }
        canvas.drawing = drawing
        updateHistory()
    }

    /// Only rasterize the inked portion. A short stroke on a large photo should
    /// not require another transparent bitmap the size of the entire photo.
    @concurrent static func png(_ image: UIImage, drawing: PKDrawing, viewport: CGRect) async -> Data {
        let ink = drawing.bounds.intersection(viewport)
        if ink.isEmpty, image.imageOrientation == .up, let data = image.pngData() { return data }
        let format = UIGraphicsImageRendererFormat()
        format.scale = image.scale
        format.preferredRange = .standard
        return UIGraphicsImageRenderer(size: image.size, format: format).pngData { _ in
            image.draw(in: CGRect(origin: .zero, size: image.size))
            guard !ink.isEmpty else { return }
            let scale = image.size.width / viewport.width
            let target = ink.offsetBy(dx: -viewport.minX, dy: -viewport.minY)
                .applying(CGAffineTransform(scaleX: scale, y: scale))
            UITraitCollection(userInterfaceStyle: .light).performAsCurrent {
                drawing.image(from: ink, scale: scale * image.scale).draw(in: target)
            }
        }
    }
}
