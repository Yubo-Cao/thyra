#if canImport(UIKit)
import SessionKit
import SwiftTerm
import UIKit

/// SwiftTerm owns UITextInput, terminal selection, mouse protocols and clipboard paste.
@MainActor
final class TerminalGridView: TerminalView {
    weak var host: TerminalViewController?
    var accessory: AccessoryBar?
    private weak var repeatingPress: UIPress?
    private var repeatTask: Task<Void, Never>?
    private let preedit = UILabel()
    private var compositionLink: UIUpdateLink?

    func configureInput() {
        accessibilityLabel = "Terminal"
        accessibilityIdentifier = "terminal.surface"
        preedit.isHidden = true
        preedit.isAccessibilityElement = false
        preedit.isUserInteractionEnabled = false
        preedit.layer.cornerRadius = 3
        preedit.clipsToBounds = true
        addSubview(preedit)
        touchLinkActivation = .tap
        linkHighlightMode = .hover
        addInteraction(UIScribbleInteraction(delegate: self))
        // SwiftTerm exposes markedTextRange through UITextInput. Read it after UIKit
        // applies edits, without replacing the system's inputDelegate or shadow storage.
        let link = UIUpdateLink(view: self)
        link.addAction { [weak self] _, _ in
            self?.updatePreedit()
            #if DEBUG && targetEnvironment(simulator)
            self?.stopHiddenBlink()
            #endif
        }
        link.isEnabled = isFirstResponder
        compositionLink = link
    }

    private func updatePreedit() {
        guard let range = markedTextRange, let marked = text(in: range), !marked.isEmpty else {
            if !preedit.isHidden { preedit.isHidden = true }
            return
        }
        // Pinyin and other IMEs deliver the first letter as marked text.
        // With a modifier down that letter is the chord, not a composition.
        if let accessory, accessory.hasModifiers, marked.utf8.count == 1,
           let byte = marked.utf8.first, (32...126).contains(byte) {
            setMarkedText(nil, selectedRange: NSRange(location: 0, length: 0))
            preedit.isHidden = true
            accessory.emit(.init(key: marked))
            return
        }
        preedit.font = font
        preedit.textColor = nativeForegroundColor
        preedit.backgroundColor = nativeBackgroundColor
        if preedit.text != marked {
            preedit.attributedText = NSAttributedString(string: marked, attributes: [.underlineStyle: NSUnderlineStyle.single.rawValue])
        }
        let caret = caretFrame
        let width = min(bounds.width, max(caret.width, preedit.intrinsicContentSize.width + 4))
        preedit.frame = CGRect(x: min(caret.minX, bounds.maxX - width), y: caret.minY, width: width,
                               height: max(font.lineHeight, caret.height))
        bringSubviewToFront(preedit)
        preedit.isHidden = false
    }

    override var accessibilityValue: String? {
        get {
            let snapshot = terminalStateSnapshot()
            guard snapshot.visibleRows.indices.contains(snapshot.cursor.row) else { return nil }
            return snapshot.visibleRows[snapshot.cursor.row].text
        }
        set { super.accessibilityValue = newValue }
    }

    override var editingInteractionConfiguration: UIEditingInteractionConfiguration { .none }

    override var hasText: Bool { true }

    override func paste(_ sender: Any?) {
        guard let host, host.pasteToPane != nil else { super.paste(sender); return }
        if let text = UIPasteboard.general.string { host.paste(text) }
    }

    override func insertText(_ text: String) {
        if let host, host.inputSuspended {
            if text == "\u{1b}" { host.onCancelSuspension() }
            return
        }
        let enter = text == "\n" || text == "\r" || text == "\r\n"
        if let accessory, accessory.hasModifiers, markedTextRange == nil, text.count == 1 {
            accessory.emit(.init(key: enter ? "Enter" : text))
        } else {
            // SwiftTerm clears the input context and emits CR for LF.
            super.insertText(enter && markedTextRange == nil ? "\n" : text)
        }
        updatePreedit()
    }

    override func deleteBackward() {
        if let accessory, accessory.hasModifiers, markedTextRange == nil {
            accessory.emit(.init(key: "Backspace", code: "Backspace"))
        } else {
            super.deleteBackward()
        }
    }

    func focusFromTap() {
        host?.onTerminalTap()
        if !isFirstResponder { _ = becomeFirstResponder() }
    }

    override func becomeFirstResponder() -> Bool {
        let previous = isFirstResponder
        let focused = super.becomeFirstResponder()
        if !previous && focused { host?.onFocusChange(true) }
        compositionLink?.isEnabled = focused
        return focused
    }

    #if DEBUG && targetEnvironment(simulator)
    private func stopHiddenBlink() {
        // SwiftTerm restarts the hidden UIKit caret on focus changes even
        // with a steady Metal cursor. That infinite animation blocks XCTest.
        guard host?.appearance.cursorBlinks == false else { return }
        for view in subviews {
            if let blink = view.layer.animation(forKey: "opacity"), blink.repeatCount > 1 {
                view.layer.removeAnimation(forKey: "opacity")
                view.layer.opacity = 1
            }
        }
    }
    #endif

