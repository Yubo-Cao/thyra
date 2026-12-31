import SessionKit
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
    enum Edit: Equatable {
        case insert(String), backspace, command(TerminalKey)

        init?(_ key: TerminalKey) {
            if key.key == "Enter", key.modifiers == .shift || key.modifiers == .option {
                self = .insert("\n")
            } else if key.modifiers == .control, key.key.lowercased() == "j" {
                self = .insert("\n")
            } else if key.modifiers.isEmpty, key.key == "Backspace" {
                self = .backspace
            } else if (key.modifiers.isEmpty &&
                       ["ArrowLeft", "ArrowRight", "Home", "End", "Delete"].contains(key.key)) ||
                      (key.modifiers == .option && key.key == "Backspace") ||
                      (key.modifiers == .control &&
                       ["a", "e", "w", "u", "k"].contains(key.key.lowercased())) {
                self = .command(key)
            } else if key.modifiers.subtracting(.shift).isEmpty, key.key.count == 1, key.key.first?.isNewline == false {
                self = .insert(key.key)
            } else { return nil }
        }

        func matches(_ bytes: ArraySlice<UInt8>) -> Bool {
            switch self {
            case .backspace: return bytes.elementsEqual([127]) || bytes.elementsEqual([8])
            // Only a modified Return can set this expectation. Legacy xterm
            // sends CR for Shift, ESC CR for Option, and LF for Control-J.
            case .insert("\n"): return bytes.elementsEqual([13]) || bytes.elementsEqual([27, 13]) || bytes.elementsEqual([10])
            case .insert(let text): return bytes.elementsEqual(text.utf8)
            case .command(let key):
                return bytes.elementsEqual(KeyEncoder.xterm(key).utf8) ||
                    bytes.elementsEqual(KeyEncoder.xterm(
                        key, applicationCursor: true, applicationKeypad: false
                    ).utf8)
            }
        }
    }

    struct Ground: Equatable { let row: Int, col: Int }

    struct Row: Equatable {
        let row: Int, source: Int?, col: Int, text: String, width: Int, eraseCols: Int
    }

    struct Overlay: Equatable {
        let cursorRow: Int, cursorCol: Int, blockCursor: Bool
        let rows: [Row]
        /// A cell of the prompt box that shows only its background.
        var ground: Ground?
    }

    private let engine: CoreFunctions
    private(set) var deadline: Double?
    // Between erasing the prompt and writing it back, the engine still
    // describes the previous screen. Its row indices refer to those cells.
    private(set) var sourceScreen: TerminalContentSnapshot?
    private(set) var partial = false

    init?() {
        guard let engine = TerminalCore.bridge?.make("echo", [], methods: ["insert", "backspace", "command", "reconcile", "ack", "reset"])
        else { return nil }
        self.engine = engine
    }

    func reset(now: Double, seq: Int? = nil) {
        deadline = nil
        sourceScreen = nil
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
            // The engine finds the cursor the program draws, inside its box.
            // Between erasing it and drawing it again there is none.
            guard let box, state.rows[box.inputTop...box.inputBottom].contains(where: {
                $0.cells.contains { $0.width > 0 && $0.attribute.style.contains(.inverse) }
            }) else { return [] }
            (row, col) = (box.inputTop, box.inputLeft)
        }
        guard rows.indices.contains(row), (0..<cols).contains(col) else { return [] }
        if let box, !(box.inputTop...box.inputBottom).contains(row) { return [] }
        let lines = box.map { state.rows[$0.inputTop...$0.inputBottom].map(\.coreCells) } ?? []
        let cells = box.map { lines[row - $0.inputTop] } ?? state.rows[row].coreCells
        return [row, col, cols, cells, visible ? 1 : 0,
                box == nil ? "shell" : "agent", box?.values ?? [],
                state.inputState.isAlternateBuffer ? 1 : 0, state.inputState.mouseMode == .off ? 0 : 1,
                lines, state.dimensions.rows]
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
        case .command(let key): result = engine.call("command", [KeyEncoder.xterm(key)] + args)?.toArray()
        case nil: result = engine.call("reconcile", args)?.toArray()
        }
        guard let result, result.count == 2, let due = result[0] as? Double, due >= 0 else {
            deadline = nil
            sourceScreen = nil
            return nil
        }
        deadline = due
        partial = snapshot.isEmpty
        if !partial { sourceScreen = state }
        // A canceling edit can hide the overlay while acknowledgments are still pending.
        guard let a = result[1] as? [Any], a.count == 10, let cursorCol = a[5] as? Int,
              let cursorRow = a[7] as? Int, let values = a[8] as? [[Any]] else { return nil }
        var rows: [Row] = []
        for value in values {
            guard value.count == 6, let row = value[0] as? Int, let source = value[1] as? Int,
                  let col = value[2] as? Int, let text = value[3] as? String,
                  let width = value[4] as? Int, let erase = value[5] as? Int else { return nil }
            rows.append(Row(row: row, source: source < 0 ? nil : source, col: col, text: text,
                            width: width, eraseCols: erase))
        }
        let ground = (a[9] as? [Int]).flatMap { $0.count == 2 ? Ground(row: $0[0], col: $0[1]) : nil }
        return Overlay(cursorRow: cursorRow, cursorCol: cursorCol, blockCursor: a[6] as? Int == 1, rows: rows,
                       ground: ground)
    }
}

