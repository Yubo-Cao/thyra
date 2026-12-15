#if canImport(UIKit)
import SwiftUI
import Runestone
import TreeSitterBashRunestone
import TreeSitterCRunestone
import TreeSitterCPPRunestone
import TreeSitterCSSRunestone
import TreeSitterGoRunestone
import TreeSitterHTMLRunestone
import TreeSitterJSONRunestone
import TreeSitterJavaScriptRunestone
import TreeSitterMarkdownRunestone
import TreeSitterPythonRunestone
import TreeSitterRustRunestone
import TreeSitterSwiftRunestone
import TreeSitterTOMLRunestone
import TreeSitterTSXRunestone
import TreeSitterTypeScriptRunestone
import TreeSitterYAMLRunestone

private extension SourceLanguage {
    var grammar: TreeSitterLanguage {
        switch self {
        case .swift: .swift
        case .typeScript: .typeScript
        case .tsx: .tsx
        case .javaScript: .javaScript
        case .python: .python
        case .rust: .rust
        case .go: .go
        case .json: .json
        case .yaml: .yaml
        case .toml: .toml
        case .markdown: .markdown
        case .bash: .bash
        case .c: .c
        case .cpp: .cpp
        case .css: .css
        case .html: .html
        }
    }
}

private final class CodeTheme: Runestone.Theme {
    let font = UIFont.monospacedSystemFont(ofSize: 14, weight: .regular)
    let lineNumberFont = UIFont.monospacedSystemFont(ofSize: 12, weight: .medium)
    let textColor: UIColor
    let gutterBackgroundColor: UIColor
    let palette: [UIColor]
    var gutterHairlineColor: UIColor { textColor.withAlphaComponent(0.1) }
    var lineNumberColor: UIColor { textColor.withAlphaComponent(0.55) }
    var selectedLineBackgroundColor: UIColor { textColor.withAlphaComponent(0.08) }
    var selectedLinesLineNumberColor: UIColor { textColor }
    var selectedLinesGutterBackgroundColor: UIColor { selectedLineBackgroundColor }
    var invisibleCharactersColor: UIColor { lineNumberColor }
    var pageGuideHairlineColor: UIColor { gutterHairlineColor }
    var pageGuideBackgroundColor: UIColor { gutterBackgroundColor }
    var markedTextBackgroundColor: UIColor { selectedLineBackgroundColor }

    init(background: UIColor, foreground: UIColor, palette: [UIColor]) {
        gutterBackgroundColor = background
        textColor = foreground
        self.palette = palette
    }
    func textColor(for highlightName: String) -> UIColor? {
        guard palette.count >= 8 else { return nil }
        switch highlightName.split(separator: ".").first {
        case "keyword", "conditional", "repeat", "include", "storage", "exception": return palette[5]
        case "string", "character", "attribute": return palette[2]
        case "function", "method", "title", "property": return palette[4]
        case "comment": return textColor.withAlphaComponent(0.58)
        case "type", "constructor", "tag", "namespace": return palette[6]
        case "constant", "number", "boolean", "float": return palette[1]
        default: return nil
        }
    }
}

@MainActor public final class CodeCommands {
    fileprivate weak var view: Runestone.TextView?
    public init() {}
    /// Capture just the editor viewport, including the gutter and current highlights.
    public func snapshot(in selection: CGRect?) -> UIImage? {
        guard let view else { return nil }
        let viewport = CGRect(origin: .zero, size: view.bounds.size)
        let rect = viewport.intersection(selection ?? viewport)
        guard !rect.isEmpty else { return nil }
        return UIGraphicsImageRenderer(size: rect.size).image { _ in
            view.drawHierarchy(in: viewport.offsetBy(dx: -rect.minX, dy: -rect.minY), afterScreenUpdates: true)
        }
    }

    public func find(replace: Bool) {
        view?.findInteraction?.presentFindNavigator(showingReplace: replace)
    }
    public func jump(_ position: SourcePosition) {
        guard let view, let target = position.goToLine(in: view.text) else { return }
        view.selectedRange = target.caret
        view.scrollRangeToVisible(target.caret)
        let id = UUID().uuidString
        let color = view.tintColor ?? UIColor.systemBlue
        view.highlightedRanges = [.init(id: id, range: target.highlight, color: color.withAlphaComponent(0.28))]
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--inspector-test"), let mark = view.highlightedRanges.first {
            view.isAccessibilityElement = !view.isEditable
            let line = (view.text as NSString).substring(with: mark.range).trimmingCharacters(in: .whitespacesAndNewlines)
            view.accessibilityValue = "\(line) at column \(view.selectedRange.location - mark.range.location + 1)"
        }
        #endif
        Task { [weak view] in
            try? await Task.sleep(for: .milliseconds(650))
            guard let view, view.highlightedRanges.first?.id == id else { return }
            view.highlightedRanges = [.init(range: target.highlight, color: color.withAlphaComponent(0.13))]
        }
    }
}

public struct CodeView: UIViewRepresentable {
    let editor: EditorModel
    let commands: CodeCommands
    let language: SourceLanguage?
    let position: SourcePosition?
    let editing: Bool
    let foreground: UIColor
    let background: UIColor
    let palette: [UIColor]

    public init(editor: EditorModel, commands: CodeCommands, language: SourceLanguage?, position: SourcePosition?,
                editing: Bool, foreground: UIColor, background: UIColor, palette: [UIColor]) {
        self.editor = editor
        self.commands = commands
        self.language = language
        self.position = position
        self.editing = editing
        self.foreground = foreground
        self.background = background
        self.palette = palette
    }

    @MainActor public final class Coordinator: @preconcurrency TextViewDelegate {
        let editor: EditorModel
        init(_ editor: EditorModel) { self.editor = editor }
        public func textViewDidChange(_ textView: Runestone.TextView) {
            textView.highlightedRanges = []
            editor.text = textView.text
        }
    }
    public func makeCoordinator() -> Coordinator { Coordinator(editor) }
    public func makeUIView(context: Context) -> Runestone.TextView {
        let view = Runestone.TextView(frame: .zero)
        let theme = CodeTheme(background: background, foreground: foreground, palette: palette)
        view.backgroundColor = background
        let state = language.map { TextViewState(text: editor.text, theme: theme, language: $0.grammar) }
            ?? TextViewState(text: editor.text, theme: theme)
        view.setState(state)
        view.showLineNumbers = true
        view.lineSelectionDisplayType = .line
        view.lineHeightMultiplier = 1.3
        view.textContainerInset = .init(top: 12, left: 8, bottom: 32, right: 8)
        view.autocorrectionType = .no
        view.autocapitalizationType = .none
        view.smartDashesType = .no
        view.smartQuotesType = .no
        view.isFindInteractionEnabled = true
        view.isEditable = false
        view.editorDelegate = context.coordinator
        view.accessibilityIdentifier = "inspector.code"
        commands.view = view
        if let position {
            DispatchQueue.main.async { [weak view] in
                guard view === commands.view else { return }
                commands.jump(position)
            }
        }
        return view
    }
    public func updateUIView(_ view: Runestone.TextView, context: Context) {
        if view.isEditable != editing {
            #if DEBUG
            // Expose Runestone's text input to UI automation while editing.
            if ProcessInfo.processInfo.arguments.contains("--inspector-test") {
                view.isAccessibilityElement = !editing
            }
            #endif
            view.isEditable = editing
            if editing { view.becomeFirstResponder() }
            else { view.resignFirstResponder() }
        }
    }
}
#endif
