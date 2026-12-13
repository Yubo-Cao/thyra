import Foundation
import SessionKit

struct ShellState: Sendable {
  var cwd = "/"
  var vars = [
    "HOME": "/", "PWD": "/", "USER": "user", "TERM": "xterm-256color", "PS1": #"\u@\h:\w$ "#,
  ]
  var exported: Set<String> = ["HOME", "PWD", "USER", "TERM"]
  var aliases: [String: String] = [:]
  var status = 0
  var exit = false
  var history: [String] = []
}

struct ShellRuntime: Sendable {
  let files: ShellFiles
  let registry: AppletRegistry
  let host: (any LocalShellHost)?
  let openSession: @Sendable (SessionDescriptor) async -> Void
  let keyboard: ShellInput
  let raw: @Sendable (Bool) async -> Void
  let size: @Sendable () async -> TerminalSize
}
struct Streams: Sendable {
  var input: ShellInput
  var out: ShellOutput
  var err: ShellOutput
}

private actor Capture {
  var data = Data()
  func append(_ bytes: Data) throws {
    guard bytes.count <= (4 << 20) - data.count else {
      throw ShellFailure("command substitution exceeds 4 MiB")
    }
    data.append(bytes)
  }
}

let builtinUsages = [
  "cd [directory]", "export NAME[=value] ...", "unset NAME ...", "alias [name[=command] ...]",
  "sh file [arguments ...]", "exit [status]",
]
let builtinNames = builtinUsages.map { String($0.prefix(while: { !$0.isWhitespace })) }

struct Interpreter: Sendable {
  var state: ShellState
  let runtime: ShellRuntime
  var nesting = 0
  private var expandingAliases: Set<String> = []
  init(state: ShellState, runtime: ShellRuntime) {
    self.state = state
    self.runtime = runtime
  }

  @discardableResult
  mutating func run(_ node: Node, _ io: Streams) async throws -> Int {
    try Task.checkCancellation()
    switch node {
    case .list(let nodes):
      if nodes.isEmpty { return 0 }
      for child in nodes {
        try await run(child, io)
        if state.exit { break }
      }
    case .and(let a, let b):
      if try await run(a, io) == 0 && !state.exit { try await run(b, io) }
    case .or(let a, let b):
      if try await run(a, io) != 0 && !state.exit { try await run(b, io) }
    case .conditional(let test, let yes, let no):
      let status = try await run(test, io)
      if !state.exit {
        if status == 0 {
          try await run(yes, io)
        } else if let no {
          try await run(no, io)
        } else {
          state.status = 0
        }
      }
    case .each(let name, let words, let body):
      let values = try await expand(words, io)
      state.status = 0
      for value in values {
        state.vars[name] = value
        try await run(body, io)
        if state.exit { break }
      }
    case .loop(let test, let body):
      var last = 0
      while try await run(test, io) == 0 && !state.exit {
        last = try await run(body, io)
        if state.exit { break }
        await Task.yield()
      }
      if !state.exit { state.status = last }
    case .pipeline(let nodes):
      let pipes = nodes.dropFirst().map { _ in BytePipe() }
      let initial = self
      state.status = await withTaskGroup(of: (Int, Int).self) { group in
        for (i, child) in nodes.enumerated() {
          let before = i > 0 ? pipes[i - 1] : nil
          let after = i < pipes.count ? pipes[i] : nil
          group.addTask {
            var stage = initial
            let streams = Streams(
              input: before?.input ?? io.input, out: after?.output ?? io.out, err: io.err)
            let code = (try? await stage.run(child, streams)) ?? 130
            await before?.close()
            await after?.close()
            return (i, code)
          }
        }
        var last = 1
        for await (i, code) in group where i == nodes.count - 1 { last = code }
        return last
      }
    case .redirected(let nested, let redirects):
      var streams = io
      do {
        for (op, word) in redirects {
          if op == .merge {
            streams.err = streams.out
            continue
          }
          guard let word else { throw ShellFailure("missing redirection") }
          let paths = try await expand([word], io)
          guard paths.count == 1 else { throw ShellFailure("ambiguous redirect") }
          let path = try runtime.files.path(paths[0], from: state.cwd)
          switch op {
          case .input: streams.input = try .file(runtime.files.file(path))
          case .output, .append:
            streams.out = try .file(runtime.files.file(path, op == .append ? .append : .truncate))
          case .error, .appendError:
            streams.err = try .file(
              runtime.files.file(path, op == .appendError ? .append : .truncate))
          case .merge: break
          }
        }
        try await run(nested, streams)
      } catch is CancellationError { throw CancellationError() } catch is BrokenPipe {
        state.status = 141
      } catch {
        try await streams.err.print("sh: \(shellMessage(error))\n")
        state.status = 1
      }
    case .simple(let words):
      do {
        let args = try await expand(words, io, command: true)
        state.status = try await execute(args, io)
      } catch is CancellationError { throw CancellationError() } catch is BrokenPipe {
        state.status = 141
      } catch {
        try await io.err.print("sh: \(shellMessage(error))\n")
        state.status = 1
      }
    }
    return state.status
  }

