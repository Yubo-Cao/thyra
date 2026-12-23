import Foundation

public struct DraftContent: Codable, Sendable {
    public var text: String
    public var images: [ThyraRPC.DraftImage]

    public init(text: String = "", images: [ThyraRPC.DraftImage] = []) {
        self.text = text
        self.images = images
    }

    // Match the web editor's Claude and Codex placeholders. Unknown tokens and
    // literal paths are ordinary text. Never recursively expand a path.
    private static let token = try! NSRegularExpression(pattern: #"\[image #?(\d+)[^\]\n]*\]"#, options: .caseInsensitive)

    private var tokens: [(NSRange, Int)] {
        let source = text as NSString
        return Self.token.matches(in: text, range: NSRange(location: 0, length: source.length)).compactMap {
            guard let ref = Int(source.substring(with: $0.range(at: 1))) else { return nil }
            return ($0.range, ref)
        }
    }

    public func expanded(quote: (String) -> String) -> String {
        guard !images.isEmpty else { return text }
        let paths = Dictionary(images.map { ($0.ref, $0.path) }, uniquingKeysWith: { first, _ in first })
        let result = NSMutableString(string: text)
        for (range, ref) in tokens.reversed() {
            if let path = paths[ref] { result.replaceCharacters(in: range, with: quote(path)) }
        }
        return result as String
    }

    public mutating func attach(_ paths: [String]) -> String {
        var used = Set(images.map(\.ref)).union(tokens.map(\.1))
        var ref = used.max() ?? 0
        return paths.map { path in
            repeat { ref = ref >= 9_007_199_254_740_991 ? 1 : ref + 1 } while used.contains(ref)
            used.insert(ref)
            images.append(.init(ref: ref, path: path))
            return "[Image #\(ref)]"
        }.joined(separator: " ")
    }
}

/// Value-only merge policy. A local edit sequence is independent of the
/// server revision: a slow acknowledgement can advance one without the other.
struct DraftMerge {
    struct Pending: Codable {
        let content: DraftContent
        let updatedAt: Int
        let revision: Int
    }

    private(set) var content: DraftContent
    private(set) var revision: Int
    private(set) var editNumber = 0
    private var editedAt: Int?
    var pending: Pending? {
        editedAt.map { Pending(content: content, updatedAt: $0, revision: revision) }
    }
    var composing = false

    init(restoring saved: Pending? = nil) {
        content = saved?.content ?? DraftContent()
        revision = saved?.revision ?? 0
        editedAt = saved?.updatedAt
    }

    mutating func edit(_ value: DraftContent, now: Int) {
        content = value.text.isEmpty ? DraftContent() : value
        editNumber += 1
        editedAt = now
    }

    mutating func load(_ remote: ThyraRPC.PromptDraft) {
        guard remote.revision >= revision else { return }
        revision = remote.revision
        // Only recovery after process death uses wall time. In-session
        // typing (including offline edits) always wins a racing read.
        if composing { return }
        if let editedAt, editNumber > 0 || editedAt > remote.updated_at { return }
        editedAt = nil
        content = DraftContent(text: remote.text, images: remote.images)
    }

    mutating func receive(_ change: ThyraRPC.DraftChangedEvent, clientID: String, now: Int) {
        guard change.client_id != clientID, change.revision > revision else { return }
        revision = change.revision
        if composing || pending != nil {
            edit(content, now: now)
        } else {
            content = DraftContent(text: change.text, images: change.images)
        }
    }

    mutating func acknowledge(_ reply: ThyraRPC.PromptDraft, edit: Int) {
        guard reply.revision >= revision else { return }
        revision = reply.revision
        if edit == editNumber { editedAt = nil }
    }
}

extension DraftContent {
    public var visiblePaths: [String] {
        guard !images.isEmpty else { return [] }
        let refs = Set(tokens.map(\.1))
        return images.filter { refs.contains($0.ref) || text.contains($0.path) }.map(\.path)
    }

    /// UIKit uses UTF-16 offsets. Keep positions in the unchanged prefix
    /// and suffix, clamping inside a replaced span to a character boundary.
    public static func selection(_ range: NSRange, from old: String, to new: String) -> NSRange {
        let prefix = old.commonPrefix(with: new, options: .literal).utf16.count
        let before = old.utf16.count, after = new.utf16.count
        let shared = zip(old.utf16.reversed(), new.utf16.reversed()).prefix { $0 == $1 }.count
        let suffix = min(shared, min(before, after) - prefix)
        func move(_ offset: Int) -> Int {
            if offset == before { return after }
            if offset <= prefix { return offset }
            var result = offset >= before - suffix ? after - (before - offset) : min(offset, after - suffix)
            while result > 0 && Range(NSRange(location: result, length: 0), in: new) == nil { result -= 1 }
            return max(0, result)
        }
        let start = move(range.location)
        return NSRange(location: start, length: max(0, move(NSMaxRange(range)) - start))
    }
}
