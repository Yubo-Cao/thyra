import SessionKit

/// USB HID keyboard page to DOM physical codes. Printable values come from UIKit's active layout.
enum KeyboardLayout {
    static func repeats(_ key: TerminalKey) -> Bool {
        guard key.modifiers.intersection([.command, .control]).isEmpty else { return false }
        return key.key.count == 1 || key.key.hasPrefix("Arrow") ||
            ["Backspace", "Delete", "PageUp", "PageDown"].contains(key.key)
    }

    static func key(usage: Int, characters: String, base: String, modifiers: TerminalKey.Modifiers,
                    optionIsMeta: Bool) -> TerminalKey? {
        let code: String?
        switch usage {
        case 4...29: code = "Key" + String(UnicodeScalar(65 + usage - 4)!)
        case 30...39: code = "Digit\((usage - 29) % 10)"
        case 58...69: code = "F\(usage - 57)"
        case 104...115: code = "F\(usage - 91)"
        case 89...98: code = "Numpad\((usage - 88) % 10)"
        default: code = codes[usage]
        }
        if (224...231).contains(usage) {
            let name = ["Control", "Shift", "Alt", "Meta"][(usage - 224) % 4]
            return .init(key: name, code: name + (usage < 228 ? "Left" : "Right"), modifiers: modifiers)
        }
        if usage == 44, modifiers.contains(.option), !optionIsMeta, !characters.isEmpty,
           !modifiers.contains(.control) {
            return TerminalKey(key: characters, code: code, modifiers: modifiers.subtracting(.option))
        }
        if let name = namedKeys[usage] {
            return TerminalKey(key: name, code: code ?? name, modifiers: modifiers)
        }
        if (58...69).contains(usage) || (104...115).contains(usage), let code {
            return TerminalKey(key: code, code: code, modifiers: modifiers)
        }

        var effective = modifiers
        // Ctrl-/ and Ctrl-[ can have control bytes in 'characters'. Meta also needs
        // the underlying key, even on layouts where Option types a printable symbol.
        var value = characters
        if effective.contains(.option) && optionIsMeta || value.isEmpty
            || value.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) {
            value = base
            if effective.contains(.shift), value.count == 1 { value = value.uppercased() }
        }
        if !optionIsMeta { effective.remove(.option) }
        if value.isEmpty, let code, code.hasPrefix("Numpad") {
            value = (89...98).contains(usage) ? String((usage - 88) % 10) : keypadCharacters[usage] ?? ""
        }
        guard !value.isEmpty else { return nil }
        return TerminalKey(key: value, code: code, modifiers: effective)
    }

    private static let keypadCharacters = [84: "/", 85: "*", 86: "-", 87: "+", 99: ".", 103: "=", 133: ","]

    private static let namedKeys = [
        40: "Enter", 41: "Escape", 42: "Backspace", 43: "Tab", 44: " ", 73: "Insert", 74: "Home",
        75: "PageUp", 76: "Delete", 77: "End", 78: "PageDown", 79: "ArrowRight", 80: "ArrowLeft",
        81: "ArrowDown", 82: "ArrowUp", 88: "Enter",
        57: "CapsLock", 70: "PrintScreen", 71: "ScrollLock", 72: "Pause", 83: "NumLock",
        101: "ContextMenu", 116: "Execute", 117: "Help", 118: "ContextMenu", 119: "Select",
        120: "Stop", 121: "Again", 122: "Undo", 123: "Cut", 124: "Copy", 125: "Paste", 126: "Find",
    ]
    private static let codes = [
        40: "Enter", 41: "Escape", 42: "Backspace", 43: "Tab", 44: "Space", 45: "Minus", 46: "Equal",
        47: "BracketLeft", 48: "BracketRight", 49: "Backslash", 50: "IntlHash", 51: "Semicolon",
        52: "Quote", 53: "Backquote", 54: "Comma", 55: "Period", 56: "Slash", 73: "Insert", 74: "Home",
        75: "PageUp", 76: "Delete", 77: "End", 78: "PageDown", 79: "ArrowRight", 80: "ArrowLeft",
        81: "ArrowDown", 82: "ArrowUp", 84: "NumpadDivide", 85: "NumpadMultiply", 86: "NumpadSubtract",
        87: "NumpadAdd", 88: "NumpadEnter", 99: "NumpadDecimal", 100: "IntlBackslash",
        103: "NumpadEqual", 133: "NumpadComma", 135: "IntlRo", 137: "IntlYen",
    ]
}
