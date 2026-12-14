import Foundation
import Testing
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
