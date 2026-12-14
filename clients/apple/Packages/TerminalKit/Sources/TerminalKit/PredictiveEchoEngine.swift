import Foundation

public enum PredictiveEchoMode: String, Codable, CaseIterable, Sendable {
    case automatic, always, off

    func enabled(rttMs: Int?) -> Bool {
        self == .always || (self == .automatic && (rttMs ?? 0) >= 80)
    }
}

/// A speculative *single line*. Nothing here mutates the terminal or sends
/// input. The remote cursor and cells are always authoritative.
public struct PredictiveEchoEngine: Sendable {
    public struct Overlay: Sendable, Equatable {
        public let row: Int
        public let startCol: Int
        public let text: String
        public let predictedCursorCol: Int
    }

    private struct Pending: Sendable {
        let character: Character
        let width: Int
        let typedAt: ContinuousClock.Instant
    }

    private var pending: [Pending] = []
    private var anchorRow = 0
    private var anchorCol = 0
    private var endCol = 0
    private var baseline: String?

    public init() {}

    public var overlay: Overlay? {
        guard !pending.isEmpty else { return nil }
        return Overlay(row: anchorRow, startCol: anchorCol, text: String(pending.map(\.character)),
                       predictedCursorCol: endCol)
    }

    var expiresAt: ContinuousClock.Instant? {
        pending.first?.typedAt.advanced(by: .milliseconds(2500))
    }

    public static func shouldPredict(mode: PredictiveEchoMode, rttMs: Int?, cursorVisible: Bool,
                                     mouseReporting: Bool, alternateScreen: Bool, rowText: String,
                                     promptBox: DetectedPromptBox? = nil) -> Bool {
        guard mode.enabled(rttMs: rttMs), cursorVisible, !mouseReporting,
              !alternateScreen || promptBox != nil, promptBox?.selectionActive != true else { return false }
        // Includes e.g. "Enter passphrase for key ...:" and "[sudo] password for ...:".
        let secret = #"(?i)password|passphrase|sudo|verification\s+code|(?:pin|otp)\s*[:：]"#
        return rowText.range(of: secret, options: .regularExpression) == nil
    }

    public mutating func predictInsert(_ text: String, cursorRow: Int, cursorCol: Int, maxCols: Int,
                                       now: ContinuousClock.Instant = .now) {
        predictInsert(text, cursorRow: cursorRow, cursorCol: cursorCol, maxCols: maxCols, now: now, rowText: nil)
    }

    mutating func predictInsert(_ text: String, cursorRow: Int, cursorCol: Int, maxCols: Int,
                                now: ContinuousClock.Instant = .now, rowText: String?) {
        guard cursorRow >= 0, cursorCol >= 0, cursorCol < maxCols,
              !text.unicodeScalars.contains(where: {
                  $0.properties.generalCategory == .control || $0.value == 0x2028 || $0.value == 0x2029
              }) else { cancelAll(); return }
        if !anchored(at: cursorRow, column: cursorCol, now: now) || endCol > maxCols {
            cancelAll()
            anchorRow = cursorRow
            anchorCol = cursorCol
            endCol = cursorCol
        }
        for character in text {
            let width = TerminalCellWidth.width(of: character)
            guard width > 0, width <= maxCols - endCol else { break }
            if pending.isEmpty { baseline = rowText }
            pending.append(Pending(character: character, width: width, typedAt: now))
            endCol += width
        }
    }

    public mutating func predictBackspace(cursorRow: Int, cursorCol: Int, now: ContinuousClock.Instant = .now) {
        guard anchored(at: cursorRow, column: cursorCol, now: now),
              let last = pending.popLast(), !pending.isEmpty else { cancelAll(); return }
        endCol -= last.width
    }

    private func anchored(at row: Int, column: Int, now: ContinuousClock.Instant) -> Bool {
        guard let expiresAt, now < expiresAt else { return false }
        return row == anchorRow && (column == anchorCol || column == endCol)
    }

    public mutating func cancelAll() {
        pending.removeAll(keepingCapacity: true)
        baseline = nil
    }

    public mutating func reconcile(rows: [String], cursorRow: Int, cursorCol: Int, cursorVisible: Bool,
                                   now: ContinuousClock.Instant = .now) {
        guard rows.indices.contains(cursorRow) else { cancelAll(); return }
        reconcile(rowText: rows[cursorRow], cursorRow: cursorRow, cursorCol: cursorCol,
                  cursorVisible: cursorVisible, now: now)
    }

    /// The renderer can read just the cursor row instead of copying the
    /// viewport for every keystroke or frame. Unrelated redraws can leave
    /// ghost hints or text to the right of the anchor unchanged.
    mutating func reconcile(rowText: String, cursorRow: Int, cursorCol: Int, cursorVisible: Bool,
                            now: ContinuousClock.Instant = .now) {
        guard let expiresAt else { return }
        guard now < expiresAt, cursorVisible, cursorRow == anchorRow,
              (anchorCol...endCol).contains(cursorCol) else { cancelAll(); return }
        if cursorCol == anchorCol, let baseline {
            if baseline != rowText { cancelAll() }
            return
        }
        var index = rowText.startIndex
        var column = 0
        while column < anchorCol, index < rowText.endIndex {
            column += TerminalCellWidth.width(of: rowText[index])
            rowText.formIndex(after: &index)
        }
        guard column <= anchorCol else { cancelAll(); return }
        if cursorCol == anchorCol {
            if !rowText[index...].allSatisfy(\.isWhitespace) { cancelAll() }
            return
        }
        // Use the cursor advance as the acknowledgment length. Spaces at
        // the very end of right-trimmed rows still count as confirmations.
        column = anchorCol
        var confirmed = 0
        for item in pending {
            if column == cursorCol { break }
            let actual: Character = index == rowText.endIndex ? " " : rowText[index]
            guard actual == item.character else { cancelAll(); return }
            if index != rowText.endIndex { rowText.formIndex(after: &index) }
            column += item.width
            confirmed += 1
        }
        guard column == cursorCol, confirmed < pending.count else { cancelAll(); return }
        pending.removeFirst(confirmed)
        anchorCol = cursorCol
        baseline = rowText
    }
}

/// SwiftTerm omits wide-cell continuations in row text. Count a grapheme
/// once, using the same narrow ambiguous-width policy as the Thyra bridge.
enum TerminalCellWidth {
    private static let wide = try! NSRegularExpression(
        pattern: #"\p{East_Asian_Width=Wide}|\p{East_Asian_Width=Fullwidth}"#
    )

    static func columns(in text: String) -> Int {
        text.reduce(0) { $0 + width(of: $1) }
    }

    static func width(of character: Character) -> Int {
        if character.isASCII { return 1 }
        let scalars = character.unicodeScalars
        guard let first = scalars.first else { return 0 }
        if first.properties.isEmojiPresentation || scalars.contains("\u{fe0f}") || scalars.contains("\u{20e3}") {
            return 2
        }
        if first.isASCII || (0x2500...0x28ff).contains(first.value) { return 1 }
        switch first.properties.generalCategory {
        case .nonspacingMark, .enclosingMark, .control, .format: return 0
        default: break
        }
        let text = String(first)
        return wide.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) == nil ? 1 : 2
    }
}
