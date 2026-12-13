import Foundation

enum SyntaxIssue: Error, CustomStringConvertible, Equatable {
  case incomplete(String)
  case invalid(String)
  var description: String {
    switch self {
    case .incomplete(let text), .invalid(let text): return text
    }
  }
}

enum Fragment: Sendable, Equatable {
  case text(String, quoted: Bool)
  case variable(String, quoted: Bool)
  case substitution([Token], quoted: Bool)
}
struct Word: Sendable, Equatable {
  var fragments: [Fragment] = []
  var literal: String? {
    var value = ""
    for case let fragment in fragments {
      guard case .text(let text, false) = fragment else { return nil }
      value += text
    }
    return value
  }
}
indirect enum Token: Equatable, Sendable {
  case word(Word)
  case symbol(String)
}

struct Lexer {
  private let chars: [Character]
  private var i = 0
  init(_ source: String) { chars = Array(source.replacingOccurrences(of: "\r\n", with: "\n")) }
  private var current: Character? { i < chars.count ? chars[i] : nil }
  private func starts(_ s: String) -> Bool { chars[i...].starts(with: s) }

  mutating func tokens(depth: Int = 0) throws -> [Token] {
    guard depth < 64 else { throw SyntaxIssue.invalid("substitutions nested too deeply") }
    var result: [Token] = []
    var word = Word()
    var literal = ""
    var quote: Character?
    func flushText() {
      if !literal.isEmpty {
        word.fragments.append(.text(literal, quoted: quote != nil))
        literal = ""
      }
    }
    func flushWord() {
      flushText()
      if !word.fragments.isEmpty {
        result.append(.word(word))
        word = Word()
      }
    }
    while let c = current {
      if let delimiter = quote, c == delimiter {
        flushText()
        quote = nil
        i += 1
        continue
      }
      if quote != "'" {
        if c == "\\" {
          i += 1
          guard let escaped = current else { throw SyntaxIssue.incomplete("trailing backslash") }
          if escaped == "\n" {
            i += 1
            continue
          }
          if quote == nil || "\"\\$".contains(escaped) {
            flushText()
            word.fragments.append(.text(String(escaped), quoted: true))
            i += 1
            continue
          }
          literal.append("\\")
          continue
        }
        if c == "$" {
          flushText()
          i += 1
          if current == "(" {
            i += 1
            word.fragments.append(.substitution(try tokens(depth: depth + 1), quoted: quote != nil))
          } else if current == "{" {
            i += 1
            let start = i
            while let c = current, c != "}" { i += 1 }
            guard current != nil else { throw SyntaxIssue.incomplete("missing }") }
            let name = String(chars[start..<i])
            i += 1
            guard validName(name) || name == "?" || name.allSatisfy(\.isNumber) && !name.isEmpty
            else { throw SyntaxIssue.invalid("invalid variable name") }
            word.fragments.append(.variable(name, quoted: quote != nil))
          } else if current == "?" || current?.isNumber == true {
            word.fragments.append(.variable(String(chars[i]), quoted: quote != nil))
            i += 1
          } else {
            let start = i
            while let c = current, c.isLetter || c.isNumber || c == "_" { i += 1 }
            if i == start {
              literal = "$"
            } else {
              word.fragments.append(.variable(String(chars[start..<i]), quoted: quote != nil))
            }
          }
          continue
        }
      }
      if quote == nil {
        if c == "\"" || c == "'" {
          flushText()
          quote = c
          word.fragments.append(.text("", quoted: true))
          i += 1
          continue
        }
        if c == ")" {
          guard depth > 0 else { throw SyntaxIssue.invalid("unexpected )") }
          flushWord()
          i += 1
          return result
        }
        if c == "#" && literal.isEmpty && word.fragments.isEmpty {
          while let c = current, c != "\n" { i += 1 }
          continue
        }
        if c.isWhitespace {
          flushWord()
          i += 1
          if c == "\n" { result.append(.symbol("\n")) }
          continue
        }
        let atStart = literal.isEmpty && word.fragments.isEmpty
        let operators =
          atStart && c == "2"
          ? ["2>&1", "2>>", "2>"] : ["&&", "||", ">>", ";;", ";", "|", "<", ">", "&"]
        if let op = operators.first(where: { starts($0) }) {
          flushWord()
          result.append(.symbol(op))
          i += op.count
          continue
        }
      }
      literal.append(c)
      i += 1
    }
    if let quote { throw SyntaxIssue.incomplete("unclosed \(quote)") }
    if depth > 0 { throw SyntaxIssue.incomplete("missing )") }
    flushWord()
    return result
  }
}

func validName(_ s: String) -> Bool {
  guard let first = s.first, first.isLetter || first == "_" else { return false }
  return s.allSatisfy { $0.isLetter || $0.isNumber || $0 == "_" }
}

