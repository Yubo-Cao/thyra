#if canImport(UIKit)
import SessionKit
import SwiftTerm
import Synchronization
import UIKit

/// SwiftTerm owns UITextInput, terminal selection, mouse protocols and clipboard paste.
@MainActor
final class TerminalGridView: TerminalView {
    weak var host: PaneTile?
    var accessory: AccessoryBar?
    private weak var repeatingPress: UIPress?
    private var repeatTask: Task<Void, Never>?
    private let preedit = UILabel()
    private var compositionLink: UIUpdateLink?
    private let echoLabel = UILabel()
    private let echoCaret = UIView()
    private var echo: TerminalEcho?
    private var echoExpiry: Task<Void, Never>?
    // SwiftTerm 1.99.6 omits DECTCEM from its copied snapshots. The parser
    // invokes these two delegates under its lock, off the main actor.
    private nonisolated let cursorShown = Mutex(true)

    nonisolated override func showCursor(source: Terminal) {
        cursorShown.withLock { $0 = true }
        super.showCursor(source: source)
    }

    nonisolated override func hideCursor(source: Terminal) {
        cursorShown.withLock { $0 = false }
        super.hideCursor(source: source)
    }

    func configureInput() {
        accessibilityLabel = "Terminal"
        accessibilityIdentifier = "terminal.surface"
        notifyUpdateChanges = true
        for overlay in [echoLabel, echoCaret, preedit] {
            overlay.isHidden = true
            overlay.isAccessibilityElement = false
            overlay.isUserInteractionEnabled = false
            addSubview(overlay)
        }
        echoLabel.lineBreakMode = .byClipping
        echoLabel.clipsToBounds = true
        preedit.layer.cornerRadius = 3
        preedit.clipsToBounds = true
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

    override func didMoveToWindow() {
        super.didMoveToWindow()
        guard window != nil else { cancelPredictions(); return }
        Task { [weak self] in
            await TerminalCore.warmUp()
            self?.host?.updateEchoPolicy()
            self?.host?.scheduleScreenSummary()
        }
    }

    private var liveCursor: Bool {
        cursorShown.withLock { $0 } && bounds.maxY >= contentSize.height - 1
    }

    private func cellSize(_ dimensions: TerminalDimensions) -> CGSize {
        let size = getOptimalFrameSize().size
        return CGSize(width: size.width / CGFloat(max(1, dimensions.cols)),
                      height: size.height / CGFloat(max(1, dimensions.rows)))
    }

    private(set) var inputBackground: UIColor?

    func screenSummary(in container: UIView) -> TerminalScreenSummary {
        inputBackground = nil
        let snapshot = terminalStateSnapshot()
        let rows = snapshot.visibleRows.map(\.text)
        let row = snapshot.cursor.row, col = snapshot.cursor.col
        let columns = snapshot.dimensions.cols
        let box = PromptBoxDetector.detect(rows: rows, cursorRow: row, cursorCol: col, columns: columns) { [self] range in
            // As in undimmedLine on web, ignore a dim hint and Cursor's
            // inverse first hint cell. Pane grids have no local history,
            // but SwiftTerm still addresses styled cells by absolute row.
            guard host?.session.descriptor.kind == .thyra,
                  let top = terminalContentSnapshot(region: .rows(0..<0))?.liveTopRow,
                  let input = terminalContentSnapshot(region: .rows(top + range.lowerBound ..< top + range.upperBound + 1)),
                  input.rows.map(\.text) == Array(rows[range]) else { return nil }
            if let marker = input.rows.first?.cells.first(where: { !$0.isBlank }),
               case .trueColor(let red, let green, let blue) = marker.attribute.bg {
                inputBackground = UIColor(red: CGFloat(red) / 255, green: CGFloat(green) / 255,
                                          blue: CGFloat(blue) / 255, alpha: 1)
            }
            return input.rows.map { $0.undimmedLine }
        }
        let frame = box.map { box in
            let cell = cellSize(snapshot.dimensions)
            let inset = box.kind == .cursor && box.inputLeft == 4 && columns >= 6 ? 1 : 0
            let left = box.kind == .claudeFramed ? box.inputLeft - 4 : inset
            let end = box.kind == .claudeFramed ? min(columns, box.inputRight + 2) : columns - inset
            let rect = CGRect(x: CGFloat(left) * cell.width,
                              y: CGFloat(snapshot.viewportRow + box.inputTop) * cell.height,
                              width: CGFloat(max(0, end - left)) * cell.width,
                              height: CGFloat(box.inputBottom - box.inputTop + 1) * cell.height)
            return convert(rect, to: container)
        }
        return TerminalScreenSummary(rows: rows, cursorRow: row, cursorCol: col,
                                     cursorVisible: liveCursor && rows.indices.contains(row),
                                     promptBox: box, promptBoxFrame: frame)
    }

    func cancelPredictions(seq: Int? = nil) {
        echo?.reset(now: CACurrentMediaTime() * 1000, seq: seq)
        echoExpiry?.cancel()
        echoExpiry = nil
        hidePrediction()
    }

    private func hidePrediction() {
        echoLabel.isHidden = true
        echoLabel.attributedText = nil
        echoCaret.isHidden = true
    }

    // SwiftTerm delivers UI input synchronously. Only preview a matching
    // payload: IME replacement, paste and terminal reports can send other bytes.
    private var expectedEdit: TerminalEcho.Edit?

    func sendTyped(_ bytes: ArraySlice<UInt8>, edit: TerminalEcho.Edit?) {
        expectedEdit = edit
        defer { expectedEdit = nil }
        send(data: bytes)
    }

    func predictBytes(_ bytes: ArraySlice<UInt8>, seq: Int?) {
        defer { expectedEdit = nil }
        switch expectedEdit {
        case .insert(let text) where bytes.elementsEqual(text.utf8):
            predict(.insert(text), seq: seq)
        case .backspace where bytes.elementsEqual([127]) || bytes.elementsEqual([8]):
            predict(.backspace, seq: seq)
        default:
            predict(nil, seq: seq)
        }
    }

    func predict(_ edit: TerminalEcho.Edit?, seq: Int?) {
        guard let edit else { cancelPredictionsForInput(seq: seq); return }
        if echo == nil { echo = TerminalEcho() }
        updatePrediction(edit, seq: seq)
    }

    func cancelPredictionsForInput(seq: Int?) {
        // Even the first input can leave the screen behind.
        if echo == nil { echo = TerminalEcho() }
        cancelPredictions(seq: seq)
    }

    func acknowledgeInput(_ seq: Int) {
        echo?.ack(seq, now: CACurrentMediaTime() * 1000)
        reconcilePrediction()
    }

    func reconcilePrediction() {
        if echo?.deadline != nil { updatePrediction(nil) }
    }

    private func updatePrediction(_ edit: TerminalEcho.Edit?, seq: Int? = nil) {
        guard let host, host.canPredictInput, !hasActiveSelection,
              bounds.maxY >= contentSize.height - 1 else { cancelPredictions(seq: seq); return }
        guard let echo else { return }
        let state = terminalContentSnapshot(region: .viewport)
        let deadline = echo.deadline
        let overlay = echo.update(edit, state: state, visible: cursorShown.withLock { $0 },
                                  now: CACurrentMediaTime() * 1000, rtt: host.measuredLinkRTTMs ?? 0, seq: seq)
        if echo.deadline != deadline {
            echoExpiry?.cancel()
            echoExpiry = nil
            if let expires = echo.deadline {
                echoExpiry = Task { [weak self] in
                    let delay = max(0, expires - CACurrentMediaTime() * 1000)
                    do { try await Task.sleep(for: .milliseconds(delay)) } catch { return }
                    guard let self, self.echo?.deadline == expires else { return }
                    // Reconcile runs the engine's expiry logic. It can retain
                    // queued edits with a new deadline and no visible overlay.
                    reconcilePrediction()
                }
            }
        }
        guard let overlay else { hidePrediction(); return }
        let dimensions = state?.dimensions ?? terminalDimensions
        let cell = cellSize(dimensions)
        let top = max(0, contentSize.height - CGFloat(dimensions.rows) * cell.height)
        // A deletion must also cover the old inverse cursor to the right.
        let cover = max(overlay.width, overlay.eraseCols + (overlay.blockCursor ? 1 : 0))
        let rect = CGRect(x: CGFloat(overlay.col) * cell.width,
                          y: top + CGFloat(overlay.row) * cell.height,
                          width: CGFloat(cover) * cell.width, height: cell.height)
        echoLabel.frame = rect
        echoLabel.backgroundColor = nativeBackgroundColor
        echoLabel.attributedText = NSAttributedString(string: overlay.text, attributes: [
            .font: font, .foregroundColor: nativeForegroundColor,
            .underlineStyle: NSUnderlineStyle.single.union(.patternDot).rawValue,
            .underlineColor: nativeForegroundColor.withAlphaComponent(0.55),
        ])
        let x = CGFloat(overlay.cursorCol) * cell.width
        echoCaret.frame = CGRect(x: overlay.blockCursor ? x : x - 1, y: rect.minY,
                                 width: overlay.blockCursor ? cell.width : 1, height: rect.height)
        echoCaret.backgroundColor = nativeForegroundColor.withAlphaComponent(overlay.blockCursor ? 1 : 0.7)
        echoLabel.isHidden = false
        echoCaret.isHidden = false
        bringSubviewToFront(echoLabel)
        bringSubviewToFront(echoCaret)
        if !preedit.isHidden { bringSubviewToFront(preedit) }
    }

    private func updatePreedit() {
        guard let range = markedTextRange, let marked = text(in: range), !marked.isEmpty else {
            if !preedit.isHidden { preedit.isHidden = true }
            return
        }
        // Pinyin and other IMEs deliver the first letter as marked text.
        // Only intercept the start of composition. A modifier tapped later
        // must not consume the letter already displayed on the previous frame.
        if preedit.isHidden, let accessory, accessory.hasModifiers, marked.utf8.count == 1,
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
            let row = snapshot.visibleRows[snapshot.cursor.row].text
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--slow-echo"), !echoLabel.isHidden,
               !echoCaret.isHidden, echoCaret.frame.width > 1 {
                return row + "|block-preview=" + (echoLabel.text ?? "")
            }
            #endif
            return row
        }
        set { super.accessibilityValue = newValue }
    }

