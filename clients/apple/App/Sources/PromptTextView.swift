import GameController
import SessionKit
import SwiftUI
import TerminalKit
import ThyraKit

/// UITextView preserves marked text, selection and paste-menu routing. The
/// frame is supplied by the grid, never by the text view's intrinsic size.
struct PromptField: UIViewRepresentable {
    let tab: OpenTerminal
    let model: AppEnvironment
    let lineHeight: CGFloat
    @Binding var lines: Int
    @Binding var preview: Bool
    @Environment(\.isEnabled) private var enabled

    func makeUIView(context: Context) -> PromptTextView {
        let view = PromptTextView()
        view.tab = tab
        view.model = model
        view.measure = { lines = $0 }
        view.installTools { preview.toggle() }
        return view
    }

    func updateUIView(_ view: PromptTextView, context: Context) {
        let returned = enabled && !view.isUserInteractionEnabled
        view.isUserInteractionEnabled = enabled
        view.configure(tab, lineHeight: lineHeight)
        if returned { view.takeTyping() }
        if enabled && tab.requestComposerFocus { view.requestFocus() }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: PromptTextView, context: Context) -> CGSize? {
        proposal.replacingUnspecifiedDimensions()
    }
}

final class PromptTextView: UITextView, UITextViewDelegate {
    weak var tab: OpenTerminal?
    weak var model: AppEnvironment?
    var measure: (Int) -> Void = { _ in }
    private let marker = UILabel()
    private let suggestion = UILabel()
    private var lineHeight: CGFloat = 1
    private var laidOut = false
    private var measured = 0
    private var sendButton: UIButton?
    private var microphone: UIButton?

