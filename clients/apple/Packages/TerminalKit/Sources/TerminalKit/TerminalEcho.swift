import SwiftTerm

public enum PredictiveEchoMode: String, Codable, CaseIterable, Sendable {
    case automatic, always, off

    @MainActor func enabled(rttMs: Int?, previous: Bool) -> Bool {
        TerminalCore.bridge?.call("echoEnabled", [rawValue, rttMs ?? 0, previous ? 1 : 0])?.toBool() ?? false
    }
}

extension TerminalContentRowSnapshot {
    @MainActor var undimmedLine: String {
        TerminalCore.bridge?.call("undimmedLine", [coreCells])?.toString() ?? text
    }

    var coreCells: [[Any]] {
        cells.compactMap { cell in
            guard cell.width > 0 else { return nil }
            let style = cell.attribute.style
            return [cell.isBlank ? " " : cell.text, cell.width,
                    style.contains(.dim) ? 1 : 0, style.contains(.inverse) ? 1 : 0]
        }
    }
}

@MainActor
final class TerminalEcho {
    enum Edit { case insert(String), backspace }
    struct Overlay: Equatable {
        let row: Int, col: Int, text: String, width: Int, eraseCols: Int, cursorCol: Int
        let blockCursor: Bool
    }

    private let engine: CoreFunctions
    private(set) var deadline: Double?

    init?() {
        guard let engine = TerminalCore.bridge?.make("echo", [], methods: ["insert", "backspace", "reconcile", "reset"])
        else { return nil }
        self.engine = engine
    }

    func reset() {
        deadline = nil
        engine.call("reset")
    }

    func update(_ edit: Edit?, state: TerminalContentSnapshot, visible: Bool, now: Double, rtt: Int) -> Overlay? {
        let row = state.cursorRow - state.liveTopRow, col = state.cursorColumn, cols = state.dimensions.cols
        guard state.capturedRange.lowerBound == state.liveTopRow, state.rows.indices.contains(row) else {
            reset()
            return nil
        }
        let box = PromptBoxDetector.detect(rows: state.rows.map(\.text), cursorRow: row, cursorCol: col, columns: cols)
        let snapshot: [Any] = [row, col, cols, state.rows[row].coreCells, visible ? 1 : 0,
            box == nil ? "shell" : "agent", box?.values ?? [],
            state.inputState.isAlternateBuffer ? 1 : 0, state.inputState.mouseMode == .off ? 0 : 1]
        let result: [Any]?
        switch edit {
        case .insert(let text): result = engine.call("insert", [text, snapshot, now, rtt])?.toArray()
        case .backspace: result = engine.call("backspace", [snapshot, now, rtt])?.toArray()
        case nil: result = engine.call("reconcile", [snapshot, now])?.toArray()
        }
        guard let result, result.count == 2, let due = result[0] as? Double, due >= 0 else {
            deadline = nil
            return nil
        }
        deadline = due
        // A canceling edit can hide the overlay while acknowledgments are still pending.
        guard let a = result[1] as? [Any], a.count == 7, let row = a[0] as? Int,
              let col = a[1] as? Int, let text = a[2] as? String, let width = a[3] as? Int,
              let erase = a[4] as? Int, let cursor = a[5] as? Int else { return nil }
        return Overlay(row: row, col: col, text: text, width: width, eraseCols: erase,
                       cursorCol: cursor, blockCursor: a[6] as? Int == 1)
    }
}
