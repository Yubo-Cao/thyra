import Foundation
import Testing

@testable import LocalShell

@Test func keyDecoderHandlesSplitSequencesPasteAndUnicode() {
  var decoder = KeyDecoder()
  let bytes = Data("\u{1b}[D\u{1b}f\u{1b}[3~é界\u{1b}[200~a\r\nb\u{1b}[201~\r\n".utf8)
  #expect(
    bytes.flatMap { decoder.feed($0) } == [
      .left, .wordRight, .delete, .insert("é"), .insert("界"), .paste(true), .insert("a"),
      .insert("\n"), .insert("b"), .paste(false), .enter,
    ])
  #expect(
    [1, 5, 11, 21, 23, 12, 3, 4].flatMap { decoder.feed(UInt8($0)) } == [
      .home, .end, .killEnd, .killStart, .killWord, .clear, .interrupt, .eof,
    ])
}
@Test func editorWordBoundariesHistoryAndPrompt() {
  var editor = LineEditor()
  for key: EditKey in [
    .insert("one two"), .wordLeft, .killStart, .wordRight, .insert("!"), .home, .right, .killEnd,
  ] {
    editor.edit(key, history: [])
  }
  #expect(editor.text == "t")
  editor.edit(.previous, history: ["alpha"])
  #expect(editor.text == "alpha")
  editor.edit(.next, history: ["alpha"])
  #expect(editor.text == "t")
  editor.edit(.end, history: [])
  editor.edit(.insert(" β"), history: [])
  editor.edit(.killWord, history: [])
  #expect(editor.text == "t ")
  var state = ShellState()
  state.cwd = "/code"
  #expect(prompt(for: state) == "user@thyra:~/code$ ")
  state.vars["PS1"] = #"\W\$ "#
  #expect(prompt(for: state) == "code$ ")
}

@Test func formattedNumbersStringsAndEscapes() throws {
  #expect(
    try shellPrintf(["%04d %.2f %.2s %X %o %b", "-7", "2.5", "abc", "31", "8", #"a\nb"#])
      == "-007 2.50 ab 1F 10 a\nb")
}
