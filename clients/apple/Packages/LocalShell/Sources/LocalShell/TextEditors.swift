import Foundation

extension NSRegularExpression {
  fileprivate func match(_ s: String) -> Bool {
    firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
  }
}

/// Read through a sed delimiter, retaining escapes meant for the regular expression or replacement.
private func delimited(_ source: inout Substring, by delimiter: Character) throws -> String {
  var result = ""
  while let c = source.popFirst() {
    if c == delimiter { return result }
    if c == "\\", let escaped = source.popFirst() {
      if escaped != delimiter { result += "\\" }
      result.append(escaped)
    } else {
      result.append(c)
    }
  }
  throw ShellFailure("unterminated delimiter")
}

struct SedProgram {
  enum Address {
    case any
    case number(Int)
    case last
    case regex(NSRegularExpression)
  }
  enum Action {
    case delete, print
    case substitute(NSRegularExpression, String, Bool, Bool)
  }
  let address: Address
  let action: Action
  init(_ script: String) throws {
    var s = script[...]
    if s.first == "/" {
      s = s.dropFirst()
      address = try .regex(NSRegularExpression(pattern: delimited(&s, by: "/")))
    } else if s.first == "$" {
      s = s.dropFirst()
      address = .last
    } else if s.first?.isNumber == true {
      let digits = s.prefix(while: \.isNumber)
      address = try .number(integer(String(digits)))
      s = s.dropFirst(digits.count)
    } else {
      address = .any
    }
    switch s.popFirst() {
    case "d" where s.isEmpty: action = .delete
    case "p" where s.isEmpty: action = .print
    case "s":
      guard let delimiter = s.popFirst(), delimiter != "\\" else {
        throw ShellFailure("expected substitution delimiter")
      }
      let re = try NSRegularExpression(
        pattern: delimited(&s, by: delimiter)
          .replacingOccurrences(of: "\\(", with: "(").replacingOccurrences(of: "\\)", with: ")"))
      var replacement = try delimited(&s, by: delimiter)[...]
      var template = ""
      while let c = replacement.popFirst() {
        if c == "&" {
          template += "$0"
        } else if c == "\\", let next = replacement.popFirst() {
          template +=
            next.isNumber ? "$\(next)" : NSRegularExpression.escapedTemplate(for: String(next))
        } else {
          template += NSRegularExpression.escapedTemplate(for: String(c))
        }
      }
      guard s.allSatisfy({ "gp".contains($0) }) else {
        throw ShellFailure("unsupported substitution flag")
      }
      action = .substitute(re, template, s.contains("g"), s.contains("p"))
    default: throw ShellFailure("expected sed s, d or p command")
    }
  }
  func apply(_ line: String, n: Int, last: Bool, quiet: Bool) -> [String] {
    let selected =
      switch address {
      case .any: true
      case .last: last
      case .number(let i): n == i
      case .regex(let re): re.match(line)
      }
    guard selected else { return quiet ? [] : [line] }
    switch action {
    case .delete: return []
    case .print: return quiet ? [line] : [line, line]
    case .substitute(let re, let template, let global, let printHit):
      let range = NSRange(line.startIndex..., in: line)
      guard let hit = re.firstMatch(in: line, range: range) else { return quiet ? [] : [line] }
      let result: String
      if global {
        result = re.stringByReplacingMatches(in: line, range: range, withTemplate: template)
      } else {
        let replacement = re.replacementString(for: hit, in: line, offset: 0, template: template)
        result = (line as NSString).replacingCharacters(in: hit.range, with: replacement)
      }
      return Array(repeating: result, count: (printHit ? 1 : 0) + (quiet ? 0 : 1))
    }
  }
}

