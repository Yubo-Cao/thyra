import Foundation
import Testing
@testable import Thyra

@Test func markdownRecognizesAllHeadingLevelsAndKeepsPlainHashes() {
    for level in 1...6 {
        let marker = String(repeating: "#", count: level)
        #expect(MarkdownParser.parse("\(marker) Heading \(marker)") == [.heading(level: level, text: "Heading")])
    }
    #expect(MarkdownParser.parse("#tag\n####### seven\n#") == [.paragraph("#tag\n####### seven\n#")])
}

@Test func markdownFencesPreserveWhitespaceAndIgnoreBlockSyntax() {
    let source = "Before\r\n```swift\r\n  let answer = 42\r\n\r\n# not a heading\r\n```\r\nAfter"
    #expect(MarkdownParser.parse(source) == [
        .paragraph("Before"),
        .code(language: "swift", text: "  let answer = 42\n\n# not a heading"),
        .paragraph("After"),
    ])
    #expect(MarkdownParser.parse("````\n```\n````") == [.code(language: nil, text: "```")])
}

@Test func markdownQuotesListsBreaksAndParagraphs() {
    let source = """
        > quoted
        > **bold**
        ---
        - one
        * two
        • three
        1. first
        12. later
        ***
        next
        line

        last
        """
    #expect(MarkdownParser.parse(source) == [
        .blockquote("quoted\n**bold**"), .thematicBreak,
        .unorderedItem("one"), .unorderedItem("two"), .unorderedItem("three"),
        .orderedItem(number: "1", text: "first"), .orderedItem(number: "12", text: "later"),
        .thematicBreak, .paragraph("next\nline"), .paragraph("last"),
    ])
}

@Test func markdownPartialTurnsKeepUnfinishedContent() {
    #expect(MarkdownParser.parse("").isEmpty)
    #expect(MarkdownParser.parse("```swift") == [.paragraph("```swift")])
    #expect(MarkdownParser.parse("```swift\n  print(\"你好\")\n``") == [
        .code(language: "swift", text: "  print(\"你好\")\n``")
    ])
    for fragment in ["partial **bold", "partial [link](https://", "partial `code", "partial _🤖"] {
        #expect(MarkdownParser.parse(fragment) == [.paragraph(fragment)])
        #expect(String(MarkdownParser.inline(fragment).characters) == fragment)
    }
}

@Test func markdownInlineRetainsLinksAndCode() {
    let text = MarkdownParser.inline("See [docs](https://example.org) and `let x`.")
    #expect(String(text.characters) == "See docs and let x.")
    #expect(text.runs.contains { $0.link?.host == "example.org" })
    #expect(text.runs.contains { $0.inlinePresentationIntent?.contains(.code) == true })
}
