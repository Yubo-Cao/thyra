import PDFKit
import SwiftUI
import ThyraKit
import UniformTypeIdentifiers
import WebKit

enum PreviewKind {
    case text, markdown, image, pdf, html, binary

    init(_ file: ThyraRPC.FilePreview) {
        let ext = (file.path as NSString).pathExtension.lowercased()
        let type = file.mime_type.flatMap { UTType(mimeType: $0) }
        if ext == "pdf" || type == .pdf { self = .pdf }
        else if file.image_data_url != nil || type?.conforms(to: .image) == true ||
            UTType(filenameExtension: ext)?.conforms(to: .image) == true { self = .image }
        else if file.text == nil { self = .binary }
        else if ["markdown", "md", "mdown"].contains(ext) { self = .markdown }
        else if ["html", "htm"].contains(ext) || type == .html { self = .html }
        else { self = .text }
    }

    static func selection(in text: String, line: Int) -> NSRange? {
        guard line > 0 else { return nil }
        let value = text as NSString
        var offset = 0
        for _ in 1..<line {
            guard offset < value.length else { return nil }
            offset = NSMaxRange(value.lineRange(for: NSRange(location: offset, length: 0)))
        }
        return offset < value.length ? value.lineRange(for: NSRange(location: offset, length: 0)) : nil
    }
}

struct FileContent: View {
    let file: ThyraRPC.FilePreview
    let data: Data?
    let line: Int?
    let source: Bool

    var body: some View {
        switch source ? .text : PreviewKind(file) {
        case .text: HighlightedSource(text: file.text ?? "", line: line)
        case .markdown: MarkdownDocument(text: file.text ?? "")
        case .html: HTMLDocument(text: file.text ?? "")
        case .pdf:
            if let data { PDFDocumentView(data: data) }
        case .image:
            if let data, let image = UIImage(data: data) { ImageDocument(image: image) }
            else { unavailable }
        case .binary: unavailable
        }
    }

    private var unavailable: some View {
        ContentUnavailableView("No Preview", systemImage: "doc",
                               description: Text("Use Share to open this file in another app."))
    }
}

private struct HighlightedSource: UIViewRepresentable {
    let text: String
    let line: Int?

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.isFindInteractionEnabled = true
        view.adjustsFontForContentSizeCategory = true
        view.textContainerInset = UIEdgeInsets(top: 18, left: 12, bottom: 32, right: 12)
        let value = NSMutableAttributedString(string: text, attributes: [
            .foregroundColor: UIColor.label,
            .font: UIFontMetrics(forTextStyle: .body).scaledFont(for: UIFont.monospacedSystemFont(ofSize: 14, weight: .regular))
        ])
        let pattern = #"(//[^\n]*|#[^\n]*)|("(?:[^"\\\n]|\\.)*"|'[^'\n]*')|\b(func|struct|class|enum|import|let|var|if|else|guard|switch|return|case|for|while|in|def|from|async|await|const|function|export|public|private|try|throw|true|false|null|nil|some|interface|type|fn|use)\b|\b(\d+(?:\.\d+)?)\b"#
        let colors: [UIColor] = [.systemGreen, .systemRed, .systemPurple, .systemBlue]
        value.beginEditing()
        if let regex = try? NSRegularExpression(pattern: pattern) {
            regex.enumerateMatches(in: text, range: NSRange(location: 0, length: min(value.length, 250_000))) { match, _, _ in
                guard let match else { return }
                for i in colors.indices where match.range(at: i + 1).location != NSNotFound {
                    value.addAttribute(.foregroundColor, value: colors[i], range: match.range)
                }
            }
        }
        let focus = line.flatMap { PreviewKind.selection(in: text, line: $0) }
        if let focus { value.addAttribute(.backgroundColor, value: UIColor.systemYellow.withAlphaComponent(0.32), range: focus) }
        value.endEditing()
        view.attributedText = value
        if let focus { DispatchQueue.main.async { view.scrollRangeToVisible(focus) } }
        return view
    }

    func updateUIView(_ uiView: UITextView, context: Context) {}
}

private struct MarkdownDocument: View {
    let text: String
    @State private var blocks: [AttributedString] = []
    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                ForEach(blocks.indices, id: \.self) { i in
                    Text(blocks[i]).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                }
            }.padding(20)
        }
        .environment(\.openURL, OpenURLAction { url in
            ["http", "https"].contains(url.scheme) ? .systemAction : .discarded
        })
        .task { blocks = await Self.render(text) }
    }

    @concurrent static func render(_ text: String) async -> [AttributedString] {
        guard let parsed = try? AttributedString(markdown: text) else { return [AttributedString(text)] }
        return parsed.runs[\.presentationIntent].compactMap { intent, range in
            var block = AttributedString(parsed[range])
            for component in intent?.components ?? [] {
                switch component.kind {
                case .header(let level):
                    block.font = level == 1 ? Font.largeTitle.bold() : level == 2 ? Font.title2.bold() : Font.headline
                case .codeBlock: block.font = Font.body.monospaced()
                case .listItem: block = AttributedString("\u{2022} ") + block
                case .blockQuote: block.foregroundColor = Color.secondary
                default: break
                }
            }
            return block
        }
    }
}

private struct PDFDocumentView: UIViewRepresentable {
    let data: Data
    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.document = PDFDocument(data: data)
        view.autoScales = true
        return view
    }
    func updateUIView(_ view: PDFView, context: Context) {}
}

private struct ImageDocument: View {
    let image: UIImage
    @State private var zoom = 1.0
    @GestureState private var factor = 1.0
    var body: some View {
        GeometryReader { area in
            let scale = min(6, max(1, zoom * factor))
            ScrollView([.horizontal, .vertical]) {
                Image(uiImage: image).resizable().scaledToFit()
                    .frame(width: area.size.width * scale, height: area.size.height * scale)
            }
            .simultaneousGesture(MagnifyGesture().updating($factor) { value, state, _ in
                state = value.magnification
            }.onEnded { zoom = min(6, max(1, zoom * $0.magnification)) })
            .onTapGesture(count: 2) { zoom = zoom == 1 ? 2 : 1 }
        }
    }
}

private struct HTMLDocument: UIViewRepresentable {
    let text: String
    final class Policy: NSObject, WKNavigationDelegate {
        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
            navigationAction.request.url?.absoluteString == "about:blank" && navigationAction.targetFrame?.isMainFrame == true
                ? .allow : .cancel
        }
    }
    func makeCoordinator() -> Policy { Policy() }
    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = context.coordinator
        web.allowsLinkPreview = false
        let header = """
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <style>:root{color-scheme:light dark}body{font: -apple-system-body;margin:1rem}img{max-width:100%}</style>
        """
        web.loadHTMLString(header + text, baseURL: nil)
        return web
    }
    func updateUIView(_ view: WKWebView, context: Context) {}
}
