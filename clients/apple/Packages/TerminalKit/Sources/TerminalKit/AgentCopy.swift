import Foundation

/// A copy of the rows a drag covered on screen. An agent that copies by itself
/// (Claude Code) gets the drag too, and its own text, with the Markdown and the
/// unwrapped lines the screen does not show, replaces this one.
struct AgentCopy {
    /// How long the program's copy may take.
    static let window = 1.5
    let text: String
    let until: TimeInterval

    /// Whether two copies are of the same passage, whatever their markup. Keep
    /// in step with samePassage in web/src/terminalRichCopy.ts.
    static func samePassage(_ drawn: String, _ copied: String) -> Bool {
        let edge = 12
        let a = letters(drawn), b = letters(copied.replacing(/\]\([^)\s]*\)/, with: "]"))
        guard !a.isEmpty, !b.isEmpty else { return false }
        return a == b || min(a.count, b.count) >= edge && b.contains(a.prefix(edge)) && b.contains(a.suffix(edge))
            && abs(a.count - b.count) < max(a.count, b.count) / 2
    }

    private static func letters(_ text: String) -> String {
        text.precomposedStringWithCompatibilityMapping.filter { $0.isLetter || $0.isNumber }
    }
}