extension TerminalEcho.Overlay {
    struct Run: Equatable {
        let row: Int, col: Int
        var width: Int, text: String
        let attribute: Attribute
        let predicted: Bool
    }

    /// Back to front. A relocated input row only keeps its unchanged prefix.
    /// This also leaves the program's inverse caret behind. Rules move whole.
    func runs(on screen: TerminalContentSnapshot, restoring: Bool = false) -> [Run] {
        var runs: [Run] = []
        let box = ground.flatMap { screen.rows.indices.contains($0.row) ? screen.rows[$0.row].cells : nil }
        let blank = ground.flatMap { box?.indices.contains($0.col) == true ? box?[$0.col].attribute : nil }
        for line in rows where screen.rows.indices.contains(line.row) {
            let moved = line.source != line.row
            if moved || restoring {
                runs.append(Run(row: line.row, col: 0, width: screen.dimensions.cols, text: "",
                                attribute: .empty, predicted: false))
                if line.source == nil, line.col > 0, let box, let blank {
                    for (col, cell) in box.enumerated() where cell.width > 0 {
                        // The program's own cursor is not part of the background.
                        let look = cell.attribute.style.contains(.inverse) ? blank : cell.attribute
                        guard look.bg != .defaultColor else { continue }
                        if let last = runs.last, last.row == line.row, last.attribute == look, last.col + last.width == col {
                            runs[runs.count - 1].width += cell.width
                        } else {
                            runs.append(Run(row: line.row, col: col, width: cell.width, text: "",
                                            attribute: look, predicted: false))
                        }
                    }
                }
                if let source = line.source, screen.rows.indices.contains(source) {
                    let cells = screen.rows[source].cells
                    let limit = line.col == 0 && line.text.isEmpty ? cells.count : line.col
                    runs += Self.runs(copying: cells.prefix(limit), row: line.row)
                }
            }
            let cover = max(line.width, line.eraseCols)
            guard cover > 0 else { continue }
            let cells = screen.rows[line.row].cells
            let look = blank ?? (!moved && !blockCursor && cells.indices.contains(line.col)
                ? cells[line.col].attribute : .empty)
            runs.append(Run(row: line.row, col: line.col, width: cover, text: line.text,
                            attribute: look, predicted: true))
        }
        return runs
    }

    static func runs(copying cells: ArraySlice<TerminalCellSnapshot>, row: Int) -> [Run] {
        var runs: [Run] = []
        var join = false
        for (col, cell) in zip(cells.indices, cells) where cell.width > 0 {
            let text = cell.isBlank ? " " : cell.text
            // Isolate wide and composed glyphs so fallback font
            // advances cannot shift the text that comes after.
            let single = cell.width == 1 && text.utf16.count == 1
            if join, single, runs.last?.attribute == cell.attribute {
                runs[runs.count - 1].text += text
                runs[runs.count - 1].width += 1
            } else {
                runs.append(Run(row: row, col: col, width: cell.width, text: text,
                                attribute: cell.attribute, predicted: false))
            }
            join = single
        }
        return runs
    }
}
