import Foundation

func registerFilters(_ r: inout AppletRegistry) {
  r.group([
    "head [-n count] [file ...]", "tail [-n count] [-f] [file ...]", "wc [-clmw] [file ...]",
    "sort [-ru] [file ...]", "uniq [-c] [file]", "cut -d delimiter -f fields [file ...]",
    "tr [-ds] set1 [set2]", "grep [-ivnrEcl] pattern [file ...]",
    "xargs [-n count] [command [args ...]]",
    "tee [-a] [file ...]", "less [file]", "more [file]", "diff [-u] file1 file2",
  ]) { name, args, c in
    switch name {
    case "head", "tail":
      let o = try Options(args, flags: name == "tail" ? "f" : "", values: "n")
      let count = try integer(o.values["n"] ?? "10", range: 0...1_000_000)
      if o.flags.contains("f") && (o.args.count != 1 || o.args[0] == "-") {
        throw ShellFailure("-f needs one regular file")
      }
      for (i, arg) in (o.args.isEmpty ? ["-"] : o.args).enumerated() {
        if o.args.count > 1 { try await c.stdout.print((i > 0 ? "\n" : "") + "==> \(arg) <==\n") }
        if name == "tail", arg != "-" {
          try await tailFile(
            c.files.file(c.path(arg)), lines: count, follow: o.flags.contains("f"), output: c.stdout
          )
          continue
        }
        let input = try c.input(arg)
        var reader = LineReader(input)
        if name == "head" {
          for _ in 0..<count {
            guard let line = try await reader.next() else { break }
            try await c.stdout.write(line)
          }
        } else {
          var ring: [Data] = []
          var next = 0
          var bytes = 0
          while let line = try await reader.next() {
            guard count > 0 else { continue }
            if ring.count == count { bytes -= ring[next].count }
            bytes += line.count
            guard bytes <= (64 << 20) else { throw ShellFailure("tail pipe buffer exceeds 64 MiB") }
            if ring.count < count {
              ring.append(line)
            } else {
              ring[next] = line
              next = (next + 1) % count
            }
          }
          for i in ring.indices { try await c.stdout.write(ring[(next + i) % ring.count]) }

        }
      }
    case "wc":
      let o = try Options(args, flags: "clmw")
      let flags = o.flags.isEmpty ? Set("lwc") : o.flags
      var totals = [Int](repeating: 0, count: 4)
      func report(_ counts: [Int], _ label: String?) async throws {
        let fields = zip("lwmc", counts).compactMap { flags.contains($0) ? String($1) : nil }
        try await c.stdout.print(
          (fields + (label.map { [$0] } ?? [])).joined(separator: "\t") + "\n")
      }
      for arg in o.args.isEmpty ? ["-"] : o.args {
        let input = try c.input(arg)
        var counts = [Int](repeating: 0, count: 4)
        var inWord = false
        let countLines = flags.contains("l")
        let full = flags.contains("w") || flags.contains("m")
        while let data = try await input.read() {
          counts[3] += data.count
          if !full && !countLines { continue }
          data.withUnsafeBytes { bytes in
            var lines = 0
            for byte in bytes { lines += byte == 10 ? 1 : 0 }
            counts[0] += lines
            if full {
              for byte in bytes {
                let space = byte == 32 || (9...13).contains(byte)
                if !space && !inWord { counts[1] += 1 }
                inWord = !space
                if byte & 0xc0 != 128 { counts[2] += 1 }
              }
            }
          }
        }
        for i in totals.indices { totals[i] += counts[i] }
        try await report(counts, o.args.isEmpty ? nil : arg)
      }
      if o.args.count > 1 { try await report(totals, "total") }
    case "sort":
      let o = try Options(args, flags: "ru")
      var lines: [String] = []
      var bytes = 0
      for arg in o.args.isEmpty ? ["-"] : o.args {
        var reader = try LineReader(c.input(arg))
        while let data = try await reader.next() {
          bytes += max(data.count, 32)
          guard bytes <= (64 << 20) else { throw ShellFailure("sort exceeds 64 MiB working set") }
          lines.append(lineText(data))
        }
      }
      lines.sort(by: { o.flags.contains("r") ? $0 > $1 : $0 < $1 })
      var previous: String?
      for line in lines {
        if !o.flags.contains("u") || line != previous { try await c.stdout.print(line + "\n") }
        previous = line
      }
    case "uniq":
      let o = try Options(args, flags: "c")
      try requireArgs(o.args, 0, 1, usage: "uniq [-c] [file]")
      var reader = try LineReader(c.input(o.args.first ?? "-"))
      var previous: String?
      var count = 0
      func emit() async throws {
        if let previous {
          try await c.stdout.print((o.flags.contains("c") ? "\(count) " : "") + previous + "\n")
        }
      }
      while let data = try await reader.next() {
        let line = lineText(data)
        if previous != line {
          try await emit()
          previous = line
          count = 0
        }
        count += 1
      }
      try await emit()
    case "cut":
      let o = try Options(args, flags: "s", values: "df")
      let delimiter = o.values["d"] ?? "\t"
      guard delimiter.count == 1, let spec = o.values["f"] else {
        throw ShellFailure("expected -f fields and a single delimiter")
      }
      let ranges = try fieldRanges(spec)
      for arg in o.args.isEmpty ? ["-"] : o.args {
        var reader = try LineReader(c.input(arg))
        while let data = try await reader.next() {
          let line = lineText(data)
          if !line.contains(delimiter) {
            if !o.flags.contains("s") { try await c.stdout.write(data) }
            continue
          }
          let fields = line.components(separatedBy: delimiter).enumerated().compactMap { i, field in
            ranges.contains(where: { $0.contains(i + 1) }) ? field : nil
          }
          try await c.stdout.print(fields.joined(separator: delimiter) + "\n")
        }
      }
    case "tr":
      let o = try Options(args, flags: "ds")
      try requireArgs(o.args, o.flags.isEmpty ? 2 : 1, 2, usage: "tr [-ds] set1 [set2]")
      let a = try byteSet(o.args[0])
      let b = try o.args.count == 2 ? byteSet(o.args[1]) : []
      guard o.args.count == 1 || !b.isEmpty else { throw ShellFailure("empty replacement set") }
      let delete = o.flags.contains("d")
      var deleted = Array(repeating: false, count: 256)
      var squeezed = deleted
      if delete { for byte in a { deleted[Int(byte)] = true } }
      if o.flags.contains("s") {
        for byte in b.isEmpty ? a : b { squeezed[Int(byte)] = true }
      }
      var table = Array(UInt8.min...UInt8.max)
      var previous: UInt8?
      if !delete && !b.isEmpty {
        for (i, byte) in a.enumerated() { table[Int(byte)] = b[min(i, b.count - 1)] }
      }
      while let data = try await c.stdin.read() {
        var out = Data(count: data.count)
        let length = out.withUnsafeMutableBytes { (dest: UnsafeMutableRawBufferPointer) in
          data.withUnsafeBytes { source in
            var index = 0
            for byte in source where !deleted[Int(byte)] {
              let mapped = table[Int(byte)]
              if previous == mapped && squeezed[Int(mapped)] { continue }
              dest[index] = mapped
              index += 1
              previous = mapped
            }
            return index
          }
        }
        out.count = length
        if !out.isEmpty { try await c.stdout.write(out) }
      }
    case "tee":
      let o = try Options(args, flags: "a")
      let outputs = try o.args.map { try c.outputFile($0, append: o.flags.contains("a")) }
      while let data = try await c.stdin.read() {
        for output in outputs { try await output.write(data) }
        try await c.stdout.write(data)
      }
    case "grep": return try await grep(args, c)
    case "xargs": return try await xargs(args, c)
    case "less", "more":
      try requireArgs(args, 0, 1, usage: "\(name) [file]")
      try await page(c.input(args.first ?? "-"), c)
    case "diff":
      let o = try Options(args, flags: "u")
      try requireArgs(o.args, 2, 2, usage: "diff [-u] file1 file2")
      let a = try await c.input(o.args[0]).collect()
      let b = try await c.input(o.args[1]).collect()
      if a == b { return 0 }
      func lines(_ d: Data) -> [String] {
        var lines = String(decoding: d, as: UTF8.self).components(separatedBy: "\n")
        if lines.last == "" { lines.removeLast() }
        return lines
      }
      let old = lines(a)
      let new = lines(b)
      var prefix = 0
      var suffix = 0
      while prefix < min(old.count, new.count) && old[prefix] == new[prefix] { prefix += 1 }
      // A changed final newline is part of the changed last line.
      if a.last == 10 && b.last != 10 || b.last == 10 && a.last != 10 {
        prefix = max(0, prefix - 1)
      } else {
        while suffix < min(old.count, new.count) - prefix
          && old[old.count - 1 - suffix] == new[new.count - 1 - suffix]
        { suffix += 1 }
      }
      let left = old.count - prefix - suffix
      let right = new.count - prefix - suffix
      try await c.stdout.print(
        "--- \(o.args[0])\n+++ \(o.args[1])\n@@ -\(prefix + (left == 0 ? 0 : 1)),\(left) +\(prefix + (right == 0 ? 0 : 1)),\(right) @@\n"
      )
      for (array, count, marker, bytes) in [(old, left, "-", a), (new, right, "+", b)] {
        for i in prefix..<(prefix + count) {
          try await c.stdout.print(marker + array[i] + "\n")
          if i == array.count - 1 && bytes.last != 10 {
            try await c.stdout.print("\\ No newline at end of file\n")
          }
        }
      }
      return 1
    default: break
    }
    return 0
  }
}

