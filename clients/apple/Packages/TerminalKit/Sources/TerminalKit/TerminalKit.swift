import Foundation
import SessionKit

/// How a terminal looks. Settings decode this; missing fields keep defaults.
public struct TerminalAppearance: Equatable, Hashable, Sendable, Codable {
    public enum CursorStyle: String, Sendable, Codable { case block, bar, underline }

    public var fontName: String
    public var fontSize: Double
    /// Override the shared-pane floor (13 pt on iPad, 12 pt on iPhone).
    public var minimumFollowFontSize: Double?

    func paneFontSize(following: Bool, phone: Bool) -> Double {
        let minimum = minimumFollowFontSize ?? (phone ? 12 : 13)
        return min(48, max(8, fontSize, following ? minimum : 0))
    }

    /// A built-in theme name (see `TerminalTheme.builtIn`) or "auto" (follows light/dark).
    public var theme: String
    public var cursorStyle: CursorStyle
    public var cursorBlinks: Bool
    public var scrollbackLines: Int
    /// Option acts as Meta (sends ESC prefix).
    public var optionIsMeta: Bool

    public init(
        fontName: String = TerminalFonts.defaultName, fontSize: Double = 14, theme: String = "auto",
        cursorStyle: CursorStyle = .block, cursorBlinks: Bool = true, scrollbackLines: Int = 10_000,
        optionIsMeta: Bool = true
    ) {
        self.fontName = fontName
        self.fontSize = fontSize
        self.theme = theme
        self.cursorStyle = cursorStyle
        self.cursorBlinks = cursorBlinks
        self.scrollbackLines = scrollbackLines
        self.optionIsMeta = optionIsMeta
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        self.init()
        fontName = try values.decodeIfPresent(String.self, forKey: .fontName) ?? fontName
        fontSize = try values.decodeIfPresent(Double.self, forKey: .fontSize) ?? fontSize
        minimumFollowFontSize = try values.decodeIfPresent(Double.self, forKey: .minimumFollowFontSize)
        theme = try values.decodeIfPresent(String.self, forKey: .theme) ?? theme
        cursorStyle = try values.decodeIfPresent(CursorStyle.self, forKey: .cursorStyle) ?? cursorStyle
        cursorBlinks = try values.decodeIfPresent(Bool.self, forKey: .cursorBlinks) ?? cursorBlinks
        scrollbackLines = try values.decodeIfPresent(Int.self, forKey: .scrollbackLines) ?? scrollbackLines
        optionIsMeta = try values.decodeIfPresent(Bool.self, forKey: .optionIsMeta) ?? optionIsMeta
    }
}