    override func resignFirstResponder() -> Bool {
        let previous = isFirstResponder
        let resigned = super.resignFirstResponder()
        if previous && resigned { host?.onFocusChange(false) }
        if resigned {
            cancelRepeat()
            accessory?.resetModifiers()
            compositionLink?.isEnabled = false
            preedit.isHidden = true
        }
        return resigned
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        for press in presses {
            guard let key = press.key, let host else {
                super.pressesBegan([press], with: event)
                continue
            }
            let mods = TerminalKey.Modifiers(key.modifierFlags)
            let physical = KeyboardLayout.key(usage: key.keyCode.rawValue, characters: key.characters,
                                              base: key.charactersIgnoringModifiers, modifiers: mods, optionIsMeta: true)
            guard let physical else {
                // This also lets SwiftTerm track held Command and Shift for pointer gestures.
                super.pressesBegan([press], with: event)
                continue
            }
            if (224...231).contains(key.keyCode.rawValue) || physical.key == "CapsLock" {
                // The session contract puts modifiers on each stroke. SwiftTerm uses the
                // modifier transitions themselves for Command-click and Shift-selection.
                super.pressesBegan([press], with: event)
                continue
            }
            if host.inputSuspended {
                if host.isAppShortcut(physical) { next?.pressesBegan([press], with: event) }
                else { host.send(physical) }
                continue
            }
            if physical.modifiers == .control, physical.key.lowercased() == "m",
               markedTextRange == nil, !host.isAppShortcut(physical), let toggle = host.toggleMicrophone {
                toggle()
                continue
            }
            if physical.modifiers == .command {
                switch physical.key.lowercased() {
                case "c" where hasActiveSelection: copy(nil); continue
                case "v": paste(nil); continue
                case "a": selectAll(nil); continue
                case ".": host.send(.init(key: "Escape", code: "Escape")); continue
                default: break
                }
            }
            if host.isAppShortcut(physical) {
                next?.pressesBegan([press], with: event)
                continue
            }
            let language = textInputMode?.primaryLanguage ?? ""
            let ime = ["zh", "ja", "ko"].contains { language.hasPrefix($0) }
            let ordinary = mods.subtracting(.shift).isEmpty && physical.key.count == 1
            let composingOption = !host.appearance.optionIsMeta && mods.contains(.option) && key.characters.isEmpty
            if markedTextRange != nil || (ime && ordinary && accessory?.hasModifiers != true) || composingOption || (ordinary && key.characters.isEmpty) {
                super.pressesBegan([press], with: event)
                continue
            }
            guard let rawStroke = KeyboardLayout.key(usage: key.keyCode.rawValue, characters: key.characters,
                                                  base: key.charactersIgnoringModifiers, modifiers: mods,
                                                  optionIsMeta: host.appearance.optionIsMeta) else { continue }
            // UIKit text repeat applies to its text system. Consumed raw presses need
            // their own repeat. Ignore duplicate began events from an external keyboard.
            guard repeatingPress !== press else { continue }
            cancelRepeat()
            let stroke = accessory?.applyingModifiers(to: rawStroke) ?? rawStroke
            host.send(stroke)
            guard KeyboardLayout.repeats(stroke) else { continue }
            repeatingPress = press
            // UIKit may consume the release before the host receives it.
            // Never keep an ended press alive or repeat it into a new shell.
            repeatTask = Task { [weak self, weak press] in
                do {
                    try await Task.sleep(for: .milliseconds(450))
                    while !Task.isCancelled, let press, press.phase == .began || press.phase == .stationary,
                          self?.isFirstResponder == true,
                          self?.window?.windowScene?.activationState == .foregroundActive {
                        self?.host?.send(stroke)
                        try await Task.sleep(for: .milliseconds(50))
                    }
                    if !Task.isCancelled { self?.cancelRepeat() }
                } catch {}
            }
        }
    }

    // SwiftTerm forwards ended/cancelled to the responder chain after its own bookkeeping.
    func released(_ presses: Set<UIPress>) {
        if let repeatingPress, presses.contains(repeatingPress) { cancelRepeat() }
    }

    func cancelRepeat() {
        repeatTask?.cancel()
        repeatTask = nil
        repeatingPress = nil
    }
}

extension TerminalGridView: UIScribbleInteractionDelegate {}

private extension TerminalKey.Modifiers {
    init(_ flags: UIKeyModifierFlags) {
        self = []
        if flags.contains(.shift) { insert(.shift) }
        if flags.contains(.control) { insert(.control) }
        if flags.contains(.alternate) { insert(.option) }
        if flags.contains(.command) { insert(.command) }
    }
}
#endif