  private mutating func expand(_ words: [Word], _ io: Streams, command: Bool = false) async throws
    -> [String]
  {
    var args: [String] = []
    var commandName: String?
    for word in words {
      let isAssignment: Bool
      if command, commandName == nil || commandName == "export" || commandName == "alias",
        case .text(let head, false) = word.fragments.first, assignment(head) != nil
      {
        isAssignment = true
      } else {
        isAssignment = false
        if commandName == nil { commandName = word.literal ?? "" }
      }
      var text = ""
      var pattern = ""
      var glob = false
      var active = false
      var fields: [(String, String, Bool)] = []
      func finish() {
        if active { fields.append((text, pattern, glob)) }
        text = ""
        pattern = ""
        glob = false
        active = false
      }
      for (index, fragment) in word.fragments.enumerated() {
        let value: String
        let quoted: Bool
        let split: Bool
        switch fragment {
        case .text(let s, let q):
          let tilde = index == 0 && !q && (s == "~" || s.hasPrefix("~/"))
          value = tilde ? (s == "~" ? "/" : String(s.dropFirst())) : s
          quoted = q
          split = false
        case .variable(let name, let q):
          value = name == "?" ? String(state.status) : state.vars[name] ?? ""
          quoted = q
          split = !q
        case .substitution(let tokens, let q):
          var parser = Parser(tokens)
          var sub = try child()
          let capture = Capture()
          try await sub.run(
            parser.parse(),
            Streams(input: io.input, out: ShellOutput { try await capture.append($0) }, err: io.err)
          )
          var string = await String(decoding: capture.data, as: UTF8.self)
          while string.last == "\n" { string.removeLast() }
          value = string
          quoted = q
          split = !q
        }
        if quoted { active = true }
        for c in value {
          if split && !isAssignment && " \t\n".contains(c) {
            finish()
            continue
          }
          active = true
          text.append(c)
          if quoted && "*?[]\\".contains(c) || c == "\\" { pattern += "\\" }
          pattern.append(c)
          if !quoted && !isAssignment && "*?[".contains(c) { glob = true }
        }
      }
      finish()
      for (value, pattern, wild) in fields {
        let paths = wild ? try globPaths(pattern) : []
        args += paths.isEmpty ? [value] : paths
      }
    }
    return args
  }

  private func globPaths(_ pattern: String) throws -> [String] {
    var names = [pattern.hasPrefix("/") ? "/" : ""]
    for part in pattern.split(separator: "/").map(String.init) {
      var next: [String] = []
      for name in names {
        let dir = try runtime.files.path(name.isEmpty ? "." : name, from: state.cwd)
        let entries: [String]
        if part == "." || part == ".." {
          entries = [part]
        } else {
          entries = (try? runtime.files.list(dir)) ?? []
        }
        for entry in entries
        where (!entry.hasPrefix(".") || part.hasPrefix(".")) && matches(part, entry) {
          next.append(name.isEmpty ? entry : join(name, entry))
        }
      }
      names = next
    }
    return names.sorted()
  }

  private func child() throws -> Interpreter {
    guard nesting < 32 else { throw ShellFailure("shell nesting limit exceeded") }
    var copy = self
    copy.nesting += 1
    return copy
  }

  mutating func execute(_ words: [String], _ io: Streams) async throws -> Int {
    var args = words[...]
    var assignments: [String: String] = [:]
    while let arg = args.first, let (name, value) = assignment(arg) {
      assignments[name] = value
      args = args.dropFirst()
    }
    guard let name = args.popFirst() else {
      state.vars.merge(assignments) { _, new in new }
      return 0
    }
    do {
      return try await dispatch(name, args: args, assignments: assignments, io: io)
    } catch is CancellationError { throw CancellationError() } catch is BrokenPipe {
      throw BrokenPipe()
    } catch {
      var message = shellMessage(error)
      if let failure = error as? ShellFailure, let path = failure.path, let number = failure.number,
        let operand = args.first(where: { (try? runtime.files.path($0, from: state.cwd)) == path })
      {
        message = shellMessage(ShellFailure(errno: number, path: operand))
      }
      try await io.err.print("\(printable(name)): \(message)\n")
      return error is SyntaxIssue ? 2 : 1
    }
  }

