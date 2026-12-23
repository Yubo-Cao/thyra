import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif

public struct DetectedPromptBox: Sendable, Equatable {
    public enum Kind: String, Sendable, Equatable {
        case claudeRuled, claudeFramed, codex, cursor
    }

    public let kind: Kind
    /// Inclusive, zero-based viewport rows.
    public let boxTop: Int
    public let boxBottom: Int
    public let inputTop: Int
    public let inputBottom: Int
    /// Half-open cell range, excluding the marker and the web editor's right padding.
    public let inputLeft: Int
    public let inputRight: Int
    public let promptChar: String
    public let currentText: String
    public var isEmpty: Bool { currentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    public let selectionActive: Bool
    /// The last row below the box that shows anything, and the blank rows after it.
    var footer = 0
    var room = 0
    /// What the agent suggests to send next, dim in its empty input, or "".
    public var suggestion = ""
}

public struct TerminalScreenSummary: Sendable, Equatable {
    public let rows: [String]
    public let cursorRow: Int
    public let cursorCol: Int
    public let cursorVisible: Bool
    public let promptBox: DetectedPromptBox?
    #if canImport(CoreGraphics)
    /// Input rows only, including the marker gutter, in controller points.
    public let promptBoxFrame: CGRect?
    #endif
}

extension DetectedPromptBox {
    var values: [Any] {
        [kind.rawValue, boxTop, boxBottom, inputTop, inputBottom, inputLeft, inputRight,
         promptChar, currentText, selectionActive ? 1 : 0, footer, room, suggestion]
    }
}

@MainActor
public enum PromptBoxDetector {
    public static func detect(rows: [String], cursorRow: Int, cursorCol: Int) -> DetectedPromptBox? {
        detect(rows: rows, cursorRow: cursorRow, cursorCol: cursorCol, columns: nil)
    }

    static func detect(rows: [String], cursorRow: Int, cursorCol: Int, columns: Int?,
                       undimmed: ((ClosedRange<Int>) -> [String]?)? = nil) -> DetectedPromptBox? {
        var args: [Any] = [rows, cursorRow, cursorCol]
        if let columns { args.append(columns) }
        func scan() -> DetectedPromptBox? {
            guard let a = TerminalCore.bridge?.call("detect", args)?.toArray(), a.count == 13,
                  let name = a[0] as? String, let kind = DetectedPromptBox.Kind(rawValue: name),
                  let top = a[1] as? Int, let bottom = a[2] as? Int, let first = a[3] as? Int,
                  let last = a[4] as? Int, first >= 0, first <= last, last < rows.count,
                  let left = a[5] as? Int, let right = a[6] as? Int,
                  let marker = a[7] as? String, let text = a[8] as? String else { return nil }
            return DetectedPromptBox(kind: kind, boxTop: top, boxBottom: bottom, inputTop: first,
                inputBottom: last, inputLeft: left, inputRight: right, promptChar: marker,
                currentText: text, selectionActive: a[9] as? Int == 1,
                footer: a[10] as? Int ?? bottom, room: a[11] as? Int ?? 0,
                suggestion: a[12] as? String ?? "")
        }
        guard let box = scan() else { return nil }
        // Only copy styled cells for the actual input rows.
        let range = box.inputTop...box.inputBottom
        guard let styled = undimmed?(range), styled.count == range.count else { return box }
        var lines = rows
        lines.replaceSubrange(range, with: styled)
        args.append(lines)
        return scan()
    }

    public static func screenShowsSelection(rows: [String], belowRow: Int?) -> Bool {
        TerminalCore.bridge?.call("selection", [rows, belowRow ?? -1])?.toBool() ?? false
    }

    public static func extractRecentOutput(rows: [String], aboveBox: DetectedPromptBox?) -> String {
        TerminalCore.bridge?.call("output", [rows, aboveBox?.values ?? []])?.toString() ?? ""
    }
}
