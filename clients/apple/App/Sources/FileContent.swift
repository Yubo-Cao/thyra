import InspectorKit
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
        SourcePosition(line).goToLine(in: text)?.highlight
    }
}

struct HTMLDocument: UIViewRepresentable {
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

/// An HTML file as the browser would show it: scripts run and files beside it load. When the server
/// cannot serve the page, its text is drawn without them.
struct HTMLFile: View {
    let files: any InspectorSource
    let file: ThyraRPC.FilePreview
    let text: String
    @State private var url: URL?
    @State private var still = false

    var body: some View {
        Group {
            if let url { LivePage(source: .address(url)) }
            else if still { HTMLDocument(text: text) }
            else { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) }
        }
        .task {
            do { url = try await files.pageURL(file) } catch { still = true }
        }
    }
}

/// A page written by an agent. It has no cookies, no storage that lasts and no way into the app except
/// `thyra.reply(value)`, and only when `reply` is set.
struct LivePage: UIViewRepresentable {
    enum Source: Equatable {
        case address(URL)
        case text(String)
    }
    let source: Source
    var reply: ((String) -> Void)?

    static let bridge = """
    window.thyra = Object.freeze({ reply(value) {
      window.webkit.messageHandlers.thyra.postMessage(JSON.stringify(value === undefined ? null : value));
    } });
    """
    private static let handler = "thyra"

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        var page: LivePage
        init(_ page: LivePage) { self.page = page }

        func webView(_ web: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url else { return .cancel }
            // Frames inside the page follow the page's own rules.
            if let frame = action.targetFrame, !frame.isMainFrame { return .allow }
            if page.allows(url) { return .allow }
            if action.navigationType == .linkActivated, ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
                await UIApplication.shared.open(url)
            }
            return .cancel
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, let value = message.body as? String else { return }
            page.reply?(value)
        }
    }

    func allows(_ url: URL) -> Bool {
        switch source {
        case .text: return url.absoluteString == "about:blank" || url.absoluteString.hasPrefix("about:blank#")
        case .address(let home):
            let folder = home.deletingLastPathComponent().path
            return url.scheme == home.scheme && url.host == home.host && url.port == home.port
                && url.standardized.path.hasPrefix(folder.hasSuffix("/") ? folder : folder + "/")
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.allowsInlineMediaPlayback = true
        if reply != nil {
            config.userContentController.add(context.coordinator, name: Self.handler)
            config.userContentController.addUserScript(
                .init(source: Self.bridge, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = context.coordinator
        web.allowsLinkPreview = false
        web.accessibilityIdentifier = "page.live"
        switch source {
        case .address(let url): web.load(URLRequest(url: url))
        case .text(let html): web.loadHTMLString(Self.document(html), baseURL: nil)
        }
        return web
    }

    /// Phone defaults that the page's own tags and styles override.
    static func document(_ html: String) -> String {
        let defaults = """
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <style>:root{color-scheme:light dark}body{font:-apple-system-body;margin:1rem}img{max-width:100%}</style>
        """
        for tag in ["<head>", "<html>"] {
            if let range = html.range(of: tag, options: .caseInsensitive) {
                return html.replacingCharacters(in: range, with: tag + defaults)
            }
        }
        return defaults + html
    }

    func updateUIView(_ web: WKWebView, context: Context) { context.coordinator.page = self }

    static func dismantleUIView(_ web: WKWebView, coordinator: Coordinator) {
        web.configuration.userContentController.removeScriptMessageHandler(forName: handler)
    }
}
