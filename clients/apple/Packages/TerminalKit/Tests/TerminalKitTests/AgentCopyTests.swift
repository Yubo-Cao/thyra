import Testing
@testable import TerminalKit

@Test func programCopyReplacesOnlyTheSamePassage() {
    let drawn = "See the docs.\n\n- bold item with code\n\u{2502} a \u{2502} b \u{2502}"
    #expect(AgentCopy.samePassage(drawn, "See the [docs](https://example.com/a).\n\n- **bold item** with `code`\n| a | b |"))
    #expect(AgentCopy.samePassage("\u{4fee}\u{6298}\u{884c}", "**\u{4fee}\u{6298}\u{884c}**"))
    #expect(AgentCopy.samePassage("ok", "ok."))
    #expect(!AgentCopy.samePassage("ok", "no"))
    #expect(!AgentCopy.samePassage(drawn, "Another part of the transcript entirely"))
    #expect(!AgentCopy.samePassage("\u{2502}", "\u{2502}"))
}
