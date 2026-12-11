import Foundation

/// Encodes semantic keys as xterm byte sequences for byte backends (SSH, local shell).
/// TODO(TerminalKit agent): complete (function keys with modifiers, kitty keyboard protocol opt-in).
public enum KeyEncoder {
    public static func xterm(_ key: TerminalKey) -> String {
        let m = key.modifiers
        let modParam = 1 + (m.contains(.shift) ? 1 : 0) + (m.contains(.option) ? 2 : 0) + (m.contains(.control) ? 4 : 0)
        func csi(_ final: String) -> String { modParam == 1 ? "\u{1b}[\(final)" : "\u{1b}[1;\(modParam)\(final)" }
        switch key.key {
        case "Enter": return m.contains(.option) ? "\u{1b}\r" : "\r"
        case "Tab": return m.contains(.shift) ? "\u{1b}[Z" : "\t"
        case "Backspace": return m.contains(.option) ? "\u{1b}\u{7f}" : (m.contains(.control) ? "\u{08}" : "\u{7f}")
        case "Escape": return "\u{1b}"
        case "ArrowUp": return csi("A")
        case "ArrowDown": return csi("B")
        case "ArrowRight": return csi("C")
        case "ArrowLeft": return csi("D")
        case "Home": return csi("H")
        case "End": return csi("F")
        case "PageUp": return "\u{1b}[5~"
        case "PageDown": return "\u{1b}[6~"
        case "Delete": return "\u{1b}[3~"
        default: break
        }
        guard key.key.count == 1, var scalar = key.key.unicodeScalars.first else { return key.key }
        var out = key.key
        if m.contains(.control) {
            let v = scalar.value
            if (0x61...0x7a).contains(v) || (0x41...0x5a).contains(v) {
                scalar = Unicode.Scalar((v & 0x1f))!
                out = String(Character(scalar))
            } else if let mapped = ["@": 0, "[": 27, "\\": 28, "]": 29, "^": 30, "_": 31, "/": 31, " ": 0, "?": 127][key.key] {
                out = String(Character(Unicode.Scalar(UInt8(mapped))))
            }
        }
        if m.contains(.option) { out = "\u{1b}" + out }
        return out
    }
}
