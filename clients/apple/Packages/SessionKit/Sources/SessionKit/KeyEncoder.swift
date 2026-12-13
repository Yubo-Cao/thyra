import Foundation

/// Legacy xterm keyboard encoding for byte-oriented sessions.
public enum KeyEncoder {
    public static func xterm(_ key: TerminalKey) -> String {
        xterm(key, applicationCursor: false, applicationKeypad: false)
    }

    public static func xterm(_ key: TerminalKey, applicationCursor: Bool, applicationKeypad: Bool) -> String {
        let esc = "\u{1b}"
        let mods = key.modifiers
        let parameter = 1 + (mods.contains(.shift) ? 1 : 0) + (mods.contains(.option) ? 2 : 0)
            + (mods.contains(.control) ? 4 : 0) + (mods.contains(.command) ? 8 : 0)

        func function(_ final: String, ss3: Bool) -> String {
            if parameter == 1 { return esc + (ss3 ? "O" : "[") + final }
            return "\(esc)[1;\(parameter)\(final)"
        }

        if applicationKeypad, let code = key.code, let final = keypad[code] {
            return function(final, ss3: true)
        }
        if let final = cursor[key.key] { return function(final, ss3: applicationCursor) }
        if let final = pf[key.key] { return function(final, ss3: true) }
        if let number = tilde[key.key] {
            return parameter == 1 ? "\(esc)[\(number)~" : "\(esc)[\(number);\(parameter)~"
        }

        let meta = mods.contains(.option) ? esc : ""
        switch key.key {
        case "Escape", "Enter", "Tab", "Backspace":
            let ascii = ["Escape": 27, "Enter": 13, "Tab": 9, "Backspace": 127][key.key]!
            if key.key == "Tab", mods.contains(.shift) {
                return mods == .shift ? esc + "[Z" : function("Z", ss3: false)
            }
            if mods.contains(.command) { return "\(esc)[\(ascii);\(parameter)u" }
            return meta + String(UnicodeScalar(key.key == "Backspace" && mods.contains(.control) ? 8 : ascii)!)
        default:
            guard key.key.count == 1 else { return "" }
            if mods.contains(.command), let scalar = key.key.unicodeScalars.first {
                // CSI-u preserves an unclaimed Command chord for applications that understand it.
                return "\(esc)[\(scalar.value);\(parameter)u"
            }
            if mods.contains(.control), let scalar = controlScalar(key.key) {
                return meta + String(scalar)
            }
            return meta + key.key
        }
    }

    private static let cursor = ["ArrowUp": "A", "ArrowDown": "B", "ArrowRight": "C", "ArrowLeft": "D", "Home": "H", "End": "F"]
    private static let pf = ["F1": "P", "F2": "Q", "F3": "R", "F4": "S"]
    private static let tilde = [
        "Insert": 2, "Delete": 3, "PageUp": 5, "PageDown": 6,
        "F5": 15, "F6": 17, "F7": 18, "F8": 19, "F9": 20, "F10": 21, "F11": 23, "F12": 24,
        "F13": 25, "F14": 26, "F15": 28, "F16": 29, "F17": 31, "F18": 32, "F19": 33, "F20": 34,
    ]
    private static let keypad = [
        "Numpad0": "p", "Numpad1": "q", "Numpad2": "r", "Numpad3": "s", "Numpad4": "t",
        "Numpad5": "u", "Numpad6": "v", "Numpad7": "w", "Numpad8": "x", "Numpad9": "y",
        "NumpadMultiply": "j", "NumpadAdd": "k", "NumpadComma": "l", "NumpadSubtract": "m",
        "NumpadDecimal": "n", "NumpadDivide": "o", "NumpadEnter": "M", "NumpadEqual": "X",
    ]

    private static func controlScalar(_ text: String) -> UnicodeScalar? {
        guard let byte = text.utf8.first, text.utf8.count == 1 else { return nil }
        switch byte {
        case 64...95, 97...122: return UnicodeScalar(byte & 31)
        case 32, 50, 96: return UnicodeScalar(0)
        case 51...55: return UnicodeScalar(byte - 24)
        case 47: return UnicodeScalar(31)
        case 56, 63: return UnicodeScalar(127)
        default: return nil
        }
    }
}