    init() {
        super.init(frame: .zero, textContainer: nil)
        delegate = self
        accessibilityIdentifier = "composer.input"
        accessibilityLabel = "Prompt"
        autocapitalizationType = .none
        autocorrectionType = .no
        smartQuotesType = .no
        smartDashesType = .no
        spellCheckingType = .no
        textContainer.lineFragmentPadding = 0
        contentInsetAdjustmentBehavior = .never
        showsVerticalScrollIndicator = false
        inputAssistantItem.leadingBarButtonGroups = []
        inputAssistantItem.trailingBarButtonGroups = []
        marker.isAccessibilityElement = false
        addSubview(marker)
        suggestion.numberOfLines = 1
        suggestion.lineBreakMode = .byTruncatingTail
        suggestion.isAccessibilityElement = false
        suggestion.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(useSuggestion)))
        addSubview(suggestion)
        NotificationCenter.default.addObserver(self, selector: #selector(takeTyping), name: .GCKeyboardDidConnect, object: nil)
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        takeTyping()
    }

    private var hasKeyboard: Bool {
        #if DEBUG
        // The simulator pairs a software keyboard with its hardware one.
        if ProcessInfo.processInfo.arguments.contains("--typing-keyboard") { return true }
        #endif
        return tab?.grid?.hasHardwareKeyboard == true
    }

    /// A shown composer gets what a hardware keyboard types, the first letter of
    /// an input method included, unless the user is typing somewhere else. Focused
    /// before its first layout, the view would leave its caret at the edge.
    @objc func takeTyping() {
        Task { [weak self] in
            guard let self, laidOut, isUserInteractionEnabled, let window, let tab, tab.isComposerVisible,
                  tab.composerTakesTyping, !tab.keyboardDismissed, hasKeyboard, !window.isEditingText else { return }
            _ = becomeFirstResponder()
        }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func installTools(preview: @escaping () -> Void) {
        guard let tab, let height = tab.grid?.inputAccessoryHeight, height > 0 else { return }
        let bar = UIInputView(frame: CGRect(x: 0, y: 0, width: 320, height: height), inputViewStyle: .keyboard)
        bar.autoresizingMask = .flexibleWidth
        let stack = UIStackView()
        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.distribution = .equalSpacing
        bar.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: bar.safeAreaLayoutGuide.leadingAnchor, constant: 4),
            stack.trailingAnchor.constraint(equalTo: bar.safeAreaLayoutGuide.trailingAnchor, constant: -4),
            stack.topAnchor.constraint(equalTo: bar.topAnchor), stack.bottomAnchor.constraint(equalTo: bar.bottomAnchor)
        ])
        @discardableResult func tool(_ label: String, _ icon: String, _ id: String, _ action: @escaping () -> Void) -> UIButton {
            let button = UIButton(type: .system)
            button.setImage(UIImage(systemName: icon), for: .normal)
            button.accessibilityLabel = label
            button.accessibilityIdentifier = "composer." + id
            button.addAction(UIAction { _ in action() }, for: .touchUpInside)
            stack.addArrangedSubview(button)
            button.widthAnchor.constraint(equalToConstant: 44).isActive = true
            return button
        }
        if tab.session.backend is ThyraSession {
            let mic = VoiceButton(tab: tab).makeButton()
            mic.accessibilityIdentifier = "composer.microphone"
            stack.addArrangedSubview(mic)
            mic.widthAnchor.constraint(equalToConstant: 44).isActive = true
            microphone = mic
        }
        if tab.session.descriptor.kind == .thyra {
            tool("Insert Image", "photo.badge.plus", "image") { [weak self] in
                if let model = self?.model { model.imageInsertion.start(model) }
            }
        }
        tool("Preview Markdown", "doc.richtext", "togglePreview", preview)
        tool("Use Terminal", "terminal", "grid") { [weak tab] in
            tab?.keyboardDismissed = false
            tab?.grid?.focusKeyboard(showAccessory: true)
        }
        tool("Hide Keyboard", "keyboard.chevron.compact.down", "dismiss") { [weak self, weak tab] in
            tab?.keyboardDismissed = true
            self?.resignFirstResponder()
        }
        sendButton = tool("Send Prompt", "arrow.up.circle.fill", "send") { [weak self] in self?.sendDraft() }
        inputAccessoryView = bar
    }

    func configure(_ tab: OpenTerminal, lineHeight: CGFloat) {
        let grid = tab.grid
        let face = grid?.terminalFont ?? .monospacedSystemFont(ofSize: 12, weight: .regular)
        if font != face || self.lineHeight != lineHeight {
            self.lineHeight = lineHeight
            font = face
            marker.font = face
            let style = NSMutableParagraphStyle()
            style.minimumLineHeight = lineHeight
            style.maximumLineHeight = lineHeight
            typingAttributes = [.font: face, .paragraphStyle: style]
        }
        backgroundColor = grid?.promptBackground ?? .systemBackground
        textColor = grid?.terminalForeground ?? .label
        keyboardAppearance = grid?.traitCollection.userInterfaceStyle == .dark ? .dark : .light
        let box = tab.prompt.box
        marker.text = box?.promptChar ?? ">"
        marker.textColor = tintColor
        let offset = box?.kind == .claudeFramed ? 4 : box?.kind == .cursor && box?.inputLeft == 4 ? 3 : 2
        let cell = ("W" as NSString).size(withAttributes: [.font: face]).width
        textContainerInset = UIEdgeInsets(top: 0, left: cell * CGFloat(offset), bottom: 0, right: cell)
        marker.frame = CGRect(x: cell * CGFloat(offset - 2), y: 0, width: cell * 2, height: lineHeight)
        if text != tab.composerDraft, markedTextRange == nil {
            let replacement = tab.composerDraft
            var selection = tab.draftSelection
            // An explicit insertion (dictation or image) already moved the model
            // caret. Otherwise anchor an active selection to unchanged text.
            if isFirstResponder, selection == selectedRange {
                selection = DraftContent.selection(selectedRange, from: text, to: replacement)
            }
            text = replacement
            if let selection, Range(selection, in: replacement) != nil { selectedRange = selection }
            else { selectedRange = NSRange(location: replacement.utf16.count, length: 0) }
            tab.draftSelection = selectedRange
        }
        suggestion.text = tab.promptSuggestion
        suggestion.font = face
        suggestion.textColor = (textColor ?? .label).withAlphaComponent(0.5)
        suggestion.frame = CGRect(x: cell * CGFloat(offset), y: 0,
                                  width: max(0, bounds.width - cell * CGFloat(offset + 1)), height: lineHeight)
        showSuggestion()
        if let microphone { VoiceButton(tab: tab).updateButton(microphone) }
        sendButton?.isEnabled = !tab.composerDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.width > 0, lineHeight > 0 else { return }
        if !laidOut {
            laidOut = true
            takeTyping()
        }
        let height = sizeThatFits(CGSize(width: bounds.width, height: .greatestFiniteMagnitude)).height
        let count = text.isEmpty ? 1 : max(1, min(5, Int((height / lineHeight).rounded())))
        if measured != count {
            measured = count
            Task { [weak self] in self?.measure(count) }
        }
    }

    /// Before the first tap the label must let the composer take the focus.
    private func showSuggestion() {
        suggestion.isHidden = !text.isEmpty || markedTextRange != nil || suggestion.text?.isEmpty != false
        suggestion.isUserInteractionEnabled = isFirstResponder
        accessibilityHint = suggestion.isHidden ? nil : "Suggested: \(suggestion.text ?? "")"
    }

    /// Forwarded, the key would make the agent enter it in its own box, which
    /// the composer then yields to.
    @discardableResult @objc private func useSuggestion() -> Bool {
        guard !suggestion.isHidden, isUserInteractionEnabled, let value = suggestion.text else { return false }
        insertText(value)
        return true
    }

    func requestFocus() {
        Task { [weak self] in
            guard let self, window != nil, tab?.requestComposerFocus == true else { return }
            if becomeFirstResponder() { tab?.requestComposerFocus = false }
        }
    }

    func textViewDidBeginEditing(_ textView: UITextView) {
        tab?.grid?.activeTile.composerEditing = true
        tab?.keyboardDismissed = false
        tab?.composerHasTools = inputAccessoryView != nil
        tab?.composerEditing = true
        tab?.requestComposerFocus = false
        showSuggestion()
    }
    func textViewDidEndEditing(_ textView: UITextView) {
        tab?.grid?.activeTile.composerEditing = false
        showSuggestion()
        tab?.composing = false
        tab?.composerEditing = false
    }
    override func setMarkedText(_ markedText: String?, selectedRange: NSRange) {
        super.setMarkedText(markedText, selectedRange: selectedRange)
        tab?.composing = markedTextRange != nil
        showSuggestion()
    }
    override func unmarkText() {
        super.unmarkText()
        tab?.composing = false
        showSuggestion()
    }
    func textViewDidChange(_ textView: UITextView) {
        tab?.composing = markedTextRange != nil
        tab?.composerDraft = text
        tab?.draftSelection = selectedRange
        showSuggestion()
    }
    func textViewDidChangeSelection(_ textView: UITextView) {
        if tab?.composerDraft == text { tab?.draftSelection = selectedRange }
    }

    private func sendDraft() {
        guard markedTextRange == nil, isUserInteractionEnabled else { return }
        tab?.submitDraft()
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(handleKey(_:)) { return markedTextRange == nil && isUserInteractionEnabled }
        if action == #selector(paste(_:)), acceptsImage { return true }
        return super.canPerformAction(action, withSender: sender)
    }

    private var acceptsImage: Bool {
        tab?.session.descriptor.kind == .thyra && UIPasteboard.general.hasImages && !UIPasteboard.general.hasStrings
    }

    override func paste(_ sender: Any?) {
        if acceptsImage, let model, model.current?.voiceTarget === tab { model.imageInsertion.start(model, paste: true) }
        else { super.paste(sender) }
    }

    func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText value: String) -> Bool {
        guard markedTextRange == nil, text.isEmpty, let tab else { return true }
        if value == "\t", useSuggestion() { return false }
        if value == "\n" || value == "\t" {
            tab.forwardPromptKey(.init(key: value == "\n" ? "Enter" : "Tab"))
            return false
        }
        if tab.promptDecision.selection && value.count == 1 && "0123456789yYnN".contains(value) {
            tab.forwardPromptKey(.init(key: value))
            return false
        }
        return true
    }

    override var keyCommands: [UIKeyCommand]? {
        promptCommands(hardware: tab?.grid?.hasHardwareKeyboard == true)
    }

    func promptCommands(hardware: Bool) -> [UIKeyCommand]? {
        guard markedTextRange == nil, let tab else { return super.keyCommands }
        var bindings: [(String, UIKeyModifierFlags)] = [("\r", .command), ("\r", .control), ("m", .control)]
        if hardware && !text.isEmpty {
            bindings += [("\r", []), ("\r", .shift)]
        }
        if text.isEmpty {
            bindings += [(UIKeyCommand.inputEscape, UIKeyModifierFlags()), (UIKeyCommand.inputUpArrow, UIKeyModifierFlags()), (UIKeyCommand.inputDownArrow, UIKeyModifierFlags()),
                         ("\t", UIKeyModifierFlags()), ("\t", .shift), ("c", .control), ("r", .control), ("l", .control)]
            if !suggestion.isHidden { bindings.append((UIKeyCommand.inputRightArrow, UIKeyModifierFlags())) }
            if tab.promptDecision.selection { bindings += [(UIKeyCommand.inputLeftArrow, UIKeyModifierFlags()), (UIKeyCommand.inputRightArrow, UIKeyModifierFlags())] }
        }
        return bindings.map { input, flags in
            let command = UIKeyCommand(input: input, modifierFlags: flags, action: #selector(handleKey(_:)))
            command.wantsPriorityOverSystemBehavior = true
            return command
        } + (super.keyCommands ?? [])
    }

    @objc private func handleKey(_ command: UIKeyCommand) {
        guard let tab, let input = command.input, markedTextRange == nil, isUserInteractionEnabled else { return }
        if input == "\r" {
            if command.modifierFlags == .shift { insertText("\n") }
            else { sendDraft() }
            return
        }
        if input == "m" { tab.grid?.toggleMicrophone?(); return }
        guard text.isEmpty else { return }
        if input == "\t" || input == UIKeyCommand.inputRightArrow, command.modifierFlags.isEmpty, useSuggestion() { return }
        let key = [UIKeyCommand.inputEscape: "Escape", UIKeyCommand.inputUpArrow: "ArrowUp",
                   UIKeyCommand.inputDownArrow: "ArrowDown", UIKeyCommand.inputLeftArrow: "ArrowLeft",
                   UIKeyCommand.inputRightArrow: "ArrowRight", "\t": "Tab"][input] ?? input
        tab.forwardPromptKey(.init(key: key, modifiers: command.modifierFlags == .control ? .control :
                                    command.modifierFlags == .shift ? .shift : []))
    }
}

private extension UIView {
    var isEditingText: Bool { isFirstResponder && self is any UITextInput || subviews.contains(where: \.isEditingText) }
}
