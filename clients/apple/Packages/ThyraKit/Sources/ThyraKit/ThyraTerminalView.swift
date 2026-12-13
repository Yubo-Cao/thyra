#if canImport(UIKit)
import CoreText
import UIKit

@MainActor
public final class ThyraTerminalView: UIView {
    public var screen = ThyraTerminal() {
        didSet {
            if oldValue.rows.count != screen.rows.count || oldValue.width != screen.width {
                invalidateIntrinsicContentSize()
            }
            updateBlinkTask()
            setNeedsDisplay()
        }
    }

    public var font = UIFont.monospacedSystemFont(ofSize: 15, weight: .regular) {
        didSet {
            invalidateIntrinsicContentSize()
            setNeedsDisplay()
        }
    }

    public var onKey: ((ThyraProtocol.Key) -> Void)?
    public override var canBecomeFirstResponder: Bool { onKey != nil }

    public var cellSize: CGSize {
        let font = CTFontCreateWithName(font.fontName as CFString, font.pointSize, nil)
        var character: UniChar = 77 // M
        var glyph = CGGlyph()
        CTFontGetGlyphsForCharacters(font, &character, &glyph, 1)
        let width = CTFontGetAdvancesForGlyphs(font, .horizontal, &glyph, nil, 1)
        return CGSize(width: width, height: ceil(CTFontGetAscent(font) + CTFontGetDescent(font) + CTFontGetLeading(font)))
    }

    public override var intrinsicContentSize: CGSize {
        let size = cellSize
        return CGSize(width: size.width * CGFloat(screen.width), height: size.height * CGFloat(screen.rows.count))
    }

    private var blinkTask: Task<Void, Never>?
    private var blinkOn = true

    public override func didMoveToWindow() {
        super.didMoveToWindow()
        updateBlinkTask()
    }

