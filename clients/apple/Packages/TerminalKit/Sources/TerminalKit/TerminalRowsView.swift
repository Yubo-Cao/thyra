#if canImport(UIKit)
import UIKit

/// Rows of cells drawn to match the engine's own pixels, so that a cover made
/// of them can come and go unseen. One view for many runs: a label for each
/// would be too slow in a scroll.
final class TerminalRowsView: UIView {
    struct Run {
        let frame: CGRect, background: UIColor?, text: NSAttributedString?, centered: Bool
    }

    var runs: [Run] = []
    /// The baseline's distance from the bottom of a row.
    var baseline: CGFloat = 0
    /// Of a line in a table, in pixels.
    var thickness: CGFloat = 1

    override func draw(_ rect: CGRect) {
        guard let context = UIGraphicsGetCurrentContext() else { return }
        for run in runs {
            guard let background = run.background, background != backgroundColor else { continue }
            background.setFill()
            context.fill(run.frame)
        }
        context.textMatrix = CGAffineTransform(scaleX: 1, y: -1)
        for run in runs {
            guard let text = run.text, text.length > 0 else { continue }
            let attributes = text.attributes(at: 0, effectiveRange: nil)
            (attributes[.foregroundColor] as? UIColor)?.set()
            let line = CTLineCreateWithAttributedString(text)
            if attributes[.underlineStyle] != nil || attributes[.strikethroughStyle] != nil {
                context.textPosition = CGPoint(x: run.frame.minX, y: run.frame.maxY - baseline)
                CTLineDraw(line, context)
            } else if run.centered {
                draw(wide: line, in: run.frame, context)
            } else {
                draw(line, of: text.string as NSString, in: run.frame, context)
            }
        }
    }

    private var scale: CGFloat { max(1, traitCollection.displayScale) }

    private func parts(_ line: CTLine) -> [(font: CTFont, glyphs: [CGGlyph], places: [CGPoint], indices: [CFIndex])] {
        (CTLineGetGlyphRuns(line) as? [CTRun] ?? []).compactMap { run in
            let count = CTRunGetGlyphCount(run), all = CFRange(location: 0, length: count)
            var glyphs = [CGGlyph](repeating: 0, count: count), places = [CGPoint](repeating: .zero, count: count)
            var indices = [CFIndex](repeating: 0, count: count)
            CTRunGetGlyphs(run, all, &glyphs)
            CTRunGetPositions(run, all, &places)
            CTRunGetStringIndices(run, all, &indices)
            guard let font = (CTRunGetAttributes(run) as NSDictionary)[kCTFontAttributeName] else { return nil }
            return (font as! CTFont, glyphs, places, indices)
        }
    }

    /// Every glyph starts at its cell and on a whole pixel, as the font's own
    /// advances would drift off the grid.
    private func draw(_ line: CTLine, of text: NSString, in frame: CGRect, _ context: CGContext) {
        let cell = CGRect(x: 0, y: frame.minY, width: frame.width / CGFloat(text.length), height: frame.height)
        for part in parts(line) {
            var glyphs: [CGGlyph] = [], places: [CGPoint] = []
            for (glyph, index) in zip(part.glyphs, part.indices) {
                let x = ((frame.minX + CGFloat(index) * cell.width) * scale).rounded() / scale
                if draw(text.character(at: index), in: cell.offsetBy(dx: x, dy: 0), context) { continue }
                glyphs.append(glyph)
                places.append(CGPoint(x: x, y: baseline - frame.maxY))
            }
            context.textPosition = .zero
            CTFontDrawGlyphs(part.font, glyphs, places, glyphs.count, context)
        }
    }

