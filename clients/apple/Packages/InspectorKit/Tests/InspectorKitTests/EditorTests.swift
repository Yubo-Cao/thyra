import Foundation
import Testing
@testable import InspectorKit

@Test func languagesAndFallback() {
    let extensions = "swift ts tsx js py rs go json yml toml md bash c hpp css htm".split(separator: " ")
    #expect(extensions.compactMap { SourceLanguage(path: "test." + $0.uppercased(), size: 10) } == SourceLanguage.allCases)
    #expect(SourceLanguage(path: "untitled", size: 1) == nil)
    #expect(SourceLanguage(path: "a.swift", size: 2_000_001) == nil)
}

@Test func goToLine() throws {
    let text = "a\r\nbcd\nef"
    let range = try #require(SourcePosition(2, col: 3, endLine: 3, endCol: 1).goToLine(in: text))
    #expect(range.caret.location == 5)
    #expect(range.highlight == NSRange(location: 3, length: 5))
    #expect(SourcePosition(1, col: Int.max).goToLine(in: text)?.caret.location == 1)
    #expect(SourcePosition(Int.max).goToLine(in: text) == nil)
    #expect(SourcePosition(0).goToLine(in: text) == nil)
    #expect(SourcePosition(1, col: 2).goToLine(in: "\u{1F680} test")?.caret.location == 0)
    #expect(SourcePosition(2, endLine: 2, endCol: 2).goToLine(in: text)?.highlight.length == 2)
}

@Test @MainActor func saveConflictAndReload() async {
    let model = EditorModel(text: "one", etag: "1")
    model.text = "two"
    await model.save { text, tag, force in
        #expect(text == "two" && tag == "1" && !force)
        return .conflict("3")
    }
    #expect(model.dirty && model.conflict && model.changedOnDisk && model.currentEtag == "3")
    model.conflict = false
    #expect(model.text == "two" && model.etag == "1")
    await model.save(overwrite: true) { _, _, force in
        #expect(force)
        model.text = "still editing"
        return .saved("4")
    }
    #expect(model.dirty && !model.changedOnDisk && model.etag == "4")
    await model.save { _, _, _ in .saved("5") }
    #expect(!model.dirty)
    model.check("6")
    #expect(model.changedOnDisk)
    model.reload(text: "six", etag: "6")
    #expect(!model.dirty && !model.changedOnDisk && model.text == "six")
}

@Test func temporaryLifetime() throws {
    var file: TemporaryFile? = try .init(name: "report.pdf")
    let url = try #require(file?.url)
    try Data([1, 2]).write(to: url)
    file = nil
    #expect(!FileManager.default.fileExists(atPath: url.path))
}
