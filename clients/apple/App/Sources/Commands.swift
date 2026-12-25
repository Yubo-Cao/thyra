import SessionKit
import SwiftUI

struct AppCommand: Identifiable, Hashable {
    let id: String
    let title: String
    let chord: String
    static let newSession = Self(id: "new", title: "New Session", chord: "cmd+t")
    static let sidebar = Self(id: "sidebar", title: "Toggle Sidebar", chord: "cmd+ctrl+s")
    static let settings = Self(id: "settings", title: "Settings", chord: "cmd+,")
    static let all: [Self] =
        [
            newSession,
            .init(id: "close", title: "Detach View", chord: "cmd+w"),
            .init(id: "terminate", title: "Terminate Session", chord: "cmd+shift+w"),
            .init(id: "search", title: "Command Palette", chord: "cmd+shift+p"),
            .init(id: "clear", title: "Clear Terminal", chord: "cmd+k"),
            .init(id: "find", title: "Find in Scrollback", chord: "cmd+f"),
            settings,
            .init(id: "previous", title: "Previous Session", chord: "cmd+shift+["),
            .init(id: "next", title: "Next Session", chord: "cmd+shift+]"),
            .init(id: "workspacePrevious", title: "Previous Workspace", chord: "cmd+ctrl+left"),
            .init(id: "workspaceNext", title: "Next Workspace", chord: "cmd+ctrl+right"),
            .init(id: "paneLeft", title: "Activate Left Pane", chord: "prefix+left"),
            .init(id: "paneRight", title: "Activate Right Pane", chord: "prefix+right"),
            .init(id: "paneUp", title: "Activate Upper Pane", chord: "prefix+up"),
            .init(id: "paneDown", title: "Activate Lower Pane", chord: "prefix+down"),
            .init(id: "inspector", title: "File Inspector", chord: "cmd+shift+i"),
            .init(id: "home", title: "Connections", chord: "cmd+shift+h"),
            sidebar,
            .init(id: "overview", title: "Workspace Overview", chord: "cmd+shift+o"),
            .init(id: "larger", title: "Increase Font Size", chord: "cmd++"),
            .init(id: "smaller", title: "Decrease Font Size", chord: "cmd+-"),
            .init(id: "reset", title: "Reset Font Size", chord: "cmd+0"),
            .init(id: "keyboard", title: "Terminal Keyboard", chord: "prefix+k"),
            .init(id: "local", title: "New Local Shell", chord: "prefix+l"),
        ] + (1...9).map { .init(id: "tab\($0)", title: "Session \($0)", chord: "cmd+\($0)") }
    static let bindings = Dictionary(uniqueKeysWithValues: all.map { ($0.id, $0.chord) })
}

struct Chord: Equatable {
    let key: Character
    let mods: TerminalKey.Modifiers

    init?(_ string: String, prefix: String) {
        var pieces = string.lowercased().components(separatedBy: "+")
        if string.hasSuffix("++") {
            pieces.removeLast(2)
            pieces.append("+")
        }
        guard let last = pieces.popLast() else { return nil }
        let key: Character
        switch last {
        case "up": key = KeyEquivalent.upArrow.character
        case "down": key = KeyEquivalent.downArrow.character
        case "left": key = KeyEquivalent.leftArrow.character
        case "right": key = KeyEquivalent.rightArrow.character
        default:
            guard last.count == 1, let character = last.first else { return nil }
            key = character
        }
        let expanded = pieces.flatMap { $0 == "prefix" ? prefix.lowercased().components(separatedBy: "+") : [$0] }
        guard let mods = Self.modifiers(expanded), !mods.isEmpty else { return nil }
        self.key = key
        self.mods = mods
    }

    static func modifiers(_ tokens: [String]) -> TerminalKey.Modifiers? {
        let names: [String: TerminalKey.Modifiers] = [
            "cmd": .command, "ctrl": .control, "opt": .option, "shift": .shift,
        ]
        var mods = TerminalKey.Modifiers()
        for token in tokens {
            guard let flag = names[token], !mods.contains(flag) else { return nil }
            mods.insert(flag)
        }
        return mods
    }

    var shortcut: KeyboardShortcut {
        var result = EventModifiers()
        if mods.contains(.command) { result.insert(.command) }
        if mods.contains(.control) { result.insert(.control) }
        if mods.contains(.shift) { result.insert(.shift) }
        if mods.contains(.option) { result.insert(.option) }
        return KeyboardShortcut(KeyEquivalent(key), modifiers: result)
    }

    // SwiftUI uses Unicode function keys. UIKit requires its own named
    // constants for the same physical arrows.
    var commandInput: String {
        switch key {
        case KeyEquivalent.upArrow.character: UIKeyCommand.inputUpArrow
        case KeyEquivalent.downArrow.character: UIKeyCommand.inputDownArrow
        case KeyEquivalent.leftArrow.character: UIKeyCommand.inputLeftArrow
        case KeyEquivalent.rightArrow.character: UIKeyCommand.inputRightArrow
        default: String(key)
        }
    }

    func matches(_ event: TerminalKey) -> Bool {
        var text = event.key.lowercased()
        if text == "arrowup" { text = UIKeyCommand.inputUpArrow }
        if text == "arrowdown" { text = UIKeyCommand.inputDownArrow }
        if text == "arrowleft" { text = UIKeyCommand.inputLeftArrow }
        if text == "arrowright" { text = UIKeyCommand.inputRightArrow }
        var flags = event.modifiers
        if flags.contains(.shift) {
            if text == "{" { text = "[" }
            if text == "}" { text = "]" }
            if text == "+" && key == "+" && !mods.contains(.shift) { flags.remove(.shift) }
        }
        return text == commandInput && flags == mods
    }
}

struct TerminalCommands: Commands {
    @FocusedValue(\.terminalWindow) var window
    var body: some Commands {
        CommandGroup(replacing: .newItem) { item(.newSession) }
        CommandGroup(replacing: .appSettings) { item(.settings) }
        CommandGroup(replacing: .sidebar) { item(.sidebar) }
        CommandMenu("Terminal") {
            if let window, window.inputSuspended {
                Button("Return to Terminal") { window.cancelSuspension() }
                    .keyboardShortcut(.cancelAction)
            }
            ForEach(AppCommand.all.filter { $0 != .newSession && $0 != .settings && $0 != .sidebar }) { command in item(command) }
        }
    }

    @ViewBuilder private func item(_ command: AppCommand) -> some View {
        let binding = window?.settings.value.keybindings[command.id] ?? command.chord
        Button(command.title) { window?.perform(command.id) }
            .keyboardShortcut(Chord(binding, prefix: window?.settings.value.prefix ?? "ctrl+opt+cmd")?.shortcut)
            .disabled(window == nil)
    }
}

extension FocusedValues {
    @Entry var terminalWindow: AppEnvironment?
}
