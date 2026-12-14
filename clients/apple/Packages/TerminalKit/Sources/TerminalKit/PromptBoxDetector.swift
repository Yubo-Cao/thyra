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

/// Scans *rendered* rows, never the incoming VT stream. Keep the layouts and
/// footer limits in sync with web/src/promptBoxDetect.ts.
public enum PromptBoxDetector {
    // Herdr can materialize reverse video as two explicit RGB colors.
    // Cursor's first placeholder glyph is then the only non-dim cell
    // between its dim arrow gutter and the remainder of the hint.
    static func undimmedLine(_ cells: [(text: String, dim: Bool, inverse: Bool)]) -> String {
        cells.enumerated().map { index, cell -> String in
            if cell.dim { return " " }
            if index + 1 < cells.count, cells[index + 1].dim {
                let cursorHint = index >= 2 && cells[index - 2].text == "\u{2192}"
                    && cells[index - 2].dim && cells[index - 1].dim
                if cell.inverse || cursorHint { return " " }
            }
            return cell.text
        }.joined().rightTrimmed
    }

    public static func detect(rows: [String], cursorRow: Int, cursorCol: Int) -> DetectedPromptBox? {
        // A text-only caller can supply padded rows. SwiftTerm drops unwritten
        // cells, so the live view supplies its actual terminal width instead.
        let columns = rows.reduce(max(0, cursorCol)) { max($0, TerminalCellWidth.columns(in: $1)) }
        return detect(rows: rows, cursorRow: cursorRow, cursorCol: cursorCol, columns: columns)
    }

    static func detect(rows: [String], cursorRow: Int, cursorCol: Int, columns: Int,
                       undimmed: ((ClosedRange<Int>) -> [String]?)? = nil) -> DetectedPromptBox? {
        let rows = rows.map { $0.rightTrimmed }
        guard let region = ruled(rows, columns: columns) ?? framed(rows) ?? composer(rows, columns: columns) else {
            return nil
        }
        let isFramed = region.kind == .claudeFramed
        let marker = rows[region.inputTop].dropFirst(region.inputLeft - 2).prefix(1)
        let range = region.inputTop...region.inputBottom
        let styled = undimmed?(range)
        var text = (styled ?? Array(rows[range])).map { row in
            let line = isFramed ? row.dropLast() : row[...]
            return String(line.dropFirst(region.inputLeft)).rightTrimmed
        }.joined(separator: "\n")
        // A real draft can itself say `Try "..."`. Only blank a known hint
        // when the insertion point hasn't advanced through that text.
        if styled == nil, (cursorRow != region.inputTop || cursorCol <= region.inputLeft),
           text.matches(#"(?i)^(?:try ["“].+["”]|ask anything(?:\.{3}|…)?|ask codex to do anything|plan, search, build anything|add a follow-up(?:\s+ctrl\+c to stop)?)$"#) {
            text = ""
        }
        return DetectedPromptBox(
            kind: region.kind, boxTop: region.top, boxBottom: region.bottom,
            inputTop: region.inputTop, inputBottom: region.inputBottom, inputLeft: region.inputLeft,
            inputRight: max(region.inputLeft, region.right - (isFramed ? 2 : 1)),
            promptChar: String(marker), currentText: text,
            selectionActive: screenShowsSelection(rows: rows, belowRow: region.inputTop - 1))
    }

    private struct Region {
        let kind: DetectedPromptBox.Kind
        let top, bottom, inputTop, inputBottom, inputLeft, right: Int
    }

    private static func fullRule(_ row: String, columns: Int) -> Bool {
        guard row.hasPrefix("───"), row.hasSuffix("───"), row.count >= max(8, columns * 4 / 5) else { return false }
        if row.allSatisfy({ $0 == "─" }) { return true }
        // A history title may interrupt an otherwise solid line.
        return row.lazy.filter { $0 == "─" }.count * 5 >= columns * 3
    }