    override var editingInteractionConfiguration: UIEditingInteractionConfiguration { .none }

    override var hasText: Bool { true }

    override func paste(_ sender: Any?) {
        guard let host, host.pasteToPane != nil else { super.paste(sender); return }
        guard !host.inputSuspended else { return }
        let board = UIPasteboard.general
        if board.hasStrings, let text = board.string { host.paste(text) }
        else if board.hasImages { cancelPredictions(); host.onPasteImage?() }
    }

    override func insertText(_ text: String) {
        if let undelivered = host?.undelivered, text != "\u{1b}" { undelivered(text); return }
        if let host, host.exited, text != "\u{1b}" { host.undeliveredText(text); return }
        if let host, host.inputSuspended {
            if text == "\u{1b}" { host.onCancelSuspension() }
            return
        }
        let enter = text == "\n" || text == "\r" || text == "\r\n"
        if let accessory, accessory.hasModifiers, markedTextRange == nil, text.count == 1 {
            accessory.emit(.init(key: enter ? "Enter" : (text == "\t" ? "Tab" : text)))
        } else {
            expectedEdit = enter ? nil : .insert(text)
            defer { expectedEdit = nil }
            // SwiftTerm clears the input context and emits CR for LF.
            super.insertText(enter && markedTextRange == nil ? "\n" : text)
        }
        updatePreedit()
    }

    override func deleteBackward() {
        if let accessory, accessory.hasModifiers, markedTextRange == nil {
            accessory.emit(.init(key: "Backspace", code: "Backspace"))
        } else {
            expectedEdit = markedTextRange == nil ? .backspace : nil
            defer { expectedEdit = nil }
            super.deleteBackward()
        }
    }

    func focusFromTap() {
        if let host, !host.active { host.activate(); return }
        host?.onTerminalTap()
        if !isFirstResponder { _ = becomeFirstResponder() }
    }

    override func becomeFirstResponder() -> Bool {
        guard host?.active != false else { return false }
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
            cancelPredictions()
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
                cancelPredictions()
                toggle()
                continue
            }
            if physical.modifiers == .command {
                switch physical.key.lowercased() {
                case "c" where hasActiveSelection: cancelPredictions(); copy(nil); continue
                case "v": paste(nil); continue
                case "a": cancelPredictions(); selectAll(nil); continue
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
