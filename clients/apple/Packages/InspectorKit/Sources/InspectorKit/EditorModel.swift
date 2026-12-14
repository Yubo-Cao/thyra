import Foundation
import Observation

public enum SourceLanguage: String, Sendable, CaseIterable {
    case swift, typeScript, tsx, javaScript, python, rust, go, json, yaml, toml, markdown, bash, c, cpp, css, html

    public init?(path: String, size: Int) {
        guard size <= 2_000_000 else { return nil }
        switch (path as NSString).pathExtension.lowercased() {
        case "swift": self = .swift
        case "ts", "mts", "cts": self = .typeScript
        case "tsx": self = .tsx
        case "js", "jsx", "mjs", "cjs": self = .javaScript
        case "py", "pyi": self = .python
        case "rs": self = .rust
        case "go": self = .go
        case "json": self = .json
        case "yaml", "yml": self = .yaml
        case "toml": self = .toml
        case "md", "markdown", "mdown": self = .markdown
        case "sh", "bash", "zsh": self = .bash
        case "c", "h": self = .c
        case "cc", "cpp", "hpp", "cxx": self = .cpp
        case "css": self = .css
        case "html", "htm": self = .html
        default: return nil
        }
    }
}

/// One-based source positions. UIKit selections use UTF-16 offsets.
public struct SourcePosition: Hashable, Sendable {
    public let line: Int
    public let col: Int
    public let endLine: Int?
    public let endCol: Int?

    public init(_ line: Int, col: Int = 1, endLine: Int? = nil, endCol: Int? = nil) {
        self.line = line
        self.col = col
        self.endLine = endLine
        self.endCol = endCol
    }

    public func goToLine(in text: String) -> (caret: NSRange, highlight: NSRange)? {
        guard line > 0, col > 0 else { return nil }
        let value = text as NSString
        var start = 0
        var row = 1
        while row < line {
            guard start < value.length else { return nil }
            start = NSMaxRange(value.lineRange(for: NSRange(location: start, length: 0)))
            row += 1
        }
        guard start < value.length else { return nil }
        var end = 0, content = 0
        value.getLineStart(nil, end: &end, contentsEnd: &content, for: NSRange(location: start, length: 0))
        var offset = start + min(col - 1, content - start)
        if offset < content { offset = value.rangeOfComposedCharacterSequence(at: offset).location }
        if endLine == line, let endCol { end = start + min(max(0, endCol), content - start) }
        let caret = NSRange(location: offset, length: 0)
        while row < (endLine ?? line), end < value.length {
            let next = end
            value.getLineStart(nil, end: &end, contentsEnd: &content, for: NSRange(location: next, length: 0))
            row += 1
            if let endCol, row == endLine { end = next + min(max(0, endCol), content - next) }
        }
        return (caret, NSRange(location: start, length: end - start))
    }
}

public enum SaveOutcome: Sendable {
    case saved(String)
    case conflict(String?)
}

@Observable @MainActor public final class EditorModel {
    public var text: String
    public private(set) var etag: String
    public private(set) var saving = false
    public private(set) var changedOnDisk = false
    public private(set) var currentEtag: String?
    public var conflict = false
    private var original: String
    public var dirty: Bool { !text.utf8.elementsEqual(original.utf8) }

    public init(text: String, etag: String) {
        self.text = text
        original = text
        self.etag = etag
    }

    public func check(_ version: String) { changedOnDisk = version != etag }

    public func reload(text: String, etag: String) {
        self.text = text
        original = text
        self.etag = etag
        conflict = false
        changedOnDisk = false
        currentEtag = nil
    }

    public func save(overwrite: Bool = false,
                     using write: (String, String, Bool) async throws -> SaveOutcome) async rethrows {
        guard dirty, !saving else { return }
        saving = true
        defer { saving = false }
        let submitted = text
        switch try await write(submitted, etag, overwrite) {
        case .saved(let version):
            original = submitted
            etag = version
            conflict = false
            changedOnDisk = false
            currentEtag = nil
        case .conflict(let version):
            currentEtag = version
            changedOnDisk = true
            conflict = true
        }
    }
}

public final class TemporaryFile: Identifiable, Sendable {
    public let url: URL
    public init(name: String) throws {
        guard !["", ".", ".."].contains(name), !name.contains("/"), !name.utf8.contains(0) else { throw URLError(.badURL) }
        let folder = URL.temporaryDirectory.appending(component: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        url = folder.appending(component: name)
    }
    deinit { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
}
