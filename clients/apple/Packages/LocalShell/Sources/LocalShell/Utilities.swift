import Darwin
import Foundation

struct Options {
  var flags: Set<Character> = []
  var values: [Character: String] = [:]
  var args: [String] = []
  init(_ arguments: [String], flags allowed: String = "", values valued: String = "") throws {
    var it = arguments.makeIterator()
    var parsing = true
    while let arg = it.next() {
      if parsing && arg == "--" {
        parsing = false
        continue
      }
      guard parsing, arg.hasPrefix("-"), arg != "-" else {
        args.append(arg)
        continue
      }
      var letters = arg.dropFirst()
      while let c = letters.popFirst() {
        if valued.contains(c) {
          guard let v = letters.isEmpty ? it.next() : String(letters) else {
            throw ShellFailure("-\(c) requires a value")
          }
          values[c] = v
          break
        }
        guard allowed.contains(c) else { throw ShellFailure("unknown option -\(c)") }
        flags.insert(c)
      }
    }
  }
}
func requireArgs(_ args: [String], _ min: Int, _ max: Int = .max, usage: String) throws {
  guard (min...max).contains(args.count) else { throw ShellFailure("usage: \(usage)") }
}
func integer(_ s: String, range: ClosedRange<Int> = 0...Int.max) throws -> Int {
  guard let n = Int(s), range.contains(n) else { throw ShellFailure("invalid number: \(s)") }
  return n
}