func fieldRanges(_ spec: String) throws -> [ClosedRange<Int>] {
  try spec.components(separatedBy: ",").map { value in
    let parts = value.components(separatedBy: "-")
    guard parts.count <= 2, !parts.allSatisfy(\.isEmpty) else {
      throw ShellFailure("invalid field range")
    }
    let first = try integer(parts[0].isEmpty ? "1" : parts[0], range: 1...Int.max)
    let end =
      try parts.count == 1
      ? first : parts[1].isEmpty ? .max : integer(parts[1], range: first...Int.max)
    return first...end
  }
}

func byteSet(_ spec: String) throws -> [UInt8] {
  let s = spec.replacingOccurrences(of: "[:lower:]", with: "a-z").replacingOccurrences(
    of: "[:upper:]", with: "A-Z"
  )
  .replacingOccurrences(of: "[:digit:]", with: "0-9").replacingOccurrences(of: "\\n", with: "\n")
  .replacingOccurrences(of: "\\t", with: "\t").replacingOccurrences(of: "\\r", with: "\r")
  var bytes = Array(s.utf8)[...]
  var result: [UInt8] = []
  while let start = bytes.popFirst() {
    if bytes.first == 45 && bytes.count >= 2 {
      bytes = bytes.dropFirst()
      let end = bytes.removeFirst()
      guard end >= start else { throw ShellFailure("descending byte range") }
      result += start...end
    } else {
      result.append(start)
    }
  }
  return result
}