private struct AWKRecord {
  let line: String, fields: [String], nr: Int
}
private enum AWKValue {
  case literal(String)
  case field(Int)
  case lastField, nr, nf, record
  init(_ expression: String) throws {
    let s = expression.trimmingCharacters(in: .whitespacesAndNewlines)
    switch s {
    case "NR": self = .nr
    case "NF": self = .nf
    case "$NF": self = .lastField
    case "$0", "": self = .record
    default:
      if s.hasPrefix("$") {
        self = try .field(integer(String(s.dropFirst()), range: 1...Int.max))
      } else if s.first == "\"",
        let value = try? JSONDecoder().decode(String.self, from: Data(s.utf8))
      {
        self = .literal(value)
      } else if Double(s) != nil {
        self = .literal(s)
      } else {
        throw ShellFailure("unsupported awk expression: \(s)")
      }
    }
  }
  func get(_ r: AWKRecord) -> String {
    switch self {
    case .literal(let s): s
    case .field(let i): r.fields.count >= i ? r.fields[i - 1] : ""
    case .lastField: r.fields.last ?? ""
    case .nr: "\(r.nr)"
    case .nf: "\(r.fields.count)"
    case .record: r.line
    }
  }
}
private enum AWKPattern {
  case begin, end, all
  case regex(NSRegularExpression)
  case comparison(AWKValue, String, AWKValue)
  init(_ text: String) throws {
    let s = text.trimmingCharacters(in: .whitespacesAndNewlines)
    switch s {
    case "BEGIN": self = .begin
    case "END": self = .end
    case "": self = .all
    default:
      if s.hasPrefix("/") && s.hasSuffix("/") && s.count > 1 {
        self = try .regex(NSRegularExpression(pattern: String(s.dropFirst().dropLast())))
        return
      }
      for op in ["==", "!=", ">=", "<=", ">", "<"] {
        if let range = s.range(of: op) {
          self = try .comparison(
            AWKValue(String(s[..<range.lowerBound])), op, AWKValue(String(s[range.upperBound...])))
          return
        }
      }
      throw ShellFailure("unsupported awk pattern: \(s)")
    }
  }
  func accepts(_ r: AWKRecord, phase: Int) -> Bool {
    switch self {
    case .begin: return phase == 0
    case .end: return phase == 2
    case .all: return phase == 1
    case .regex(let re): return phase == 1 && re.match(r.line)
    case .comparison(let lhs, let op, let rhs):
      guard phase == 1 else { return false }
      let a = lhs.get(r)
      let b = rhs.get(r)
      let cmp: Int
      if let x = Double(a), let y = Double(b) {
        cmp = x == y ? 0 : x < y ? -1 : 1
      } else {
        cmp = a == b ? 0 : a < b ? -1 : 1
      }
      switch op {
      case "==": return cmp == 0
      case "!=": return cmp != 0
      case ">=": return cmp >= 0
      case "<=": return cmp <= 0
      case ">": return cmp > 0
      default: return cmp < 0
      }
    }
  }
}

private func takeUntil(_ s: inout Substring, delimiter: Character, regex: Bool = false) throws
  -> String
{
  var text = ""
  var quote: Character?
  var escaped = false
  while let c = s.first {
    if !escaped && quote == nil && c == delimiter { break }
    s = s.dropFirst()
    text.append(c)
    if escaped {
      escaped = false
    } else if c == "\\" {
      escaped = true
    } else if quote == c {
      quote = nil
    } else if quote == nil && (c == "\"" || regex && c == "/") {
      quote = c
    }
  }
  if quote != nil { throw ShellFailure("unterminated awk string or pattern") }
  return text
}
struct AWKProgram {
  private var rules: [(AWKPattern, [[AWKValue]])] = []
  init(_ text: String) throws {
    var s = text[...]
    while !s.isEmpty {
      s = s.drop(while: { $0.isWhitespace || $0 == ";" })
      if s.isEmpty { break }
      let pattern = try AWKPattern(takeUntil(&s, delimiter: "{", regex: true))
      guard !s.isEmpty else {
        rules.append((pattern, [[.record]]))
        break
      }
      s = s.dropFirst()
      var body = try takeUntil(&s, delimiter: "}")[...]
      guard s.popFirst() != nil else { throw ShellFailure("expected }") }
      var prints: [[AWKValue]] = []
      while !body.isEmpty {
        var statement = try takeUntil(&body, delimiter: ";").trimmingCharacters(
          in: .whitespacesAndNewlines)[...]
        if !body.isEmpty { body = body.dropFirst() }
        guard !statement.isEmpty else { continue }
        guard statement.hasPrefix("print"),
          statement.count == 5 || statement.dropFirst(5).first?.isWhitespace == true
        else { throw ShellFailure("expected print") }
        statement = statement.dropFirst(5)
        var values: [AWKValue] = []
        repeat {
          values.append(try AWKValue(takeUntil(&statement, delimiter: ",")))
          if !statement.isEmpty { statement = statement.dropFirst() }
        } while !statement.isEmpty
        prints.append(values)
      }
      rules.append((pattern, prints))
    }
  }
  func lines(_ line: String, fields: [String], nr: Int, phase: Int) -> [String] {
    let r = AWKRecord(line: line, fields: fields, nr: nr)
    return rules.filter { $0.0.accepts(r, phase: phase) }.flatMap { rule in
      rule.1.map { $0.map { $0.get(r) }.joined(separator: " ") }
    }
  }
}