func registerUtilities(_ r: inout AppletRegistry) {
  r.group([
    "pwd", "echo [-n] [text ...]", "printf format [arg ...]", "env [NAME=value ...] [command ...]",
    "printenv [name ...]", "date [-u] [+format]", "sleep seconds", "true", "false",
    "test expression",
    "[ expression ]", "seq [first [step]] last", "yes [text ...]", "which command ...",
    "type name ...",
    "clear", "history", "help [command]", "man command", "basename path [suffix]", "dirname path",
    "realpath path ...",
  ]) { name, args, c in
    let out = c.stdout
    switch name {
    case "pwd": try await out.print(c.cwd + "\n")
    case "echo":
      let noNewline = args.first == "-n"
      try await out.print(
        args.dropFirst(noNewline ? 1 : 0).joined(separator: " ") + (noNewline ? "" : "\n"))
    case "printf": try await out.print(shellPrintf(args))
    case "env", "printenv":
      if name == "env" && !args.isEmpty && args.contains(where: { assignment($0) == nil }) {
        return try await c.invoke(args, c.stdin, out, c.stderr)
      }
      var env = c.environment
      if name == "env" { for arg in args { if let (k, v) = assignment(arg) { env[k] = v } } }
      if name == "printenv" && !args.isEmpty {
        var code = 0
        for key in args { if let v = env[key] { try await out.print(v + "\n") } else { code = 1 } }
        return code
      }
      for key in env.keys.sorted() { try await out.print("\(key)=\(env[key] ?? "")\n") }
    case "true": return 0
    case "false": return 1
    case "clear": try await out.print("\u{1b}[2J\u{1b}[H")
    case "date":
      let o = try Options(args, flags: "u")
      guard o.args.count <= 1, o.args.first?.hasPrefix("+") != false else {
        throw ShellFailure("expected +format")
      }
      var now = time(nil)
      var tm = tm()
      if o.flags.contains("u") { gmtime_r(&now, &tm) } else { localtime_r(&now, &tm) }
      let format = o.args.first.map { String($0.dropFirst()) } ?? "%a %b %e %T %Z %Y"
      var bytes = [CChar](repeating: 0, count: 8192)
      let n = strftime(&bytes, bytes.count, format, &tm)
      try await out.print(
        String(decoding: bytes.prefix(n).map(UInt8.init(bitPattern:)), as: UTF8.self) + "\n")
    case "sleep":
      guard args.count == 1, let seconds = Double(args[0]), seconds.isFinite,
        (0...3_155_760_000).contains(seconds)
      else { throw ShellFailure("expected nonnegative seconds") }
      try await Task.sleep(for: .seconds(seconds))
    case "seq":
      try requireArgs(args, 1, 3, usage: "seq [first [step]] last")
      let nums = try args.map { try integer($0, range: Int.min...Int.max) }
      var n = nums.count == 1 ? 1 : nums[0]
      let step = nums.count == 3 ? nums[1] : 1
      let end = nums[nums.count - 1]
      guard step != 0 else { throw ShellFailure("zero step") }
      // Keep the pipe bounded and cancellable without a rendezvous per number.
      var bytes = [UInt8]()
      bytes.reserveCapacity(65536 + 21)
      while step > 0 ? n <= end : n >= end {
        bytes.append(contentsOf: String(n).utf8)
        bytes.append(10)
        if bytes.count >= 65536 {
          try Task.checkCancellation()
          try await out.write(Data(bytes))
          bytes.removeAll(keepingCapacity: true)
        }
        let (next, overflow) = n.addingReportingOverflow(step)
        if overflow { break }
        n = next
      }
      if !bytes.isEmpty { try await out.write(Data(bytes)) }
    case "yes":
      let line = (args.isEmpty ? "y" : args.joined(separator: " ")) + "\n"
      let chunk = Data(String(repeating: line, count: max(1, 8192 / line.utf8.count)).utf8)
      while true {
        try Task.checkCancellation()
        try await out.write(chunk)
      }
    case "test", "[":
      if name == "[" && args.last != "]" { throw ShellFailure("missing ]") }
      return try predicate(name == "[" ? Array(args.dropLast()) : args, c) ? 0 : 1
    case "history":
      for (i, line) in c.history.enumerated() { try await out.print("\(i + 1)  \(line)\n") }
    case "type", "which", "man", "help":
      let builtins = Dictionary(uniqueKeysWithValues: zip(builtinNames, builtinUsages))
      let names = name == "help" && args.isEmpty ? (builtinNames + c.registry.names).sorted() : args
      try requireArgs(names, 1, usage: "\(name) command")
      var status = 0
      for key in names {
        guard let usage = builtins[key] ?? c.registry[key]?.usage else {
          try await c.stderr.print("\(key): unknown command\n")
          status = 1
          continue
        }
        let line =
          switch name {
          case "which": key
          case "type": "\(key) is a shell \(builtins[key] == nil ? "applet" : "builtin")"
          default: usage
          }
        try await out.print(line + "\n")
      }
      return status
    case "basename":
      try requireArgs(args, 1, 2, usage: "basename path [suffix]")
      var base = args[0].split(separator: "/").last.map(String.init) ?? "/"
      if args.count == 2 && base != args[1] && base.hasSuffix(args[1]) {
        base.removeLast(args[1].count)
      }
      try await out.print(base + "\n")
    case "dirname":
      try requireArgs(args, 1, 1, usage: "dirname path")
      var dir = (args[0] as NSString).deletingLastPathComponent
      if dir.isEmpty { dir = args[0].hasPrefix("/") ? "/" : "." }
      try await out.print(dir + "\n")
    case "realpath":
      try requireArgs(args, 1, usage: "realpath path ...")
      for arg in args {
        let path = try c.path(arg)
        _ = try c.files.hostURL(path)
        try await out.print(path + "\n")
      }
    default: break
    }
    return 0
  }
}