func grep(_ args: [String], _ c: AppletContext) async throws -> Int {
  let o = try Options(args, flags: "ivnrEcl", values: "e")
  var files = o.args[...]
  guard let pattern = o.values["e"] ?? files.popFirst() else {
    throw ShellFailure("expected pattern")
  }
  let re = try shellRegex(
    pattern: pattern, options: o.flags.contains("i") ? .caseInsensitive : [])
  let literal =
    !o.flags.contains("i") && !pattern.isEmpty
      && pattern.utf8.allSatisfy { (32...126).contains($0) && !"^$.*+?()[]{}|\\".utf8.contains($0) }
    ? Data(pattern.utf8) : nil
  var found = false
  func search(_ source: LineReader, _ label: String) async throws {
    var reader = source
    var n = 0
    var count = 0
    let prefix = files.count > 1 || o.flags.contains("r") ? "\(label):" : ""
    while let data = try await reader.next() {
      n += 1
      let hit: Bool
      if let literal {
        hit = data.range(of: literal) != nil
      } else {
        let line = lineText(data)
        hit = re.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)) != nil
      }
      if hit == o.flags.contains("v") { continue }
      found = true
      count += 1
      if o.flags.contains("l") {
        try await c.stdout.print(label + "\n")
        return
      }
      if !o.flags.contains("c") {
        try await c.stdout.print(
          prefix + (o.flags.contains("n") ? "\(n):" : "") + lineText(data) + "\n")
      }
    }
    if o.flags.contains("c") { try await c.stdout.print(prefix + "\(count)\n") }
  }
  for arg in files.isEmpty ? [o.flags.contains("r") ? "." : "-"] : Array(files) {
    if arg != "-", o.flags.contains("r"), try c.files.info(c.path(arg)).directory {
      // Overlap small disk reads, then emit matches in traversal order. At most eight
      // open files or 512 KiB of initial data are retained, even on a large mount.
      var batch: [ShellDirectory.Entry] = []
      func flush() async throws {
        guard !batch.isEmpty else { return }
        let inputs = try await withThrowingTaskGroup(of: (Int, LineReader).self) { group in
          for (index, entry) in batch.enumerated() {
            group.addTask {
              try Task.checkCancellation()
              return (index, try entry.lines())
            }
          }
          var inputs: [(Int, LineReader)] = []
          for try await input in group { inputs.append(input) }
          return inputs.sorted { $0.0 < $1.0 }
        }
        for (index, input) in inputs { try await search(input, batch[index].path) }
        batch.removeAll(keepingCapacity: true)
      }
      try await descendants(of: c.path(arg), files: c.files) { item in
        guard item.isRegular else { return }
        batch.append(item)
        if batch.count == 8 { try await flush() }
      }
      try await flush()
    } else {
      try await search(LineReader(c.input(arg)), arg)
    }
  }
  return found ? 0 : 1
}

