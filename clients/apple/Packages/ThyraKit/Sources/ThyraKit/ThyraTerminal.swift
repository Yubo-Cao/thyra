import Foundation

public struct ThyraTerminal: Equatable, Sendable {
    public enum Color: Equatable, Sendable {
        case standard
        case indexed(UInt8)
        case rgb(UInt8, UInt8, UInt8)
    }

    public struct Attributes: OptionSet, Equatable, Sendable {
        public let rawValue: UInt8
        public init(rawValue: UInt8) { self.rawValue = rawValue }
        public static let bold = Self(rawValue: 1 << 0)
        public static let dim = Self(rawValue: 1 << 1)
        public static let italic = Self(rawValue: 1 << 2)
        public static let blink = Self(rawValue: 1 << 3)
        public static let reverse = Self(rawValue: 1 << 4)
        public static let hidden = Self(rawValue: 1 << 5)
        public static let strike = Self(rawValue: 1 << 6)
    }

    public enum Underline: Int, Equatable, Sendable {
        case single = 1, double, curly, dotted, dashed
    }

    public struct Cell: Equatable, Sendable {
        public let character: Character
        public let column: Int
        public let width: Int
        public let foreground: Color
        public let background: Color
        public let attributes: Attributes
        public let underline: Underline?
        public let hyperlink: String?
    }

    public struct Cursor: Equatable, Sendable {
        public enum Shape: Int, Equatable, Sendable {
            case blinkingBlock = 1, block, blinkingUnderline, underline, blinkingBar, bar

            public var blinks: Bool { rawValue % 2 == 1 }
        }

        public fileprivate(set) var row = 0
        public fileprivate(set) var column = 0
        public fileprivate(set) var isVisible = false
        public fileprivate(set) var shape: Shape = .blinkingBlock
    }

    public enum Update: Equatable, Sendable {
        case applied(sequence: Int)
        case requestFullFrame
        case ignored
    }

    public private(set) var width = 0
    /// Default blanks are implicit, including gaps and trimmed row endings.
    public private(set) var rows: [[Cell]] = []
    public private(set) var cursor = Cursor()
    public private(set) var sequence: Int?
    public private(set) var awaitingFullFrame = false

    public init() {}

    /// Thyra web/src/terminalFrameDecoder.ts:35–92. Once a base is lost, retain the
    /// displayed screen and drop deltas until a full repaint. The client owns the retry timer.
    @discardableResult
    public mutating func apply(_ frame: ThyraProtocol.TerminalFrame) -> Update {
        guard let sequence = frame.frame_seq else { return .ignored }
        let w = frame.width
        let h = frame.height
        // The bridge's terminal dimensions are capped at 1000 (terminal-bridge.ts:114–115).
        guard (0...1000).contains(w), (0...1000).contains(h) else { return loseBase() }
        if let repaint = frame.rows {
            guard repaint.count == h, let tail = frame.tail else { return loseBase() }
            width = w
            rows = repaint.map { Self.parseRow($0, columns: w) }
            cursor = Self.parseCursor(tail, columns: w, rows: h)
            awaitingFullFrame = false
        } else {
            guard !awaitingFullFrame else { return .ignored }
            guard let base = self.sequence, frame.base_seq == base, sequence > base,
                  w == width, h == rows.count, let changed = frame.changed,
                  changed.allSatisfy({ rows.indices.contains($0.index) }) else { return loseBase() }
            for change in changed {
                rows[change.index] = Self.parseRow(change.row, columns: w)
            }
            if let tail = frame.tail {
                cursor = Self.parseCursor(tail, columns: w, rows: h)
            }
        }
        self.sequence = sequence
        return .applied(sequence: sequence)
    }

    private mutating func loseBase() -> Update {
        guard !awaitingFullFrame else { return .ignored }
        awaitingFullFrame = true
        return .requestFullFrame
    }

