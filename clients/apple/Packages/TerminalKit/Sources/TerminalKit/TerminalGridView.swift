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
    private var echoLabels: [UILabel] = []
    private var echoFrame: TerminalContentSnapshot?
    private var echoCursorVisible = true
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
        for overlay in [echoCaret, preedit] {
            overlay.isHidden = true
            overlay.isAccessibilityElement = false
            overlay.isUserInteractionEnabled = false
            addSubview(overlay)
        }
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
        let cursorVisible = liveCursor && rows.indices.contains(row)
        let box = PromptBoxDetector.detect(rows: rows, cursorRow: row, cursorCol: col, columns: columns,
                                           cursorVisible: cursorVisible) { [self] range in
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
                                     cursorVisible: cursorVisible,
                                     isAlternateBuffer: terminalInputStateSnapshot()?.isAlternateBuffer == true,
                                     promptBox: box, promptBoxFrame: frame)
    }

    /// Without input the screen only falls behind if edits are on their way.
    func cancelPredictions() {
        if echo?.deadline != nil { echo?.reset(now: CACurrentMediaTime() * 1000) }
        clearPrediction()
    }

    private func clearPrediction() {
        echoExpiry?.cancel()
        echoExpiry = nil
        echoFrame = nil
        hidePrediction()
    }

    private func hidePrediction() {
        for label in echoLabels where !label.isHidden { label.isHidden = true; label.attributedText = nil }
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
        predict(expectedEdit?.matches(bytes) == true ? expectedEdit : nil, seq: seq)
    }

    func predict(_ edit: TerminalEcho.Edit?, seq: Int?) {
        guard let edit else { cancelPredictionsForInput(seq: seq); return }
        if echo == nil { echo = TerminalEcho() }
        updatePrediction(edit, seq: seq)
    }

    func cancelPredictionsForInput(seq: Int?) {
        // Even the first input can leave the screen behind.
        if echo == nil { echo = TerminalEcho() }
        echo?.reset(now: CACurrentMediaTime() * 1000, seq: seq)
        clearPrediction()
    }

    func acknowledgeInput(_ seq: Int) {
        echo?.ack(seq, now: CACurrentMediaTime() * 1000)
        reconcilePrediction()
    }

    // A feed can finish before SwiftTerm submits the corresponding frame.
    // Only advance the preview's screen from the frame callback. Acks,
    // deadlines and intervening keys all see the same painted cells.
    func predictionFrameChanged() {
        guard host?.canPredictInput == true, isFirstResponder || echo?.deadline != nil else {
            echoFrame = nil
            return
        }
        captureEchoFrame()
        reconcilePrediction()
    }

    private func captureEchoFrame() {
        echoFrame = terminalContentSnapshot(region: .viewport)
        echoCursorVisible = cursorShown.withLock { $0 }
    }

    private func reconcilePrediction() {
        if echo?.deadline != nil { updatePrediction(nil) }
    }

    private func updatePrediction(_ edit: TerminalEcho.Edit?, seq: Int? = nil) {
        guard let host, host.canPredictInput, !hasActiveSelection,
              bounds.maxY >= contentSize.height - 1 else {
            if edit == nil { cancelPredictions() } else { cancelPredictionsForInput(seq: seq) }
            return
        }
        guard let echo else { return }
        if echoFrame == nil { captureEchoFrame() }
        let state = echoFrame
        let deadline = echo.deadline
        let overlay = echo.update(edit, state: state, visible: echoCursorVisible,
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
        guard let overlay, let source = echo.sourceScreen else { hidePrediction(); return }
        UIView.performWithoutAnimation {
            paint(overlay, on: source, restoring: echo.partial)
        }
    }

    private func paint(_ overlay: TerminalEcho.Overlay, on state: TerminalContentSnapshot, restoring: Bool) {
        let cell = cellSize(state.dimensions)
        let top = max(0, contentSize.height - CGFloat(state.dimensions.rows) * cell.height)
        let runs = overlay.runs(on: state, restoring: restoring)
        while echoLabels.count < runs.count {
            let label = UILabel()
            label.isAccessibilityElement = false
            label.lineBreakMode = .byClipping
            label.clipsToBounds = true
            insertSubview(label, belowSubview: echoCaret)
            echoLabels.append(label)
        }
        for (i, label) in echoLabels.enumerated() {
            guard i < runs.count else {
                label.isHidden = true
                label.attributedText = nil
                continue
            }
            draw(runs[i], in: label, top: top, cell: cell, palette: state.palette)
            label.isHidden = false
        }
        let x = CGFloat(overlay.cursorCol) * cell.width
        echoCaret.frame = CGRect(x: overlay.blockCursor ? x : x - 1,
                                 y: top + CGFloat(overlay.cursorRow) * cell.height,
                                 width: overlay.blockCursor ? cell.width : 1, height: cell.height)
        echoCaret.backgroundColor = nativeForegroundColor.withAlphaComponent(overlay.blockCursor ? 1 : 0.7)
        echoCaret.isHidden = false
        bringSubviewToFront(echoCaret)
        if !preedit.isHidden { bringSubviewToFront(preedit) }
    }

    /// Rows of cells drawn as the engine would, top to bottom.
    func rowsView(_ rows: [[TerminalEcho.Overlay.Run]], palette: [SwiftTerm.Color]) -> UIView {
        let cell = cellSize(terminalDimensions)
        let view = TerminalRowsView(frame: CGRect(x: 0, y: 0, width: bounds.width, height: CGFloat(rows.count) * cell.height))
        view.backgroundColor = nativeBackgroundColor
        view.thickness = max(1, (CTFontGetUnderlineThickness(font) * 1.35 * traitCollection.displayScale).rounded(),
                             traitCollection.displayScale.rounded())
        view.baseline = ceil(CTFontGetDescent(font) + CTFontGetLeading(font))
        let label = UILabel()
        for (row, runs) in rows.enumerated() {
            for run in runs {
                draw(run, in: label, top: CGFloat(row) * cell.height, cell: cell, palette: palette)
                view.runs.append(.init(frame: label.frame, background: label.backgroundColor, text: label.attributedText,
                                       centered: label.textAlignment == .center))
            }
        }
        return view
    }

    private func draw(_ run: TerminalEcho.Overlay.Run, in label: UILabel, top: CGFloat, cell: CGSize, palette: [SwiftTerm.Color]) {
        label.frame = CGRect(x: CGFloat(run.col) * cell.width, y: top + CGFloat(run.row) * cell.height,
                             width: CGFloat(run.width) * cell.width, height: cell.height)
        // The engine centers a wide glyph in its two cells.
        label.textAlignment = run.width == 2 && run.text.count == 1 ? .center : .left
        style(label, run: run, palette: palette)
        // Fonts draw half blocks short of the cell; box edges are made of them.
        if let ink = label.halfBlockColor {
            label.attributedText = nil
            label.backgroundColor = ink
            label.frame.size.height /= 2
            if run.text.hasPrefix("\u{2584}") { label.frame.origin.y += cell.height / 2 }
        }
    }

    private func style(_ label: UILabel, run: TerminalEcho.Overlay.Run, palette: [SwiftTerm.Color]) {
        let attr = run.attribute
        let flags = run.predicted ? CharacterStyle.none : attr.style
        func color(_ value: Attribute.Color, foreground: Bool, bold: Bool = false) -> UIColor {
            let base = foreground ? nativeForegroundColor : nativeBackgroundColor
            switch value {
            case .defaultColor: return base
            case .defaultInvertedColor: return foreground ? nativeBackgroundColor : nativeForegroundColor
            case .ansi256(let code):
                let index = Int(code) + (useBrightColors && bold && code < 8 ? 8 : 0)
                return palette.indices.contains(index) ? palette[index].uiColor : base
            case let .trueColor(r, g, b):
                return UIColor(red: CGFloat(r) / 255, green: CGFloat(g) / 255, blue: CGFloat(b) / 255, alpha: 1)
            }
        }
        var fg = run.predicted ? nativeForegroundColor : color(attr.fg, foreground: true, bold: flags.contains(.bold))
        // SwiftTerm's .empty sentinel uses defaultInvertedColor for its background.
        var bg = attr == .empty ? nativeBackgroundColor : color(attr.bg, foreground: false)
        if flags.contains(.inverse) { swap(&fg, &bg) }
        if flags.contains(.dim) { fg = fg.halfway(to: bg) }
        label.backgroundColor = bg
        guard !run.text.isEmpty, !flags.contains(.invisible) else { label.attributedText = nil; return }
        var traits: UIFontDescriptor.SymbolicTraits = []
        if flags.contains(.bold) { traits.insert(.traitBold) }
        if flags.contains(.italic) { traits.insert(.traitItalic) }
        var face = font
        if !traits.isEmpty, let descriptor = font.fontDescriptor.withSymbolicTraits(traits) {
            face = UIFont(descriptor: descriptor, size: font.pointSize)
        }
        var attributes: [NSAttributedString.Key: Any] = [
            .font: face, .foregroundColor: fg,
        ]
        if run.predicted {
            attributes[.underlineStyle] = NSUnderlineStyle.single.union(.patternDot).rawValue
            attributes[.underlineColor] = fg.withAlphaComponent(0.55)
        } else if flags.contains(.underline) {
            let underline: NSUnderlineStyle = switch attr.underlineStyle {
            case .double: .double
            case .dotted: [.single, .patternDot]
            case .dashed: [.single, .patternDash]
            default: .single
            }
            attributes[.underlineStyle] = underline.rawValue
            if let ink = attr.underlineColor { attributes[.underlineColor] = color(ink, foreground: true) }
        }
        if flags.contains(.crossedOut) { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
        label.attributedText = NSAttributedString(string: run.text, attributes: attributes)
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
        // Text still on its way is shown already: continue after it.
        let caret = echoCaret.isHidden ? caretFrame : echoCaret.frame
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
            if ProcessInfo.processInfo.arguments.contains("--slow-echo"),
               !echoCaret.isHidden, echoCaret.frame.width > 1 {
                let visible = echoLabels.filter { !$0.isHidden }
                func text(at y: CGFloat) -> String {
                    visible.filter { abs($0.frame.minY - y) < 0.5 }.compactMap(\.text).joined()
                }
                let y = echoCaret.frame.minY
                return row + "|block-preview=" + text(at: y) + "|above=" + text(at: y - echoCaret.frame.height)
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

    override func copy(_ sender: Any?) {
        let text = getSelection() ?? ""
        super.copy(sender)
        if !text.isEmpty { host?.selectionCopied(text) }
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
        if previous && resigned {
            host?.gridResigned()
            host?.onFocusChange(false)
        }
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
            let composingOption = physical.key != "Enter" && !host.appearance.optionIsMeta && mods.contains(.option) && key.characters.isEmpty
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

private extension UIColor {
    /// The engine's faint text.
    func halfway(to other: UIColor) -> UIColor {
        var a = (CGFloat.zero, CGFloat.zero, CGFloat.zero, CGFloat.zero), b = a
        guard getRed(&a.0, green: &a.1, blue: &a.2, alpha: &a.3),
              other.getRed(&b.0, green: &b.1, blue: &b.2, alpha: &b.3) else { return withAlphaComponent(0.5) }
        return UIColor(red: (a.0 + b.0) / 2, green: (a.1 + b.1) / 2, blue: (a.2 + b.2) / 2, alpha: a.3)
    }
}

private extension UILabel {
    /// The ink of a label that holds only upper or only lower half blocks.
    var halfBlockColor: UIColor? {
        guard let text = attributedText, let first = text.string.first, "\u{2580}\u{2584}".contains(first),
              text.string.allSatisfy({ $0 == first }) else { return nil }
        return text.attribute(.foregroundColor, at: 0, effectiveRange: nil) as? UIColor
    }
}
#endif