struct ArgumentSplitter {
  var word = "", quote: Character?, escaped = false, active = false
  mutating func feed(_ c: Character) -> String? {
    if escaped {
      word.append(c)
      escaped = false
    } else if let q = quote {
      if c == q { quote = nil } else { word.append(c) }
    } else if c == "\\" {
      escaped = true
      active = true
    } else if c == "\"" || c == "'" {
      quote = c
      active = true
    } else if c.isWhitespace {
      if active {
        defer {
          word = ""
          active = false
        }
        return word
      }
    } else {
      word.append(c)
      active = true
    }
    return nil
  }
  mutating func finish() throws -> String? {
    guard quote == nil && !escaped else { throw ShellFailure("unterminated xargs quote or escape") }
    return active ? word : nil
  }
}
private func xargs(_ args: [String], _ c: AppletContext) async throws -> Int {
  var rest = args[...]
  var limit = 256
  if rest.first == "-n" {
    rest = rest.dropFirst()
    guard let n = rest.popFirst() else { throw ShellFailure("expected -n count") }
    limit = try integer(n, range: 1...65536)
  }
  let cmd = rest.isEmpty ? ["echo"] : Array(rest)
  var batch: [String] = []
  var bytes = 0
  var code = 0
  var ran = false
  var splitter = ArgumentSplitter()
  func flush() async throws {
    if try await c.invoke(cmd + batch, .empty, c.stdout, c.stderr) != 0 { code = 123 }
    batch = []
    bytes = 0
    ran = true
  }
  func add(_ arg: String) async throws {
    batch.append(arg)
    bytes += arg.utf8.count
    if batch.count >= limit || bytes >= 65536 { try await flush() }
  }
  var reader = LineReader(c.stdin)
  while let data = try await reader.next() {
    for ch in String(decoding: data, as: UTF8.self) {
      if let arg = splitter.feed(ch) { try await add(arg) }
    }
  }
  if let last = try splitter.finish() { try await add(last) }
  if !ran || !batch.isEmpty { try await flush() }
  return code
}
