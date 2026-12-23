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
        guard let engine = TerminalCore.bridge?.make("echo", [], methods: ["insert", "backspace", "reconcile", "ack", "reset"])
        else { return nil }
        self.engine = engine
    }

    func reset(now: Double, seq: Int? = nil) {
        deadline = nil
        var args: [Any] = [now]
        if let seq { args.append(seq) }
        engine.call("reset", args)
    }

    func ack(_ seq: Int, now: Double) {
        engine.call("ack", [seq, now])
    }

    // Nil forbids a preview. An empty array means a redraw has no readable
    // prompt yet, so the engine can keep edits through the next frame.
    private func snapshot(_ state: TerminalContentSnapshot?, visible: Bool) -> [Any]? {
        guard let state else { return [] }
        guard state.capturedRange.lowerBound == state.liveTopRow else { return nil }
        var row = state.cursorRow - state.liveTopRow, col = state.cursorColumn
        let rows = state.rows.map(\.text), cols = state.dimensions.cols
        let box = PromptBoxDetector.detect(rows: rows, cursorRow: row, cursorCol: col, columns: cols)
        if box?.selectionActive ?? PromptBoxDetector.screenShowsSelection(rows: rows, belowRow: nil) { return nil }
        if !visible {
            // Claude can park the VT cursor elsewhere while drawing its own.
            guard let box else { return [] }
            var block: (Int, Int)?
            for y in box.inputTop...box.inputBottom {
                let cells = state.rows[y].cells
                for x in cells.indices where x >= box.inputLeft && x < box.inputRight {
                    guard cells[x].width > 0, cells[x].attribute.style.contains(.inverse) else { continue }
                    guard block == nil else { return [] }
                    block = (y, x)
                }
            }
            guard let block else { return [] }
            (row, col) = block
        }
        guard rows.indices.contains(row), (0..<cols).contains(col) else { return [] }
        return [row, col, cols, state.rows[row].coreCells, visible ? 1 : 0,
                box == nil ? "shell" : "agent", box?.values ?? [],
                state.inputState.isAlternateBuffer ? 1 : 0, state.inputState.mouseMode == .off ? 0 : 1]
    }

    func update(_ edit: Edit?, state: TerminalContentSnapshot?, visible: Bool,
                now: Double, rtt: Int, seq: Int? = nil) -> Overlay? {
        guard let snapshot = snapshot(state, visible: visible) else {
            reset(now: now, seq: seq)
            return nil
        }
        var args: [Any] = [snapshot, now]
        if edit != nil {
            args.append(rtt)
            if let seq { args.append(seq) }
        }
        let result: [Any]?
        switch edit {
        case .insert(let text): result = engine.call("insert", [text] + args)?.toArray()
        case .backspace: result = engine.call("backspace", args)?.toArray()
        case nil: result = engine.call("reconcile", args)?.toArray()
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