  private mutating func dispatch(
    _ name: String, args: ArraySlice<String>, assignments: [String: String], io: Streams
  ) async throws -> Int {
    if !assignments.isEmpty {
      var sub = try child()
      sub.state.vars.merge(assignments) { _, new in new }
      sub.state.exported.formUnion(assignments.keys)
      return try await sub.execute([name] + args, io)
    }
    if let alias = state.aliases[name], !expandingAliases.contains(name) {
      guard expandingAliases.count < 32 else { throw ShellFailure("alias nesting limit exceeded") }
      expandingAliases.insert(name)
      defer { expandingAliases.remove(name) }
      let command = ([alias] + args.map(shellQuote)).joined(separator: " ")
      return try await run(Parser.parse(command), io)
    }
    switch name {
    case "exit":
      let value = try args.first.map {
        guard let code = UInt8($0) else { throw ShellFailure("expected exit status 0...255") }
        return Int(code)
      }
      state.exit = true
      return value ?? state.status
    case "cd":
      guard args.count <= 1 else { throw ShellFailure("too many arguments") }
      let dir = try runtime.files.path(
        args.first == "-" ? state.vars["OLDPWD"] ?? "/" : args.first ?? "/", from: state.cwd)
      _ = try runtime.files.directory(dir)
      state.vars["OLDPWD"] = state.cwd
      state.cwd = dir
      state.vars["PWD"] = dir
      if args.first == "-" { try await io.out.print(dir + "\n") }
    case "export", "unset":
      for arg in args {
        let pair = assignment(arg)
        let key = name == "unset" ? arg : pair?.0 ?? arg
        guard validName(key) else { throw ShellFailure("invalid name: \(key)") }
        if name == "export" {
          if let pair { state.vars[key] = pair.1 }
          state.exported.insert(key)
        } else {
          state.vars.removeValue(forKey: key)
          state.exported.remove(key)
        }
      }
    case "alias":
      for arg in args.isEmpty ? state.aliases.keys.sorted() : Array(args) {
        if let eq = arg.firstIndex(of: "=") {
          let key = String(arg[..<eq])
          guard !key.isEmpty else { throw ShellFailure("empty alias name") }
          state.aliases[key] = String(arg[arg.index(after: eq)...])
        } else if let value = state.aliases[arg] {
          try await io.out.print("alias \(arg)=\(shellQuote(value))\n")
        } else {
          throw ShellFailure("unknown alias: \(arg)")
        }
      }
    case "sh":
      guard let file = args.first else { throw ShellFailure("usage: sh file [args ...]") }
      let input = try ShellInput.file(runtime.files.file(runtime.files.path(file, from: state.cwd)))
      var sub = try child()
      sub.state.vars = state.vars.filter { state.exported.contains($0.key) }
      for (i, value) in args.enumerated() { sub.state.vars[String(i)] = value }
      let text = try await input.collect()
      return try await sub.run(Parser.parse(String(decoding: text, as: UTF8.self)), io)
    default:
      guard let applet = runtime.registry[name] else {
        try await io.err.print("\(printable(name)): command not found\n")
        return 127
      }
      let snapshot = self
      let ctx = AppletContext(
        stdin: io.input, stdout: io.out, stderr: io.err, cwd: state.cwd,
        environment: state.vars.filter { state.exported.contains($0.key) },
        registry: runtime.registry,
        files: runtime.files, history: state.history, host: runtime.host,
        openSession: runtime.openSession,
        terminalInput: runtime.keyboard, setRawMode: runtime.raw, terminalSize: runtime.size,
        invoke: { args, input, out, err in
          var shell = try snapshot.child()
          return try await shell.execute(args, Streams(input: input, out: out, err: err))
        })
      return try await applet.run(Array(args), in: ctx)
    }
    return 0
  }
}
func assignment(_ text: String) -> (String, String)? {
  guard let i = text.firstIndex(of: "="), validName(String(text[..<i])) else { return nil }
  return (String(text[..<i]), String(text[text.index(after: i)...]))
}
func shellQuote(_ s: String) -> String {
  "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'"
}
