import Foundation

/// Locate the incomplete word without asking the command parser to accept an unfinished quote.
struct CompletionWord {
  let start: String.Index
  let text: String
  let command: Bool

  init(_ line: String) {
    var start = line.startIndex
    var quote: Character?
    var escaped = false
    var word = ""
    var active = false
    var command = true
    for i in line.indices {
      let c = line[i]
      if escaped {
        word.append(c)
        escaped = false
        continue
      }
      if c == "\\" && quote != "'" {
        escaped = true
        active = true
        continue
      }
      if let q = quote {
        if c == q { quote = nil } else { word.append(c) }
        continue
      }
      if c == "\"" || c == "'" {
        quote = c
        active = true
        continue
      }
      if c.isWhitespace || ";|&<>".contains(c) {
        if active && assignment(word) == nil { command = false }
        if ";|&\n".contains(c) { command = true }
        if "<>".contains(c) { command = false }
        word = ""
        active = false
        start = line.index(after: i)
      } else {
        word.append(c)
        active = true
      }
    }
    self.start = start
    self.text = word
    self.command = command
  }

  func encoded(_ path: String) -> String {
    var escaped = ""
    for c in path {
      if c.isWhitespace || "\\\"'$*?[];|&<>()#".contains(c) { escaped += "\\" }
      escaped.append(c)
    }
    return escaped
  }
}