    private func updateBlinkTask() {
        let blinks = (screen.cursor.isVisible && screen.cursor.shape.blinks) ||
            screen.rows.contains { $0.contains { $0.attributes.contains(.blink) } }
        guard window != nil, blinks else {
            blinkTask?.cancel()
            blinkTask = nil
            blinkOn = true
            return
        }
        guard blinkTask == nil else { return }
        blinkTask = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
                guard let self, !Task.isCancelled else { return }
                self.blinkOn.toggle()
                self.setNeedsDisplay()
            }
        }
    }

    public override func draw(_ rect: CGRect) {
        guard let context = UIGraphicsGetCurrentContext() else { return }
        let size = cellSize
        guard size.width > 0, size.height > 0 else { return }
        let foreground = UIColor(white: 0.9, alpha: 1)
        let background = UIColor(white: 0.07, alpha: 1)
        context.setFillColor(background.cgColor)
        context.fill(rect)

        let fonts = [
            makeFont([]), makeFont(.traitBold), makeFont(.traitItalic), makeFont([.traitBold, .traitItalic]),
        ]
        let baseline = ceil(CTFontGetAscent(fonts[0]))
        let cursor = screen.cursor
        let cursorRect = CGRect(x: CGFloat(cursor.column) * size.width, y: CGFloat(cursor.row) * size.height,
                                width: size.width, height: size.height)
        let showsCursor = cursor.isVisible && (!cursor.shape.blinks || blinkOn)
        var cursorCell: (ThyraTerminal.Cell, CGRect)?
        for (y, row) in screen.rows.enumerated() {
            let top = CGFloat(y) * size.height
            guard top < rect.maxY, top + size.height > rect.minY else { continue }
            for cell in row {
                let box = CGRect(x: CGFloat(cell.column) * size.width, y: top,
                                 width: CGFloat(cell.width) * size.width, height: size.height)
                guard rect.intersects(box) else { continue }
                var ink = Self.color(cell.foreground, standard: foreground)
                var paper = Self.color(cell.background, standard: background)
                if cell.attributes.contains(.reverse) { swap(&ink, &paper) }
                if paper != background {
                    context.setFillColor(paper.cgColor)
                    context.fill(box)
                }
                if showsCursor && y == cursor.row && (cell.column..<(cell.column + cell.width)).contains(cursor.column) {
                    cursorCell = (cell, box)
                }
                drawGlyph(cell, in: box, color: ink, fonts: fonts, baseline: baseline, context: context)
            }
        }

        guard showsCursor, rect.intersects(cursorRect) else { return }
        context.setFillColor(foreground.cgColor)
        switch cursor.shape {
        case .blinkingBlock, .block:
            context.fill(cursorRect)
            if let (cell, box) = cursorCell {
                context.saveGState()
                context.clip(to: cursorRect)
                drawGlyph(cell, in: box, color: background, fonts: fonts, baseline: baseline, context: context)
                context.restoreGState()
            }
        case .blinkingUnderline, .underline:
            context.fill(CGRect(x: cursorRect.minX, y: cursorRect.maxY - 2, width: cursorRect.width, height: 2))
        case .blinkingBar, .bar:
            context.fill(CGRect(x: cursorRect.minX, y: cursorRect.minY, width: 2, height: cursorRect.height))
        }
    }

    private func makeFont(_ traits: UIFontDescriptor.SymbolicTraits) -> CTFont {
        let descriptor = font.fontDescriptor.withSymbolicTraits(font.fontDescriptor.symbolicTraits.union(traits))
        let variant = descriptor.map { UIFont(descriptor: $0, size: font.pointSize) } ?? font
        return CTFontCreateWithName(variant.fontName as CFString, variant.pointSize, nil)
    }

    private func drawGlyph(
        _ cell: ThyraTerminal.Cell, in rect: CGRect, color: UIColor,
        fonts: [CTFont], baseline: CGFloat, context: CGContext
    ) {
        guard !cell.attributes.contains(.hidden), !cell.attributes.contains(.blink) || blinkOn else { return }
        let ink = cell.attributes.contains(.dim) ? color.withAlphaComponent(0.55) : color
        let fontIndex = (cell.attributes.contains(.bold) ? 1 : 0) + (cell.attributes.contains(.italic) ? 2 : 0)
        context.saveGState()
        context.clip(to: rect)
        if cell.character != " " {
            let text = NSAttributedString(string: String(cell.character), attributes: [
                NSAttributedString.Key(kCTFontAttributeName as String): fonts[fontIndex],
                NSAttributedString.Key(kCTForegroundColorAttributeName as String): ink.cgColor,
            ])
            let line = CTLineCreateWithAttributedString(text)
            let advance = CGFloat(CTLineGetTypographicBounds(line, nil, nil, nil))
            // Keep the grid fixed even when Core Text picks a proportional fallback glyph.
            context.saveGState()
            context.translateBy(x: rect.minX + max(0, (rect.width - advance) / 2), y: rect.minY + baseline)
            context.scaleBy(x: 1, y: -1)
            context.textMatrix = .identity
            context.textPosition = .zero
            CTLineDraw(line, context)
            context.restoreGState()
        }
        context.setStrokeColor(ink.cgColor)
        context.setLineWidth(1)
        if let underline = cell.underline ?? (cell.hyperlink == nil ? nil : .single) {
            drawUnderline(underline, in: rect, y: min(rect.maxY - 1.5, rect.minY + baseline + 1.5), context: context)
        }
        if cell.attributes.contains(.strike) {
            let y = rect.minY + baseline - CTFontGetXHeight(fonts[fontIndex]) / 2
            context.strokeLineSegments(between: [CGPoint(x: rect.minX, y: y), CGPoint(x: rect.maxX, y: y)])
        }
        context.restoreGState()
    }

    private func drawUnderline(
        _ style: ThyraTerminal.Underline, in rect: CGRect, y: CGFloat, context: CGContext
    ) {
        context.saveGState()
        switch style {
        case .curly:
            context.move(to: CGPoint(x: rect.minX, y: y))
            for x in stride(from: rect.minX, to: rect.maxX, by: 4) {
                context.addQuadCurve(to: CGPoint(x: x + 2, y: y), control: CGPoint(x: x + 1, y: y - 2))
                context.addQuadCurve(to: CGPoint(x: x + 4, y: y), control: CGPoint(x: x + 3, y: y + 2))
            }
            context.strokePath()
        case .single, .double, .dotted, .dashed:
            if style == .dotted { context.setLineDash(phase: 0, lengths: [1, 1]) }
            if style == .dashed { context.setLineDash(phase: 0, lengths: [3, 2]) }
            context.strokeLineSegments(between: [CGPoint(x: rect.minX, y: y), CGPoint(x: rect.maxX, y: y)])
            if style == .double {
                context.strokeLineSegments(between: [CGPoint(x: rect.minX, y: y - 2), CGPoint(x: rect.maxX, y: y - 2)])
            }
        }
        context.restoreGState()
    }

    private static let ansiPalette: [UInt32] = [
        0x000000, 0xCD3131, 0x0DBC79, 0xE5E510, 0x2472C8, 0xBC3FBC, 0x11A8CD, 0xE5E5E5,
        0x666666, 0xF14C4C, 0x23D18B, 0xF5F543, 0x3B8EEA, 0xD670D6, 0x29B8DB, 0xFFFFFF,
    ]

    private static func color(_ color: ThyraTerminal.Color, standard: UIColor) -> UIColor {
        func rgb(_ r: UInt8, _ g: UInt8, _ b: UInt8) -> UIColor {
            UIColor(red: CGFloat(r) / 255, green: CGFloat(g) / 255, blue: CGFloat(b) / 255, alpha: 1)
        }
        switch color {
        case .standard:
            return standard
        case .rgb(let r, let g, let b):
            return rgb(r, g, b)
        case .indexed(let index) where index < 16:
            let value = ansiPalette[Int(index)]
            return rgb(UInt8(value >> 16), UInt8(truncatingIfNeeded: value >> 8), UInt8(truncatingIfNeeded: value))
        case .indexed(let index) where index < 232:
            let n = Int(index) - 16
            let levels: [UInt8] = [0, 95, 135, 175, 215, 255]
            return rgb(levels[n / 36], levels[n / 6 % 6], levels[n % 6])
        case .indexed(let index):
            let gray = 8 + (index - 232) * 10
            return rgb(gray, gray, gray)
        }
    }

    public override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        super.pressesBegan(forwardUnhandled(presses, kind: .press), with: event)
    }

    public override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        super.pressesEnded(forwardUnhandled(presses, kind: .release), with: event)
    }

    private func forwardUnhandled(_ presses: Set<UIPress>, kind: ThyraProtocol.Key.Kind) -> Set<UIPress> {
        guard let onKey else { return presses }
        return presses.filter { press in
            guard let key = press.key, let mapped = ThyraProtocol.Key(key, kind: kind) else { return true }
            onKey(mapped)
            return false
        }
    }
}

