import SessionKit
import Testing

private let esc = "\u{1b}"

@Test func cursorAndFunctionKeys() {
    let cursor = ["ArrowUp": "A", "ArrowDown": "B", "ArrowRight": "C", "ArrowLeft": "D", "Home": "H", "End": "F"]
    let pf = ["F1": "P", "F2": "Q", "F3": "R", "F4": "S"]
    let editing = ["Insert": 2, "Delete": 3, "PageUp": 5, "PageDown": 6, "F5": 15, "F6": 17,
                   "F7": 18, "F8": 19, "F9": 20, "F10": 21, "F11": 23, "F12": 24]
    for raw in UInt8(0)...15 {
        let mods = TerminalKey.Modifiers(rawValue: raw)
        let parameter = 1 + (raw & 1) + ((raw & 2) << 1) + ((raw & 4) >> 1) + (raw & 8)
        for (name, final) in cursor.merging(pf, uniquingKeysWith: { a, _ in a }) {
            for application in [false, true] {
                let expected = raw == 0 ? (application || pf[name] != nil ? "O" : "[") + final : "[1;\(parameter)" + final
                #expect(KeyEncoder.xterm(.init(key: name, modifiers: mods), applicationCursor: application, applicationKeypad: false) == esc + expected)
            }
        }
        for (name, number) in editing {
            #expect(KeyEncoder.xterm(.init(key: name, modifiers: mods)) == esc + "[\(number)" + (raw == 0 ? "" : ";\(parameter)") + "~")
        }
    }
}

@Test func controlAndMeta() {
    let aliases = [" @2`", "[3", "\\4", "]5", "^6", "_/7", "?8"]
    for (group, value) in zip(aliases, [0, 27, 28, 29, 30, 31, 127]) {
        for char in group {
            let key = TerminalKey(key: String(char), modifiers: [.control, .option])
            #expect(KeyEncoder.xterm(key) == esc + String(UnicodeScalar(value)!))
        }
    }
    for byte in UInt8(97)...122 {
        for letter in [byte, byte - 32] {
            #expect(KeyEncoder.xterm(.init(key: String(UnicodeScalar(letter)), modifiers: .control)) == String(UnicodeScalar(byte & 31)))
        }
    }
    for digit in ["0", "1", "9"] { #expect(KeyEncoder.xterm(.init(key: digit, modifiers: .control)) == digit) }
    #expect(KeyEncoder.xterm(.init(key: "Enter", modifiers: .option)) == esc + "\r")
    #expect(KeyEncoder.xterm(.init(key: "Tab", modifiers: .shift)) == esc + "[Z")
    #expect(KeyEncoder.xterm(.init(key: "Tab", modifiers: [.shift, .control])) == esc + "[1;6Z")
    #expect(KeyEncoder.xterm(.init(key: "Backspace", modifiers: [.control, .option])) == esc + "\u{8}")
    #expect(KeyEncoder.xterm(.init(key: "c", modifiers: .command)) == esc + "[99;9u")
    #expect(KeyEncoder.xterm(.init(key: "e\u{301}")) == "e\u{301}")
    #expect(KeyEncoder.xterm(.init(key: "Escape")) == esc)
    #expect(KeyEncoder.xterm(.init(key: "Shift")) == "")
}

@Test func keypad() {
    let keys = Array("0123456789").enumerated().map { ("Numpad\($0.offset)", String($0.element)) }
        + [("NumpadMultiply", "*"), ("NumpadAdd", "+"), ("NumpadComma", ","), ("NumpadSubtract", "-"),
           ("NumpadDecimal", "."), ("NumpadDivide", "/"), ("NumpadEnter", "Enter"), ("NumpadEqual", "=")]
    for ((code, key), final) in zip(keys, "pqrstuvwxyjklmnoMX") {
        let stroke = TerminalKey(key: key, code: code)
        #expect(KeyEncoder.xterm(stroke) == (key == "Enter" ? "\r" : key))
        #expect(KeyEncoder.xterm(stroke, applicationCursor: false, applicationKeypad: true) == esc + "O" + String(final))
        #expect(KeyEncoder.xterm(.init(key: key, code: code, modifiers: .control), applicationCursor: true, applicationKeypad: true) == esc + "[1;5" + String(final))
    }
}