    private static func ruled(_ rows: [String], columns: Int) -> Region? {
        // Claude clips the bottom rule on a short landscape keyboard viewport.
        let last = rows.count - 1
        if last > 0, rows.count <= 8, fullRule(rows[last - 1], columns: columns),
           rows[last].matches(#"^❯(?:\s|$)"#), !rows[last].matches(pointerOption) {
            return Region(kind: .claudeRuled, top: last - 1, bottom: last, inputTop: last,
                          inputBottom: last, inputLeft: 2, right: columns)
        }
        guard let bottom = rows.lastIndex(where: { fullRule($0, columns: columns) }), bottom >= 2,
              validFooter(rows[(bottom + 1)...], limit: 10),
              let top = rows[..<bottom].lastIndex(where: { fullRule($0, columns: columns) }),
              top + 1 < bottom, rows[top + 1].matches(#"^[❯>!#](?:\s|$)"#),
              !rows[top + 1].matches(pointerOption),
              rows[(top + 2)..<bottom].allSatisfy({ $0.isEmpty || $0.hasPrefix("  ") }) else { return nil }
        return Region(kind: .claudeRuled, top: top, bottom: bottom, inputTop: top + 1,
                      inputBottom: bottom - 1, inputLeft: 2, right: columns)
    }

    private static func framed(_ rows: [String]) -> Region? {
        guard let bottom = rows.lastIndex(where: { $0.last == "╯" || $0.last == "┘" }),
              bottom >= 2, validFooter(rows[(bottom + 1)...], limit: 10) else { return nil }
        let rounded = rows[bottom].last == "╯"
        guard rows[bottom].matches(rounded ? #"^\s*╰─+╯$"# : #"^\s*└─+┘$"#),
              let top = rows[..<bottom].lastIndex(where: { $0.matches(rounded ? #"^\s*╭─+╮$"# : #"^\s*┌─+┐$"#) }),
              top + 1 < bottom,
              rows[(top + 1)..<bottom].allSatisfy({ $0.matches(#"^\s*│.*│$"#) }),
              rows[top + 1].matches(#"^\s*│\s[❯>!#](?:\s|│)"#) else { return nil }
        let left = rows[top].prefix(while: \.isWhitespace).count + 4
        return Region(kind: .claudeFramed, top: top, bottom: bottom, inputTop: top + 1,
                      inputBottom: bottom - 1, inputLeft: left, right: rows[bottom].count)
    }

    private static func composer(_ rows: [String], columns: Int) -> Region? {
        guard var end = rows.lastIndex(where: { !$0.isEmpty }),
              let marker = rows[...end].lastIndex(where: {
                  $0.hasPrefix("›") || $0.hasPrefix("  →") || $0.hasPrefix("→")
              }) else { return nil }
        // Inline Codex can keep an empty marker *below* a picker.
        // Its compact hints use a centered dot instead of "to".
        if rows[marker].hasPrefix("›"), rows[...marker].suffix(5).contains(where: { $0.matches(compactMenu) }) { return nil }
        let first = rows[marker]
        let cursor = !first.hasPrefix("›")
        if cursor, let error = rows.lastIndex(of: "  Error: Server error"),
           error > marker, end - error <= 5, rows[error - 1].isEmpty,
           let footerEnd = rows[..<error].lastIndex(where: { !$0.isEmpty }) {
            end = footerEnd
        }
        let left = first.hasPrefix("  →") ? 4 : 2
        guard first.matches(#"^(?:›|(?:  )?→)(?:\s|$)"#), !first.matches(pointerOption) else { return nil }
        if cursor && rows[(marker + 1)...].contains(where: { $0.matches(#"^(?: {3}→\s+| {5})/"#) }) { return nil }

        var last = marker
        let indent = String(repeating: " ", count: left)
        while last < end, rows[last + 1].hasPrefix(indent), !statusLine(rows[last + 1]) { last += 1 }
        var top = marker, bottom = last
        if marker > 0, rows[marker - 1].isEmpty || (!cursor && fullRule(rows[marker - 1], columns: columns)) {
            top -= 1
        }
        if last < end {
            let next = rows[last + 1]
            guard next.isEmpty || (!cursor && fullRule(next, columns: columns)) || statusLine(next) else { return nil }
            if next.isEmpty || next.hasPrefix("───") { bottom += 1 }
            let footer = rows[...end].dropFirst(bottom + 1).drop(while: \.isEmpty)
            guard (!cursor || footer.startIndex - last - 1 <= 3), footer.count <= 4,
                  validFooter(footer, limit: 4) else { return nil }
        } else if cursor && last + 1 < rows.count {
            bottom += 1
        }
        let inset = cursor && left == 4 && columns >= 6 ? 1 : 0
        return Region(kind: cursor ? .cursor : .codex, top: top, bottom: bottom, inputTop: marker,
                      inputBottom: last, inputLeft: left, right: columns - inset)
    }

    private static let compactMenu = #"(?i)\besc\s+·\s+(?:close|cancel|back)\b"#
    private static let menuHint = #"(?i)\b(?:enter to (?:confirm|select|continue|submit)|esc to (?:cancel|go back|back|close)|press enter\b|enter (?:continue|select)|esc (?:back|close|cancel)|to navigate\b)"#
    private static let pointerOption = #"^\s*(?:│\s*)?[❯›>▶►▸●→]\s*\d+[.)](?:\s|$)"#
    private static let approval = #"(?i)(?:[\[(]\s*[yn]\s*/\s*[yn]\s*[\])]|\byes\s*/\s*no\b|\ballow\s*/\s*deny\b)"#

    private static func validFooter(_ footer: ArraySlice<String>, limit: Int) -> Bool {
        var count = 0
        for line in footer where !line.isEmpty {
            count += 1
            if count > limit || line.matches(menuHint) { return false }
        }
        return true
    }

    /// Only look *below* a live box when supplied: a previous approval in
    /// the transcript must not steal choice keys from a new draft.
    public static func screenShowsSelection(rows: [String], belowRow: Int?) -> Bool {
        var count = 0
        for index in rows.indices.reversed() {
            if let belowRow, index <= belowRow { break }
            let line = rows[index]
            if line.allSatisfy(\.isWhitespace) { continue }
            if line.matches(menuHint) || line.matches(compactMenu) || line.matches(pointerOption) || line.matches(approval) { return true }
            count += 1
            if count == 14 { break }
        }
        return false
    }

    private static func statusLine(_ line: String) -> Bool {
        line.matches(#"(?i)^\s*(?:[⏸⏵]|ctrl\+[yg] to (?:paste|edit)|● .+ · /effort|\? for shortcuts|← for agents|(?:gpt-|codex\b|gemini\b|model\b|claude\b).* · |⚠ .*f2 to view|✻ .* · done \d+:\d+|\d{1,2}:\d{2} [ap]m$)"#)
    }

    public static func extractRecentOutput(rows: [String], aboveBox: DetectedPromptBox?) -> String {
        let end = max(0, min(rows.count, aboveBox?.boxTop ?? rows.count))
        var lines = rows[..<end].map { $0.rightTrimmed }[...]
        while let last = lines.last, last.isEmpty || statusLine(last) { lines = lines.dropLast() }
        lines = lines.drop(while: \.isEmpty)
        // Startup banners form a compact block, followed by a blank row.
        // Don't filter matching words out of the actual response.
        if let first = lines.first, first.matches(#"^\s*[╭┌]─+[╮┐]$"#),
           let bottom = lines.firstIndex(where: { $0.matches(#"^\s*[╰└]─+[╯┘]$"#) }),
           lines[..<bottom].contains(where: { $0.matches(#"(?i)(?:welcome to claude code|openai codex|update available!)"#) }) {
            lines = lines[(bottom + 1)...].drop(while: \.isEmpty)
        }
        if let first = lines.first, first.matches(#"(?i)^\s*(?:[▐▛▜▝▀█ ]*Claude Code v|[▐▛▜▝▀█]+ |>?_? ?OpenAI Codex\b|Cursor Agent\s*$)"#) {
            lines = lines.dropFirst().drop(while: {
                $0.matches(#"(?i)^\s*(?:[▐▛▜▝▀█]|v\d|permissions:|tip: type /|[~/]\S+|claude max)"#)
            })
        }

        var output: [String] = []
        var fence: String?
        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let delimiter = fence {
                if trimmed.hasPrefix(delimiter) { fence = nil }
            } else {
                if trimmed.matches(#"^[─━═▔│╭╮╰╯┌┐└┘┬┴┼]+$"#) { continue }
                if line.isEmpty && (output.last ?? "").isEmpty { continue }
                if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") { fence = String(trimmed.prefix(3)) }
            }
            output.append(line)
        }
        if output.last == "" { output.removeLast() }
        return output.joined(separator: "\n")
    }
}

private extension String {
    var rightTrimmed: String {
        guard last?.isWhitespace == true else { return self }
        guard let index = lastIndex(where: { !$0.isWhitespace }) else { return "" }
        return String(self[...index])
    }

    func matches(_ pattern: String) -> Bool {
        range(of: pattern, options: .regularExpression) != nil
    }
}