    /// A wide glyph is centered in its two cells, and shrinks if it is larger.
    private func draw(wide line: CTLine, in frame: CGRect, _ context: CGContext) {
        let width = CTLineGetTypographicBounds(line, nil, nil, nil)
        for part in parts(line) {
            let ink = CTFontGetBoundingRectsForGlyphs(part.font, .default, part.glyphs, nil, part.glyphs.count)
            // The engine measures an emoji larger than its picture is.
            let emoji = CTFontGetSymbolicTraits(part.font).contains(.traitColorGlyphs)
            let slot = emoji ? 0.77 : 1
            let fit = ink.width > 0 && ink.height > 0
                ? max(0.1, min(emoji ? 0.77 : 1, slot * frame.width / ink.width, slot * frame.height / ink.height)) : 1
            let x = ((frame.minX + (frame.width - width * fit) / 2) * scale).rounded() / scale
            let y = fit < 1 ? frame.midY + ink.midY * fit : frame.maxY - baseline
            context.saveGState()
            context.translateBy(x: x, y: y)
            context.scaleBy(x: fit, y: fit)
            context.textPosition = .zero
            CTFontDrawGlyphs(part.font, part.glyphs, part.places, part.glyphs.count, context)
            context.restoreGState()
        }
    }

    /// Lines and blocks fill their cell in the engine, whatever the font has.
    private func draw(_ character: unichar, in cell: CGRect, _ context: CGContext) -> Bool {
        let size = CGSize(width: (cell.width * scale).rounded(), height: (cell.height * scale).rounded())
        func fill(_ x: CGFloat, _ y: CGFloat, _ right: CGFloat, _ bottom: CGFloat) {
            context.fill(CGRect(x: cell.minX + x / scale, y: cell.minY + y / scale, width: (right - x) / scale, height: (bottom - y) / scale))
        }
        let left = ((size.width - thickness) / 2).rounded(.down), top = ((size.height - thickness) / 2).rounded(.down)
        let sides: (up: Bool, right: Bool, down: Bool, left: Bool)
        switch character {
        case 0x2500: sides = (false, true, false, true)
        case 0x2502: sides = (true, false, true, false)
        case 0x250c, 0x256d: sides = (false, true, true, false)
        case 0x2510, 0x256e: sides = (false, false, true, true)
        case 0x2514, 0x2570: sides = (true, true, false, false)
        case 0x2518, 0x256f: sides = (true, false, false, true)
        case 0x251c: sides = (true, true, true, false)
        case 0x2524: sides = (true, false, true, true)
        case 0x252c: sides = (false, true, true, true)
        case 0x2534: sides = (true, true, false, true)
        case 0x253c: sides = (true, true, true, true)
        case 0x2588: fill(0, 0, size.width, size.height); return true
        case 0x2591...0x2593:
            context.saveGState()
            context.setAlpha(CGFloat(character - 0x2590) / 4)
            fill(0, 0, size.width, size.height)
            context.restoreGState()
            return true
        default: return false
        }
        if (0x256d...0x2570).contains(character) {
            let center = CGPoint(x: left + thickness / 2, y: top + thickness / 2)
            let side = min(size.width, size.height)
            let path = CGMutablePath()
            path.move(to: CGPoint(x: center.x, y: sides.up ? 0 : size.height))
            path.addArc(tangent1End: center, tangent2End: CGPoint(x: sides.left ? 0 : size.width, y: center.y),
                        radius: max(0, min((side - thickness) / 2, side * 0.3)))
            path.addLine(to: CGPoint(x: sides.left ? 0 : size.width, y: center.y))
            context.saveGState()
            context.translateBy(x: cell.minX, y: cell.minY)
            context.scaleBy(x: 1 / scale, y: 1 / scale)
            context.setLineWidth(thickness)
            context.addPath(path)
            context.strokePath()
            context.restoreGState()
            return true
        }
        if sides.left { fill(0, top, left + thickness, top + thickness) }
        if sides.right { fill(left, top, size.width, top + thickness) }
        if sides.up { fill(left, 0, left + thickness, top + thickness) }
        if sides.down { fill(left, top, left + thickness, size.height) }
        return true
    }
}
#endif