    /// Thyra server/src/bridge/frame-to-ansi.ts:27–59, :117–157 and
    /// shared/terminalFrame.ts:34–47. Each row starts at column zero with default style.
    public static func parseRow(_ row: String, columns: Int) -> [Cell] {
        var tokens = ANSITokens(row)
        var cells: [Cell] = []
        var style = Style()
        var hyperlink: String?
        var x = 0
        while let token = tokens.next() {
            switch token {
            case .text(let character):
                let width = displayWidth(character)
                guard width > 0, x < columns, width <= columns - x else { continue }
                cells.append(style.cell(character, at: x, width: width, hyperlink: hyperlink))
                x += width
            case .csi(let params, "m"):
                style.apply(params)
            case .csi(let params, "G"):
                let next = max(1, Int(params) ?? 1) - 1
                // The bridge writes G immediately after wide glyphs when more cells follow.
                // Its absolute position is authoritative even if our Unicode rules differ.
                if let last = cells.last, next > last.column + 1, next <= columns {
                    cells[cells.count - 1] = Cell(
                        character: last.character, column: last.column, width: next - last.column,
                        foreground: last.foreground, background: last.background, attributes: last.attributes,
                        underline: last.underline, hyperlink: last.hyperlink
                    )
                } else {
                    // Discard overlaps if an unexpected anchor goes backwards.
                    while let last = cells.last, last.column + last.width > next { cells.removeLast() }
                }
                x = next
            case .csi("2", "K"):
                cells.removeAll(keepingCapacity: true)
            case .osc(let content):
                let parts = content.split(separator: ";", maxSplits: 2, omittingEmptySubsequences: false)
                if parts.count == 3, parts[0] == "8" {
                    hyperlink = parts[2].isEmpty ? nil : String(parts[2])
                }
            default:
                break // Rows and columns are addressed directly, so autowrap has no effect.
            }
        }
        return cells
    }

    // Thyra server/src/bridge/frame-to-ansi.ts:159–166 and shared/terminalFrame.ts:6–10.
    private static func parseCursor(_ tail: String, columns: Int, rows: Int) -> Cursor {
        var tokens = ANSITokens(tail)
        var cursor = Cursor()
        while let token = tokens.next() {
            switch token {
            case .csi(let params, "H"):
                let position = params.split(separator: ";", omittingEmptySubsequences: false)
                cursor.row = max(1, position.first.flatMap { Int($0) } ?? 1) - 1
                cursor.column = max(1, position.dropFirst().first.flatMap { Int($0) } ?? 1) - 1
            case .csi(let params, "q") where params.last == " ":
                cursor.shape = Int(params.dropLast()).flatMap(Cursor.Shape.init) ?? .blinkingBlock
            case .csi("?25", "h"):
                cursor.isVisible = true
            case .csi("?25", "l"):
                cursor.isVisible = false
            default:
                break
            }
        }
        cursor.isVisible = cursor.isVisible && cursor.row < rows && cursor.column < columns
        return cursor
    }

    private static let wideScalar = try! NSRegularExpression(
        pattern: #"\p{East_Asian_Width=Wide}|\p{East_Asian_Width=Fullwidth}"#
    )

    /// The bridge uses Bun.stringWidth (frame-to-ansi.ts:120–125). Ambiguous
    /// widths stay narrow. Count composed emoji and decomposed Hangul as a unit.
    static func displayWidth(_ character: Character) -> Int {
        let scalars = character.unicodeScalars
        guard let first = scalars.first else { return 0 }
        if scalars.count == 1 {
            if first.isASCII { return (32...126).contains(first.value) ? 1 : 0 }
            if (0x1F1E6...0x1F1FF).contains(first.value) { return 1 } // Lone regional indicator
        }
        if scalars.contains(where: { $0.properties.isEmojiPresentation || $0 == "\u{20E3}" }) ||
            (scalars.contains("\u{FE0F}") && scalars.contains(where: { !$0.isASCII && $0.properties.isEmoji })) {
            return 2
        }
        return scalars.reduce(0) { width, scalar in
            switch scalar.properties.generalCategory {
            case .nonspacingMark, .spacingMark, .enclosingMark, .control, .format:
                return width
            default:
                let code = scalar.value
                // Hangul medial vowels and trailing consonants join the leading jamo.
                if (0x1160...0x11FF).contains(code) || (0xD7B0...0xD7FF).contains(code) { return width }
                let text = String(scalar)
                let wide = wideScalar.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
                return width + (wide ? 2 : 1)
            }
        }
    }