private func predicate(_ args: [String], _ c: AppletContext) throws -> Bool {
  var args = args[...]
  var negate = false
  while args.first == "!" && args.count > 1 {
    args = args.dropFirst()
    negate.toggle()
  }
  let a = Array(args)
  let result: Bool
  switch a.count {
  case 0: result = false
  case 1: result = !a[0].isEmpty
  case 2:
    switch a[0] {
    case "-z": result = a[1].isEmpty
    case "-n": result = !a[1].isEmpty
    case "-e", "-f", "-d", "-s":
      let info = try? c.files.info(c.path(a[1]))
      switch a[0] {
      case "-e": result = info != nil
      case "-f": result = info?.regular == true
      case "-d": result = info?.directory == true
      default: result = (info?.size ?? 0) > 0
      }
    default: throw ShellFailure("unknown test \(a[0])")
    }
  case 3:
    switch a[1] {
    case "=", "==": result = a[0] == a[2]
    case "!=": result = a[0] != a[2]
    default:
      guard let x = Int(a[0]), let y = Int(a[2]) else {
        throw ShellFailure("integer comparison requires integers")
      }
      switch a[1] {
      case "-eq": result = x == y
      case "-ne": result = x != y
      case "-gt": result = x > y
      case "-ge": result = x >= y
      case "-lt": result = x < y
      case "-le": result = x <= y
      default: throw ShellFailure("unknown comparison")
      }
    }
  default: throw ShellFailure("unsupported test expression")
  }
  return negate != result
}

func shellPrintf(_ args: [String]) throws -> String {
  guard let format = args.first else { throw ShellFailure("expected format") }
  var values = args.dropFirst()
  var output = ""
  repeat {
    let previous = values.count
    var s = format[...]
    while let c = s.popFirst() {
      if c == "\\" {
        guard let esc = s.popFirst() else {
          output += "\\"
          break
        }
        output +=
          ["n": "\n", "r": "\r", "t": "\t", "\\": "\\", "0": "\0"][esc] ?? "\\" + String(esc)
      } else if c == "%" {
        if s.first == "%" {
          s = s.dropFirst()
          output += "%"
          continue
        }
        let left = s.first == "-"
        if left { s = s.dropFirst() }
        let zero = s.first == "0"
        let digits = s.prefix(while: \.isNumber)
        let width = try integer(digits.isEmpty ? "0" : String(digits), range: 0...65536)
        s = s.dropFirst(digits.count)
        var precision: Int?
        if s.first == "." {
          s = s.dropFirst()
          let digits = s.prefix(while: \.isNumber)
          precision = try integer(digits.isEmpty ? "0" : String(digits), range: 0...1024)
          s = s.dropFirst(digits.count)
        }
        let value = values.popFirst() ?? ""
        let formatted: String
        switch s.popFirst() {
        case "s": formatted = precision.map { String(value.prefix($0)) } ?? value
        case "b":
          var input = value[...]
          var expanded = ""
          while let c = input.popFirst() {
            if c == "\\", let escaped = input.popFirst() {
              expanded +=
                ["n": "\n", "t": "\t", "r": "\r", "\\": "\\"][escaped] ?? "\\" + String(escaped)
            } else {
              expanded.append(c)
            }
          }
          formatted = expanded
        case "c": formatted = String(value.prefix(1))
        case "d", "i":
          formatted = String(try integer(value.isEmpty ? "0" : value, range: Int.min...Int.max))
        case let conversion? where "uoxX".contains(conversion):
          guard let number = UInt64(value.isEmpty ? "0" : value) else {
            throw ShellFailure("expected unsigned integer")
          }
          let radix = conversion == "u" ? 10 : conversion == "o" ? 8 : 16
          formatted = String(number, radix: radix, uppercase: conversion == "X")
        case "f":
          guard let number = Double(value.isEmpty ? "0" : value) else {
            throw ShellFailure("expected number")
          }
          formatted = String(format: "%.*f", Int32(precision ?? 6), number)
        default: throw ShellFailure("unsupported printf conversion")
        }
        let pad = String(
          repeating: zero && !left ? "0" : " ", count: max(0, width - formatted.count))
        if zero && !left && formatted.hasPrefix("-") {
          output += "-" + pad + formatted.dropFirst()
        } else {
          output += left ? formatted + pad : pad + formatted
        }
      } else {
        output.append(c)
      }
      guard output.utf8.count <= (16 << 20) else {
        throw ShellFailure("formatted output exceeds 16 MiB")
      }
    }
    if values.count == previous { break }
  } while !values.isEmpty
  return output
}
