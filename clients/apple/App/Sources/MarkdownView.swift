import Foundation
import SwiftUI

enum MarkdownBlock: Equatable, Sendable {
    case heading(level: Int, text: String)
    case code(language: String?, text: String)
    case blockquote(String)
    case unorderedItem(String)
    case orderedItem(number: String, text: String)
    case thematicBreak
    case paragraph(String)
}

/// Split blocks without interpreting inline syntax. In particular, never run the
/// inline parser over a code sample, even when its closing fence hasn't arrived.
enum MarkdownParser {
    static func parse(_ source: String) -> [MarkdownBlock] {
        let lines = source.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        var blocks: [MarkdownBlock] = []
        var paragraph: [Substring] = []
        var index = 0

        func flush() {
            guard !paragraph.isEmpty else { return }
            blocks.append(.paragraph(paragraph.joined(separator: "\n")))
            paragraph.removeAll(keepingCapacity: true)
        }

        while index < lines.count {
            let line = lines[index]
            index += 1
            let content = line.drop(while: \.isWhitespace)
            if content.isEmpty {
                flush()
            } else if let fence = openingFence(in: content) {
                flush()
                let start = index
                while index < lines.count {
                    let candidate = lines[index].drop(while: \.isWhitespace)
                    let size = candidate.prefix { $0 == fence.marker }.count
                    if size >= fence.size, candidate.dropFirst(size).allSatisfy(\.isWhitespace) { break }
                    index += 1
                }
                let info = content.dropFirst(fence.size).trimmingCharacters(in: .whitespaces)
                let code = lines[start..<index].joined(separator: "\n")
                if index == lines.count && code.isEmpty {
                    blocks.append(.paragraph(String(line)))
                } else {
                    blocks.append(.code(language: info.isEmpty ? nil : info, text: code))
                }
                if index < lines.count { index += 1 }
            } else if content.first == ">" {
                flush()
                var quote = [quoteBody(content)]
                while index < lines.count {
                    let next = lines[index].drop(while: \.isWhitespace)
                    guard next.first == ">" else { break }
                    quote.append(quoteBody(next))
                    index += 1
                }
                blocks.append(.blockquote(quote.joined(separator: "\n")))
            } else if let block = singleLine(content) {
                flush()
                blocks.append(block)
            } else {
                paragraph.append(line)
            }
        }
        flush()
        return blocks
    }

    private static func openingFence(in line: Substring) -> (marker: Character, size: Int)? {
        guard let first = line.first, first == "`" || first == "~" else { return nil }
        let size = line.prefix { $0 == first }.count
        guard size >= 3, first != "`" || !line.dropFirst(size).contains("`") else { return nil }
        return (first, size)
    }

    private static func quoteBody(_ line: Substring) -> Substring {
        let text = line.dropFirst()
        return text.first == " " ? text.dropFirst() : text
    }

    private static func singleLine(_ line: Substring) -> MarkdownBlock? {
        guard let first = line.first else { return nil }
        if first == "#" {
            let level = line.prefix { $0 == "#" }.count
            let rest = line.dropFirst(level)
            guard level <= 6, rest.first?.isWhitespace == true else { return nil }
            var title = rest.trimmingCharacters(in: .whitespaces)
            let suffix = title.reversed().prefix { $0 == "#" }.count
            if suffix > 0, title.dropLast(suffix).last?.isWhitespace == true {
                title = title.dropLast(suffix).trimmingCharacters(in: .whitespaces)
            }
            return title.isEmpty ? nil : .heading(level: level, text: title)
        }
        if first == "-" || first == "*" || first == "•" {
            if line.hasPrefix("---") || line.hasPrefix("***"),
               line.drop(while: { $0 == first }).allSatisfy(\.isWhitespace) {
                return .thematicBreak
            }
            let rest = line.dropFirst()
            guard rest.first?.isWhitespace == true else { return nil }
            let item = rest.drop(while: \.isWhitespace)
            return item.isEmpty ? nil : .unorderedItem(String(item))
        }
        if first.isNumber {
            let number = line.prefix(while: \.isNumber)
            let rest = line.dropFirst(number.count)
            guard rest.first == ".", rest.dropFirst().first?.isWhitespace == true else { return nil }
            let item = rest.dropFirst().drop(while: \.isWhitespace)
            return item.isEmpty ? nil : .orderedItem(number: String(number), text: String(item))
        }
        return nil
    }