    private struct Style {
        var foreground: Color = .standard
        var background: Color = .standard
        var attributes: Attributes = []
        var underline: Underline?

        func cell(_ character: Character, at column: Int, width: Int, hyperlink: String?) -> Cell {
            Cell(character: character, column: column, width: width, foreground: foreground,
                 background: background, attributes: attributes, underline: underline, hyperlink: hyperlink)
        }

        mutating func apply(_ params: Substring) {
            var codes = params.split(separator: ";", omittingEmptySubsequences: false)[...]
            while let code = codes.popFirst() {
                let fields = code.split(separator: ":", omittingEmptySubsequences: false)
                let number = fields.first.flatMap { $0.isEmpty ? 0 : Int($0) }
                switch number {
                case 0: self = Style()
                case 1: attributes.insert(.bold)
                case 2: attributes.insert(.dim)
                case 3: attributes.insert(.italic)
                case 4: underline = fields.dropFirst().first.flatMap { Int($0) }.flatMap(Underline.init) ?? .single
                case 5: attributes.insert(.blink)
                case 7: attributes.insert(.reverse)
                case 8: attributes.insert(.hidden)
                case 9: attributes.insert(.strike)
                case let n? where (30...37).contains(n): foreground = .indexed(UInt8(n - 30))
                case let n? where (40...47).contains(n): background = .indexed(UInt8(n - 40))
                case let n? where (90...97).contains(n): foreground = .indexed(UInt8(n - 82))
                case let n? where (100...107).contains(n): background = .indexed(UInt8(n - 92))
                case 39: foreground = .standard
                case 49: background = .standard
                case let colorCode? where colorCode == 38 || colorCode == 48:
                    guard let color = Self.extendedColor(&codes) else { continue }
                    if colorCode == 38 { foreground = color } else { background = color }
                default: break
                }
            }
        }

        private static func extendedColor(_ codes: inout ArraySlice<Substring>) -> Color? {
            switch codes.popFirst() {
            case "5":
                return codes.popFirst().flatMap { UInt8($0) }.map(Color.indexed)
            case "2":
                let components = codes.prefix(3)
                codes = codes.dropFirst(components.count)
                let rgb = components.compactMap { UInt8($0) }
                guard rgb.count == 3 else { return nil }
                return .rgb(rgb[0], rgb[1], rgb[2])
            default:
                return nil
            }
        }
    }
}

private struct ANSITokens {
    enum Token {
        case text(Character)
        case csi(Substring, Character)
        case osc(Substring)
    }

    private var rest: Substring

    init(_ text: String) { rest = text[...] }

    mutating func next() -> Token? {
        while let character = rest.popFirst() {
            guard character == "\u{1B}" else { return .text(character) }
            switch rest.popFirst() {
            case "[":
                guard let end = rest.firstIndex(where: { $0.asciiValue.map { (0x40...0x7E).contains($0) } == true })
                else { return nil }
                let token = Token.csi(rest[..<end], rest[end])
                rest = rest[rest.index(after: end)...]
                return token
            case "]":
                guard let end = rest.range(of: "\u{1B}\\") else { return nil }
                let token = Token.osc(rest[..<end.lowerBound])
                rest = rest[end.upperBound...]
                return token
            default:
                continue
            }
        }
        return nil
    }
}
