import Foundation

/// Treat OSC 8 payloads as untrusted terminal output. Never launch arbitrary
/// custom schemes, accept credentials, or interpret a file URI as a network share.
public enum TerminalLink {
    public static func url(_ target: String) -> URL? {
        guard target.utf8.count <= 16_384, !target.isEmpty,
              target.rangeOfCharacter(from: .controlCharacters) == nil,
              target == target.trimmingCharacters(in: .whitespaces),
              !target.contains("\\") else { return nil }
        // SwiftTerm returns absolute paths as printed, including compiler
        // locations. A path belongs to the session, never the device's cwd.
        if target.hasPrefix("/") {
            guard !target.hasPrefix("//"), !target.utf8.contains(0) else { return nil }
            guard let parsed = TerminalPath(target) else { return nil }
            return parsed.url(resolved: parsed.path)
        }
        let address = target.lowercased().hasPrefix("www.") ? "https://" + target : target
        guard let parts = URLComponents(string: address), parts.user == nil, parts.password == nil,
              let url = parts.url else { return nil }
        switch parts.scheme?.lowercased() {
        case "https", "http":
            guard let host = parts.host, !host.isEmpty, (1...65535).contains(parts.port ?? 80) else { return nil }
        case "file", "vscode", "vscode-insiders", "cursor", "windsurf":
            let local = parts.scheme?.lowercased() == "file"
            guard address.contains("://"), parts.port == nil, parts.query == nil,
                  (local ? ["", "localhost"].contains(parts.host?.lowercased() ?? "") : parts.host?.lowercased() == "file"),
                  parts.fragment.map({ $0.range(of: #"^L[1-9]\d*(?:C[1-9]\d*)?(?:[-\x{2013}]L?[1-9]\d*(?:C[1-9]\d*)?)?$"#, options: .regularExpression) != nil }) ?? true,
                  let decoded = parts.percentEncodedPath.removingPercentEncoding,
                  decoded.hasPrefix("/"), !decoded.hasPrefix("//"),
                  let path = TerminalPath(decoded + (parts.fragment.map { "#" + $0 } ?? "")) else { return nil }
            return path.url(resolved: path.path)
        default: return nil
        }
        return url
    }

    public static func loopbackPort(_ url: URL) -> Int? {
        guard let host = url.host()?.lowercased(), ["localhost", "127.0.0.1", "[::1]", "::1"].contains(host),
              let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme) else { return nil }
        return url.port ?? (scheme == "https" ? 443 : 80)
    }

    public static func via(_ url: URL, host: String, port: Int? = nil) -> URL? {
        guard loopbackPort(url) != nil, !host.isEmpty, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else { return nil }
        parts.host = host
        if let port { parts.port = port }
        return parts.url
    }
}

#if canImport(UIKit)
import UIKit

extension TerminalViewController {
    func linkMenu(_ url: URL, at point: CGPoint, in source: UIView) {
        guard presentedViewController == nil else { return }
        let sheet = UIAlertController(title: url.absoluteString, message: nil, preferredStyle: .actionSheet)
        sheet.addAction(UIAlertAction(title: "Open", style: .default) { [weak self] _ in self?.onOpenURL(url) })
        if !url.isFileURL {
            sheet.addAction(UIAlertAction(title: "Open in Safari", style: .default) { _ in UIApplication.shared.open(url) })
        }
        if url.isFileURL {
            sheet.addAction(UIAlertAction(title: "Copy Path", style: .default) { _ in UIPasteboard.general.string = url.path })
        }
        sheet.addAction(UIAlertAction(title: "Copy Link", style: .default) { _ in UIPasteboard.general.string = url.absoluteString })
        sheet.addAction(UIAlertAction(title: "Share", style: .default) { [weak self, weak source] _ in
            guard let self, let source else { return }
            // A remote file path must never cause UIKit to read a device file.
            let item: Any = url.isFileURL ? url.absoluteString as Any : url
            let share = UIActivityViewController(activityItems: [item], applicationActivities: nil)
            share.popoverPresentationController?.sourceView = source
            share.popoverPresentationController?.sourceRect = CGRect(origin: point, size: CGSize(width: 1, height: 1))
            present(share, animated: true)
        })
        sheet.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        sheet.popoverPresentationController?.sourceView = source
        sheet.popoverPresentationController?.sourceRect = CGRect(origin: point, size: CGSize(width: 1, height: 1))
        present(sheet, animated: true)
    }
}
#endif
