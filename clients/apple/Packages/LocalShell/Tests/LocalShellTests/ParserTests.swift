import Testing

@testable import LocalShell

@Test func syntaxDistinguishesContinuationFromInvalidInput() {
  for text in [
    "echo '", "echo \"", "echo \\", "echo $(echo", "echo ${X", "echo |", "if true; then",
    "for x in y; do",
  ] {
    do {
      _ = try Parser.parse(text)
      Issue.record("accepted \(text)")
    } catch SyntaxIssue.incomplete {} catch { Issue.record("expected continuation: \(error)") }
  }
  for text in [
    "|| echo", "echo & bad", "echo )", "for 1 in a; do true; done", "echo ${A-B}", "echo > ;",
  ] {
    #expect(throws: SyntaxIssue.self) { try Parser.parse(text) }
  }
}
