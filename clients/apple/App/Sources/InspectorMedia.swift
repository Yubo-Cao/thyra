import PDFKit
import SwiftUI

/// Selection rectangles have the same origin and size as the preview viewport.
/// Keep the live view so zoom and scroll position survive annotation and sharing.
@MainActor
enum InspectorMedia: UIViewRepresentable {
    case pdf(PDFView)
    case image(ZoomImageView)

    init?(url: URL, kind: PreviewKind) {
        switch kind {
        case .pdf:
            guard let document = PDFDocument(url: url), !document.isLocked, document.pageCount > 0 else { return nil }
            let view = PDFView()
            view.displayMode = .singlePageContinuous
            view.displayDirection = .vertical
            view.displayBox = .cropBox
            view.document = document
            view.autoScales = true
            self = .pdf(view)
        case .image:
            guard let image = UIImage(contentsOfFile: url.path), image.size.width > 0, image.size.height > 0 else { return nil }
            self = .image(ZoomImageView(image))
        default: return nil
        }
    }

    func makeUIView(context: Context) -> UIView {
        switch self {
        case .pdf(let view): view
        case .image(let view): view
        }
    }
    func updateUIView(_ uiView: UIView, context: Context) {}

    func snip(_ rect: CGRect?) -> InspectorSnip? {
        switch self {
        case .pdf(let view):
            guard let region = PDFRegion(view, selection: rect), let image = region.render() else { return nil }
            return InspectorSnip(image: image, kind: .pdf, page: region.number)
        case .image(let view):
            guard let image = view.crop(rect) else { return nil }
            return InspectorSnip(image: image, kind: .image)
        }
    }
}

struct PDFPageIndicator: View {
    let view: PDFView
    @State private var page = 1

    var body: some View {
        Text("\(page) of \(view.document?.pageCount ?? 0)")
            .font(.caption.monospacedDigit().weight(.medium))
            .padding(.horizontal, 12).padding(.vertical, 6).background(.regularMaterial, in: .capsule)
            .padding(12).allowsHitTesting(false)
            .onAppear { update() }
            .onReceive(NotificationCenter.default.publisher(for: .PDFViewPageChanged, object: view)) { _ in update() }
    }

    private func update() {
        if let current = view.currentPage, let document = view.document { page = document.index(for: current) + 1 }
    }
}

@MainActor
struct PDFRegion {
    let page: PDFPage
    let number: Int
    let rect: CGRect

    init?(_ view: PDFView, selection: CGRect?) {
        guard let document = view.document else { return nil }
        let target: PDFPage?
        if let selection {
            // In continuous mode a drag can cross a gutter. Keep the page with the most overlap.
            func overlap(_ page: PDFPage) -> CGFloat {
                let visible = view.convert(page.bounds(for: .cropBox), from: page).intersection(selection)
                return visible.isEmpty ? 0 : visible.width * visible.height
            }
            target = view.visiblePages.max { overlap($0) < overlap($1) }
        } else {
            target = view.currentPage
        }
        guard let target else { return nil }
        let crop = target.bounds(for: .cropBox)
        let selected = selection.map { view.convert($0, to: target).standardized.intersection(crop) } ?? crop
        guard !selected.isEmpty else { return nil }
        page = target
        number = document.index(for: target) + 1
        rect = selected
    }

    func render() -> UIImage? {
        // PDFPage.draw already rotates and translates to the crop box. Apply that same
        // transform to the clip, then flip UIKit's top-left origin for PDF drawing.
        let clip = rect.applying(page.transform(for: .cropBox)).standardized
        guard !clip.isEmpty, clip.width.isFinite, clip.height.isFinite else { return nil }
        let format = UIGraphicsImageRendererFormat()
        // Bound allocations for oversized posters and engineering drawings.
        format.scale = min(3, 8192 / max(clip.width, clip.height), sqrt(20_000_000 / (clip.width * clip.height)))
        format.opaque = true
        return UIGraphicsImageRenderer(size: clip.size, format: format).image { renderer in
            UIColor.white.setFill()
            renderer.fill(CGRect(origin: .zero, size: clip.size))
            let context = renderer.cgContext
            context.translateBy(x: -clip.minX, y: clip.maxY)
            context.scaleBy(x: 1, y: -1)
            page.draw(with: .cropBox, to: context)
        }
    }
}

final class ZoomImageView: UIScrollView, UIScrollViewDelegate {
    private let photo: UIImageView
    private var viewport = CGSize.zero

    init(_ image: UIImage) {
        photo = UIImageView(image: image)
        super.init(frame: .zero)
        contentInsetAdjustmentBehavior = .never
        delegate = self
        addSubview(photo)
        contentSize = image.size
    }
    required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard viewport != bounds.size, !bounds.isEmpty else { return }
        viewport = bounds.size
        let fit = min(viewport.width / photo.bounds.width, viewport.height / photo.bounds.height)
        maximumZoomScale = max(4, fit * 8)
        minimumZoomScale = fit
        zoomScale = fit
        centerPhoto()
        contentOffset = CGPoint(x: -contentInset.left, y: -contentInset.top)
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { photo }
    func scrollViewDidZoom(_ scrollView: UIScrollView) { centerPhoto() }

    private func centerPhoto() {
        let x = max(0, (bounds.width - photo.frame.width) / 2)
        let y = max(0, (bounds.height - photo.frame.height) / 2)
        contentInset = UIEdgeInsets(top: y, left: x, bottom: y, right: x)
    }

    func crop(_ rect: CGRect?) -> UIImage? {
        guard let image = photo.image else { return nil }
        guard let rect else { return image }
        let visible = rect.offsetBy(dx: bounds.minX, dy: bounds.minY)
        let region = convert(visible, to: photo).intersection(photo.bounds)
        guard !region.isEmpty else { return nil }
        let pixels = region.applying(CGAffineTransform(scaleX: image.scale, y: image.scale)).integral
        if image.imageOrientation == .up, let cropped = image.cgImage?.cropping(to: pixels) {
            return UIImage(cgImage: cropped)
        }
        // UIImage.draw honors EXIF rotation and mirroring without decoding a second full-size bitmap.
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: pixels.size, format: format).image { _ in
            image.draw(in: CGRect(x: -pixels.minX, y: -pixels.minY, width: image.size.width * image.scale,
                                  height: image.size.height * image.scale))
        }
    }
}