enum Redirect: String, Sendable {
  case input = "<"
  case output = ">"
  case append = ">>"
  case error = "2>"
  case appendError = "2>>"
  case merge = "2>&1"
}
indirect enum Node: Sendable {
  case simple([Word])
  case redirected(Node, [(Redirect, Word?)])
  case pipeline([Node])
  case list([Node])
  case and(Node, Node)
  case or(Node, Node)
  case conditional(Node, Node, Node?)
  case each(String, [Word], Node)
  case loop(Node, Node)
}

struct Parser {
  let tokens: [Token]
  private var i = 0
  private var depth = 0
  init(_ tokens: [Token]) { self.tokens = tokens }
  static func parse(_ source: String) throws -> Node {
    var lex = Lexer(source)
    var parser = try Parser(lex.tokens())
    return try parser.parse()
  }
  private var current: Token? { i < tokens.count ? tokens[i] : nil }
  private var keyword: String? { if case .word(let w) = current { w.literal } else { nil } }
  private mutating func accept(_ op: String) -> Bool {
    guard current == .symbol(op) else { return false }
    i += 1
    return true
  }
  private func expected(_ text: String) -> SyntaxIssue {
    if case .symbol(let op) = current { return .invalid("unexpected \(op)") }
    return current == nil ? .incomplete("expected \(text)") : .invalid("expected \(text)")
  }
  private mutating func require(_ word: String) throws {
    guard keyword == word else { throw expected(word) }
    i += 1
  }
  private mutating func newlines() { while accept("\n") {} }
  private mutating func separator() -> Bool { accept(";") || accept("\n") }

  mutating func parse() throws -> Node {
    let program = try list(until: [])
    if case .symbol(let op) = current { throw SyntaxIssue.invalid("unexpected \(op)") }
    guard current == nil else { throw SyntaxIssue.invalid("unexpected token") }
    return program
  }
  private mutating func list(until stop: Set<String>) throws -> Node {
    depth += 1
    defer { depth -= 1 }
    guard depth < 64 else { throw SyntaxIssue.invalid("commands nested too deeply") }
    var nodes: [Node] = []
    newlines()
    while current != nil, !stop.contains(keyword ?? "") {
      var node = try pipeline()
      var count = 0
      while current == .symbol("&&") || current == .symbol("||") {
        count += 1
        guard count < 256 else { throw SyntaxIssue.invalid("conditional chain too long") }
        let and = accept("&&")
        if !and { i += 1 }
        newlines()
        let right = try pipeline()
        node = and ? .and(node, right) : .or(node, right)
      }
      nodes.append(node)
      if !separator() { break }
      newlines()
    }
    if !stop.isEmpty && nodes.isEmpty { throw expected("command") }
    return .list(nodes)
  }
  private mutating func pipeline() throws -> Node {
    var commands = [try command()]
    while accept("|") {
      newlines()
      guard commands.count < 128 else { throw SyntaxIssue.invalid("pipeline too long") }
      commands.append(try command())
    }
    return commands.count == 1 ? commands[0] : .pipeline(commands)
  }
  private mutating func command() throws -> Node {
    switch keyword {
    case "if":
      i += 1
      let test = try list(until: ["then"])
      try require("then")
      let yes = try list(until: ["else", "fi"])
      var no: Node?
      if keyword == "else" {
        i += 1
        no = try list(until: ["fi"])
      }
      try require("fi")
      return try redirectCompound(.conditional(test, yes, no))
    case "for":
      i += 1
      guard let name = keyword, validName(name) else { throw expected("loop variable") }
      i += 1
      try require("in")
      var values: [Word] = []
      while case .word(let w) = current {
        values.append(w)
        i += 1
      }
      guard separator() else { throw expected("; or newline") }
      newlines()
      try require("do")
      let body = try list(until: ["done"])
      try require("done")
      return try redirectCompound(.each(name, values, body))
    case "while":
      i += 1
      let test = try list(until: ["do"])
      try require("do")
      let body = try list(until: ["done"])
      try require("done")
      return try redirectCompound(.loop(test, body))
    case "then", "else", "fi", "do", "done":
      throw SyntaxIssue.invalid("unexpected \(keyword ?? "")")
    default: break
    }
    var words: [Word] = []
    var redirects: [(Redirect, Word?)] = []
    while let token = current {
      if case .word(let word) = token {
        words.append(word)
        i += 1
      } else if let redirect = try redirect() {
        redirects.append(redirect)
      } else {
        break
      }
    }
    guard !words.isEmpty || !redirects.isEmpty else { throw expected("command") }
    return redirects.isEmpty ? .simple(words) : .redirected(.simple(words), redirects)
  }

  private mutating func redirect() throws -> (Redirect, Word?)? {
    guard case .symbol(let op) = current, let redirect = Redirect(rawValue: op) else { return nil }
    i += 1
    if redirect == .merge { return (.merge, nil) }
    guard case .word(let path) = current else { throw expected("redirection path") }
    i += 1
    return (redirect, path)
  }

  private mutating func redirectCompound(_ node: Node) throws -> Node {
    var redirects: [(Redirect, Word?)] = []
    while let item = try redirect() { redirects.append(item) }
    return redirects.isEmpty ? node : .redirected(node, redirects)
  }
}