extension ThyraProtocol.Key {
    @MainActor public init?(_ key: UIKey, kind: Kind = .press) {
        self.init(usage: key.keyCode, characters: key.characters,
                  unmodified: key.charactersIgnoringModifiers, modifiers: key.modifierFlags, kind: kind)
    }

    @MainActor public init?(
        usage: UIKeyboardHIDUsage, characters: String, unmodified: String,
        modifiers: UIKeyModifierFlags, kind: Kind = .press
    ) {
        var mods = 0
        if modifiers.contains(.shift) { mods |= 1 }
        if modifiers.contains(.control) { mods |= 2 }
        if modifiers.contains(.alternate) { mods |= 4 }
        if modifiers.contains(.command) { mods |= 8 }
        let key: Name
        var char: String?
        var fn: Int?
        var shifted: String?
        var text: String?

        let code = usage.rawValue
        switch usage {
        case .keyboardDeleteOrBackspace: key = .backspace
        case .keyboardReturnOrEnter, .keypadEnter: key = .enter
        case .keyboardLeftArrow: key = .left
        case .keyboardRightArrow: key = .right
        case .keyboardUpArrow: key = .up
        case .keyboardDownArrow: key = .down
        case .keyboardHome: key = .home
        case .keyboardEnd: key = .end
        case .keyboardPageUp: key = .pageUp
        case .keyboardPageDown: key = .pageDown
        case .keyboardTab: key = modifiers.contains(.shift) ? .backTab : .tab
        case .keyboardDeleteForward: key = .delete
        case .keyboardInsert: key = .insert
        case .keyboardEscape: key = .escape
        default:
            if (UIKeyboardHIDUsage.keyboardF1.rawValue...UIKeyboardHIDUsage.keyboardF12.rawValue).contains(code) {
                key = .function
                fn = code - UIKeyboardHIDUsage.keyboardF1.rawValue + 1
            } else if (UIKeyboardHIDUsage.keyboardF13.rawValue...UIKeyboardHIDUsage.keyboardF24.rawValue).contains(code) {
                key = .function
                fn = code - UIKeyboardHIDUsage.keyboardF13.rawValue + 13
            } else {
                guard let scalar = unmodified.unicodeScalars.first, unmodified.unicodeScalars.count == 1,
                      scalar.properties.generalCategory != .control,
                      scalar.properties.generalCategory != .privateUse else { return nil }
                key = .character
                char = unmodified
                let textIsPrintable = !characters.isEmpty && characters.utf16.count <= 32 &&
                    !characters.unicodeScalars.contains { $0.properties.generalCategory == .control }
                if mods & 1 != 0, textIsPrintable, characters.unicodeScalars.count == 1, characters != unmodified {
                    shifted = characters
                }
                if mods & 0b1110 == 0, kind != .release, textIsPrintable { text = characters }
            }
        }
        self.init(key: key, char: char, fn: fn, shifted: shifted, text: text, mods: mods, kind: kind)
    }
}
#endif
