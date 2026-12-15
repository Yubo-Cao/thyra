import Foundation
import Testing
import SwiftUI
import TerminalKit
import UIKit
import WebKit
import ThyraKit
@testable import Thyra

@MainActor @Test func inspectorFollowsTheOpeningTabWhenItsPaneMoves() throws {
    let model = layoutFixture()
    let server = try #require(model.settings.value.servers.first)
    let original = ThyraWorkspaceModel.Pane(id: "a", title: "Original")
    let other = ThyraWorkspaceModel.Pane(id: "b", title: "Other")
    model.workspace(server).restoreSnapshot([.init(id: "w", title: "Work", tabs: [
        .init(id: "t", title: "Shell", panes: [original, other])
    ])])
    model.showPane(other, on: server)
    let otherTab = try #require(model.current)
    model.showPane(original, on: server)
    let tab = try #require(model.current)
    model.inspect(.init(path: "/root/main.swift"))
    guard case .inspector(let route) = model.panel else {
        Issue.record("Expected the file inspector")
        return
    }
    #expect(try route.paneID(in: model) == original.paneID)
    model.select(otherTab.id)
    tab.paneID = "x" // The session can learn the move before the next workspace snapshot.
    #expect(try route.paneID(in: model) == "x")
    model.close(tab.id)
    #expect(throws: ThyraClient.Failure.self) { try route.paneID(in: model) }
}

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

@MainActor @Test func pasteFromFocusedTerminalCommand() async throws {
    let file = URL.temporaryDirectory.appending(path: UUID().uuidString + "/settings.json")
    defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    let settings = SettingsStore(file: file, seed: Data(#"{"servers":[{"name":"Studio","origin":"https://example.invalid"}]}"#.utf8))
    let server = try #require(settings.value.servers.first)
    let model = AppEnvironment(settings: settings, fake: true)
    let pane = ThyraWorkspaceModel.Pane(id: "p0", title: "Atlas", agent: "shell", state: "idle")
    model.workspace(server).restoreSnapshot([.init(id: "w1", title: "Atlas", tabs: [
        .init(id: "t0", title: "Review", panes: [pane])
    ])])
    model.showPane(pane, on: server)
    let tab = try #require(model.current)
    let fake = try #require(tab.session.backend as? FakeSession)
    fake.inspectorTest = true
    let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let previous = scene.keyWindow
    let window = UIWindow(windowScene: scene)
    window.rootViewController = UIHostingController(rootView: NavigationStack {
        TerminalDetail(model: model)
    })
    window.makeKeyAndVisible()
    defer {
        window.isHidden = true
        previous?.makeKey()
    }
    let ready = ContinuousClock.now + .seconds(10)
    while tab.controller?.viewIfLoaded?.window == nil && ContinuousClock.now < ready {
        try await Task.sleep(for: .milliseconds(20))
    }
    let screen = try #require(tab.controller as? TerminalViewController)
    screen.focusKeyboard()
    try #require(screen.hasKeyboardFocus)
    let board = UIPasteboard.general
    let image = UIGraphicsImageRenderer(size: CGSize(width: 20, height: 20)).image { context in
        UIColor.systemBlue.setFill()
        context.fill(CGRect(x: 0, y: 0, width: 20, height: 20))
    }
    // Exercise the actual command on the focused terminal through UIKit,
    // including routing and the normal pane paste for mixed clipboards.
    func commandV() async throws {
        let command = try #require(screen.keyCommands?.first { $0.input == "v" && $0.modifierFlags == .command })
        let action = try #require(command.action)
        try #require(UIApplication.shared.sendAction(action, to: nil, from: command, for: nil))
        let deadline = ContinuousClock.now + .seconds(5)
        while fake.input.isEmpty && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
    }
    board.image = image
    try #require(board.hasImages && !board.hasStrings)
    try await commandV()
    #expect(fake.history.last == "pane.attach_image p0")
    #expect(fake.input == "'/tmp/Atlas preview.png'")
    fake.input = ""
    board.items = [["public.png": try #require(image.pngData()), "public.utf8-plain-text": "clipboard text"]]
    try #require(board.hasStrings && board.hasImages)
    try await commandV()
    #expect(fake.input == "clipboard text")
    #expect(fake.history.filter { $0 == "pane.attach_image p0" }.count == 1)
}

#if DEBUG
@MainActor @Test func imageInsertionKeepsTheTargetChosenBeforeThePickerOpened() async throws {
    let file = URL.temporaryDirectory.appending(path: UUID().uuidString + "/settings.json")
    defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    let settings = SettingsStore(file: file, seed: Data(#"{"servers":[{"name":"Studio","origin":"https://example.invalid"}]}"#.utf8))
    let server = try #require(settings.value.servers.first)
    let model = AppEnvironment(settings: settings, fake: true)
    let pane = ThyraWorkspaceModel.Pane(id: "p0", title: "Atlas", agent: "shell", state: "idle")
    model.workspace(server).restoreSnapshot([.init(id: "w1", title: "Atlas", tabs: [
        .init(id: "t0", title: "Review", panes: [pane])
    ])])
    model.showPane(pane, on: server)
    let tab = try #require(model.current)
    let fake = try #require(tab.session.backend as? FakeSession)
    let image = UIGraphicsImageRenderer(size: CGSize(width: 160, height: 80)).image { context in
        context.fill(CGRect(x: 0, y: 0, width: 160, height: 80))
    }
    let bytes = try #require(image.pngData())
    let images = model.imageInsertion
    func upload() async throws {
        images.upload(model, count: 1) { _ in bytes }
        try #require(images.progress != nil)
        let deadline = ContinuousClock.now + .seconds(5)
        while images.progress != nil && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        try #require(images.progress == nil && images.issue == nil)
    }
    let path = "'/tmp/Atlas preview.png'"
    tab.compose()
    tab.composerDraft = "ab"
    tab.draftSelection = NSRange(location: 1, length: 0)
    images.start(model)
    tab.gridFocusChanged(true)
    try await upload()
    #expect(tab.composerDraft == "a " + path + " b")
    #expect(tab.thumbnails.map(\.path) == [path])
    #expect(fake.input.isEmpty)
    tab.composerDraft = "ab"
    #expect(tab.thumbnails.isEmpty)
    images.start(model)
    tab.gridFocusChanged(false)
    tab.compose()
    try await upload()
    #expect(tab.composerDraft == "ab" && tab.thumbnails.isEmpty)
    #expect(fake.input == path)
    #expect(fake.history.filter { $0 == "pane.attach_image p0" }.count == 2)
}
#endif
