import Foundation
import Testing
import UIKit
import WebKit
import ThyraKit
@testable import Thyra

@Test func inspectorHandlesLinksFoldersAndLineNumbers() {
    let link = ThyraRPC.FileExplorerEntry(name: "Source", path: "/tmp/Source", type: .symlink,
                                          symlink_target_type: .directory, size: 1, mtime_ms: 0, hidden: false)
    #expect(InspectorLocation(link).directory)
    #expect(InspectorLocation(link).name == "Source")
    #expect(InspectorLocation(path: "").name == "Workspace")
    #expect(PreviewKind.selection(in: "a\r\nb\nc", line: 2) == NSRange(location: 3, length: 2))
    #expect(PreviewKind.selection(in: "a", line: Int.max) == nil)
    #expect(PreviewKind.selection(in: "", line: 0) == nil)
}

@Test func inspectorChoosesRenderersByType() {
    func kind(_ path: String, text: String? = nil, mime: String? = nil) -> PreviewKind {
        PreviewKind(.init(workspace_id: "w", checkout_path: "/", root: "/", path: path, size: 3, mtime_ms: 0,
                          text: text, binary: text == nil, mime_type: mime, truncated: false))
    }
    #expect(kind("page.HTML", text: "hi") == .html)
    #expect(kind("README.md", text: "# Title") == .markdown)
    #expect(kind("doc", mime: "application/pdf") == .pdf)
    #expect(kind("main.swift", text: "let a = 1") == .text)
    #expect(kind("image.png") == .image)
    #expect(kind("blob") == .binary)
}

@MainActor @Test func cameraCompletesWithAnUploadableImageOrCancels() async throws {
    let photo = UIGraphicsImageRenderer(size: CGSize(width: 40, height: 30)).image { context in
        UIColor.systemBlue.setFill()
        context.fill(CGRect(x: 0, y: 0, width: 40, height: 30))
    }
    var results: [Data?] = []
    let delegate = ImageCamera.Delegate { results.append($0) }
    let picker = UIImagePickerController()
    delegate.imagePickerController(picker, didFinishPickingMediaWithInfo: [.originalImage: photo])
    let data = try #require(results[0])
    let upload = try await PaneImage.encoded(data)
    #expect(upload.starts(with: [0xff, 0xd8]))
    #expect(upload.count <= PaneImage.maxBytes)
    #expect(UIImage(data: upload)?.cgImage?.width == photo.cgImage?.width)
    delegate.imagePickerControllerDidCancel(picker)
    #expect(results.count == 2 && results[1] == nil)
}

@MainActor @Test func embeddedEditorUsesPrivateHostCookies() async throws {
    // A disposable HTTPS editor can additionally exercise the real workbench.
    let port = ProcessInfo.processInfo.environment["THYRAKIT_EDITOR_PORT"].flatMap(UInt16.init)
    let origin = port.map { "https://127.0.0.1:\($0)" } ?? "https://example.invalid"
    var request = URLRequest(url: URL(string: origin + "/vscode/")!)
    request.setValue("__Host-thyra_session=fixture", forHTTPHeaderField: "Cookie")
    let page = try #require(ForwardedPage.editor(request, folder: "/tmp", path: "/tmp/App.swift", position: nil))
    let store = page.web.configuration.websiteDataStore
    #expect(!store.isPersistent)
    let deadline = ContinuousClock.now + .seconds(10)
    while page.web.url == nil && page.error == nil && ContinuousClock.now < deadline {
        try await Task.sleep(for: .milliseconds(50))
    }
    let cookies = await store.httpCookieStore.allCookies()
    let cookie = try #require(cookies.first { $0.name == "__Host-thyra_session" })
    #expect(cookie.isSecure && cookie.path == "/" && cookie.domain == request.url?.host)
    guard port != nil else { return }
    let ready = ContinuousClock.now + .seconds(90)
    repeat {
        if let issue = page.error { Issue.record("Editor navigation failed: \(issue)"); return }
        if (try? await page.web.evaluateJavaScript("!!document.querySelector('.monaco-workbench')")) as? Bool == true { return }
        try await Task.sleep(for: .milliseconds(250))
    } while ContinuousClock.now < ready
    Issue.record("VS Code did not render its workbench")
}
