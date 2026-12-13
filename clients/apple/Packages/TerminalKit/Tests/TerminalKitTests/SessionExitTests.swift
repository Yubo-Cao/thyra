import Testing
@testable import TerminalKit

@Test func recognizesServerCloseReasonsWithoutLoggingFreeText() {
    for reason in ["stream_closed", "terminal_gone", "terminal_replaced", "terminal_configuration_changed"] {
        let exit = SessionExit(kind: .thyra, code: nil, reason: reason)
        #expect(exit.side == "server")
        #expect(exit.category == reason)
        #expect(!exit.message.contains("_"))
    }
    let takeover = SessionExit(kind: .thyra, code: nil, reason: "taken over by private-name")
    #expect(takeover.category == "taken_over")
    #expect(!takeover.message.contains("private-name"))
    let other = SessionExit(kind: .thyra, code: nil, reason: "private-name")
    #expect(other.side == "unknown")
    #expect(other.category == "other")
    #expect(other.message == "private-name")
}

@Test func unspecifiedExitsAndProcessCodesRemainDistinct() {
    let unknown = SessionExit(kind: .thyra, code: nil, reason: "  ")
    #expect(unknown.side == "unknown")
    #expect(unknown.category == "unspecified")
    #expect(!unknown.message.isEmpty)
    let local = SessionExit(kind: .local, code: 17, reason: nil)
    #expect(local.message == "Exit code 17")
    #expect(local.side == "local")
    #expect(local.category == "process_exit")
}