func registerEditors(_ registry: inout AppletRegistry) {
  registry.group([
    "sed [-ni] [-e script] [script] [file ...]",
    "awk [-F separator] 'pattern { print fields }' [file ...]",
  ]) { name, args, c in
    if name == "awk" {
      let o = try Options(args, values: "F")
      guard let script = o.args.first else { throw ShellFailure("missing awk program") }
      let program = try AWKProgram(script)
      let sep = o.values["F"] ?? " "
      let re = sep == " " ? nil : try NSRegularExpression(pattern: sep)
      var nr = 0
      var line = ""
      var fields: [String] = []
      func emit(_ phase: Int) async throws {
        for s in program.lines(line, fields: fields, nr: nr, phase: phase) {
          try await c.stdout.print(s + "\n")
        }
      }
      try await emit(0)
      for arg in o.args.count == 1 ? ["-"] : Array(o.args.dropFirst()) {
        var reader = try LineReader(c.input(arg))
        while let bytes = try await reader.next() {
          line = lineText(bytes)
          nr += 1
          if let re {
            let ns = line as NSString
            var start = 0
            fields = []
            for hit in re.matches(in: line, range: NSRange(location: 0, length: ns.length))
            where hit.range.length > 0 {
              fields.append(
                ns.substring(with: NSRange(location: start, length: hit.range.location - start)))
              start = NSMaxRange(hit.range)
            }
            if !line.isEmpty { fields.append(ns.substring(from: start)) }
          } else {
            fields = line.split(whereSeparator: \.isWhitespace).map(String.init)
          }
          try await emit(1)
        }
      }
      try await emit(2)
    } else {
      let o = try Options(args, flags: "ni", values: "e")
      var files = o.args[...]
      guard let script = o.values["e"] ?? files.popFirst() else {
        throw ShellFailure("missing sed program")
      }
      let program = try SedProgram(script)
      if o.flags.contains("i") && (files.isEmpty || files.contains("-")) {
        throw ShellFailure("-i needs regular files")
      }
      for arg in files.isEmpty ? ["-"] : Array(files) {
        var reader = try LineReader(c.input(arg))
        var n = 0
        func process(_ output: ShellOutput) async throws {
          var data = try await reader.next()
          while let current = data {
            n += 1
            if case .last = program.address { data = try await reader.next() }
            for line in program.apply(
              lineText(current), n: n, last: data == nil, quiet: o.flags.contains("n"))
            {
              try await output.print(line + (current.last == 10 ? "\n" : ""))
            }
            if case .last = program.address {} else { data = try await reader.next() }
          }
        }
        if o.flags.contains("i") {
          try await atomicWrite(c.path(arg), files: c.files, body: process)
        } else {
          try await process(c.stdout)
        }
      }
    }
    return 0
  }
}
