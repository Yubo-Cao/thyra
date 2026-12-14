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