    static func inline(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        guard var result = try? AttributedString(markdown: text, options: options),
              !result.characters.isEmpty else { return AttributedString(text) }
        for (intent, range) in result.runs[\.inlinePresentationIntent] where intent?.contains(.code) == true {
            result[range].font = Font.body.monospaced()
            result[range].backgroundColor = Color.primary.opacity(0.08)
        }
        return result
    }
}

struct MarkdownView: View, Equatable {
    private let text: String
    private let selectable: Bool

    init(_ text: String, selectable: Bool = true) {
        self.text = text
        self.selectable = selectable
    }

    var body: some View {
        let blocks = MarkdownParser.parse(text)
        VStack(alignment: .leading, spacing: 9) {
            ForEach(blocks.indices, id: \.self) { index in
                // Streaming turns typically change only the final block.
                MarkdownRow(block: blocks[index]).equatable()
            }
        }
        .environment(\.openURL, OpenURLAction { url in
            switch url.scheme?.lowercased() {
            case "http", "https", "mailto": .systemAction
            default: .discarded
            }
        })
        .transformSelection(enabled: selectable)
    }
}

private extension View {
    @ViewBuilder func transformSelection(enabled: Bool) -> some View {
        if enabled { textSelection(.enabled) }
        else { textSelection(.disabled) }
    }
}

private struct MarkdownRow: View, Equatable {
    let block: MarkdownBlock

    var body: some View {
        switch block {
        case .heading(let level, let text):
            Text(MarkdownParser.inline(text))
                .font(headingFont(level)).accessibilityAddTraits(.isHeader)
        case .code(let language, let text):
            VStack(spacing: 0) {
                HStack {
                    Text(language ?? "Code").font(.caption.monospaced().weight(.medium)).lineLimit(1)
                        .padding(.horizontal, 8).padding(.vertical, 4)
                        .background(.quaternary, in: Capsule())
                    Spacer()
                    MarkdownCopyButton(text: text).font(.subheadline)
                }.padding(.horizontal, 12).frame(minHeight: 40)
                Divider()
                ScrollView(.horizontal) {
                    Text(verbatim: text).font(.callout.monospaced())
                        .fixedSize(horizontal: true, vertical: true).padding(12)
                }
            }
            .background(Color.primary.opacity(0.055), in: .rect(cornerRadius: 12))
        case .blockquote(let text):
            Text(MarkdownParser.inline(text)).foregroundStyle(.secondary)
                .padding(.leading, 12).padding(.vertical, 3)
                .overlay(alignment: .leading) {
                    Capsule().fill(Color.terminalAccent.opacity(0.65)).frame(width: 3)
                }
        case .unorderedItem(let text):
            item("•", text)
        case .orderedItem(let number, let text):
            item(number + ".", text)
        case .thematicBreak:
            Divider().padding(.vertical, 4)
        case .paragraph(let text):
            Text(MarkdownParser.inline(text))
        }
    }

    private func item(_ marker: String, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(marker).foregroundStyle(.secondary).monospacedDigit().fixedSize()
                .frame(minWidth: 18, alignment: .trailing)
            Text(MarkdownParser.inline(text))
        }
    }

    private func headingFont(_ level: Int) -> Font {
        switch level {
        case 1: .title.bold()
        case 2: .title2.bold()
        case 3: .title3.weight(.semibold)
        case 4: .headline
        case 5: .subheadline.weight(.semibold)
        default: .footnote.weight(.semibold)
        }
    }
}

struct MarkdownCopyButton: View {
    let text: String
    var title = "Copy"
    @State private var copied = false

    var body: some View {
        Button {
            UIPasteboard.general.string = text
            copied = true
        } label: {
            Label(copied ? "Copied" : title, systemImage: copied ? "checkmark" : "doc.on.doc")
                .contentTransition(.symbolEffect(.replace))
        }
        .disabled(text.isEmpty)
        .onChange(of: text) { copied = false }
        .task(id: copied) {
            guard copied else { return }
            do { try await Task.sleep(for: .seconds(1.5)) } catch { return }
            copied = false
        }
    }
}
