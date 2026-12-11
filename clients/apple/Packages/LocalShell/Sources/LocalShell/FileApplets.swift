import Darwin
import Foundation

/// Depth-first visitation; each entry is examined without following symbolic links.
func walk(
  _ root: String, files: ShellFiles, maxDepth: Int = .max,
  visit: (String, FileInfo, Int) async throws -> Void
) async throws {
  var pending = [(root, 0)]
  while let (path, depth) = pending.popLast() {
    try Task.checkCancellation()
    let info = try files.info(path)
    try await visit(path, info, depth)
    if info.directory && depth < maxDepth {
      for name in try files.list(path).reversed() { pending.append((join(path, name), depth + 1)) }
    }
  }
}
private func humanSize(_ n: Int64) -> String {
  var x = Double(n)
  var unit = 0
  let units = ["B", "K", "M", "G", "T", "P", "E"]
  while x >= 1024 && unit < units.count - 1 {
    x /= 1024
    unit += 1
  }
  return unit == 0 ? "\(n)" : String(format: "%.1f", x) + units[unit]
}
private func modeString(_ info: FileInfo) -> String {
  var text = info.directory ? "d" : info.regular ? "-" : "l"
  for (i, c) in "rwxrwxrwx".enumerated() {
    text.append(info.raw.st_mode & (1 << (8 - i)) != 0 ? c : "-")
  }
  return text
}

func registerFiles(_ r: inout AppletRegistry) {
  r.group([
    "ls [-lahR1] [path ...]", "cat [file ...]", "mkdir [-p] directory ...", "rmdir directory ...",
    "rm [-rf] path ...", "cp [-r] source ... destination", "mv source ... destination",
    "touch file ...",
    "stat path ...", "du [-sh] [path ...]", "df [-h] [path ...]",
    "find [path] [-name glob] [-type f|d] [-maxdepth n]",
  ]) { name, args, c in
    let fs = c.files
    switch name {
    case "cat":
      for arg in args.isEmpty ? ["-"] : args { try await c.input(arg).copy(to: c.stdout) }
    case "ls":
      let o = try Options(args, flags: "lahR1")
      var first = true
      func entry(_ path: String, name: String) async throws {
        var line = ""
        if o.flags.contains("l") {
          let info = try fs.info(path)
          let size = o.flags.contains("h") ? humanSize(info.size) : "\(info.size)"
          let date = Date(timeIntervalSince1970: Double(info.raw.st_mtimespec.tv_sec))
          line =
            "\(modeString(info)) \(info.raw.st_nlink) \(info.raw.st_uid) \(info.raw.st_gid) \(size) \(date.ISO8601Format()) "
        }
        try await c.stdout.print(line + printable(name) + "\n")
      }
      for arg in o.args.isEmpty ? ["."] : o.args {
        let root = try c.path(arg)
        if try !fs.info(root).directory {
          try await entry(root, name: arg)
          continue
        }
        var stack = [root]
        while let dir = stack.popLast() {
          try Task.checkCancellation()
          if o.args.count > 1 || o.flags.contains("R") {
            try await c.stdout.print((first ? "" : "\n") + printable(dir) + ":\n")
            first = false
          }
          let names = try fs.list(dir).filter { o.flags.contains("a") || !$0.hasPrefix(".") }
          if o.flags.contains("a") {
            try await entry(dir, name: ".")
            try await entry(dir == "/" ? "/" : fs.path("..", from: dir), name: "..")
          }
          var children: [String] = []
          for name in names {
            let path = join(dir, name)
            try await entry(path, name: name)
            if o.flags.contains("R"), try fs.info(path).directory { children.append(path) }
          }
          stack += children.reversed()
        }
      }
    case "touch", "mkdir", "rmdir", "rm":
      let o = try Options(args, flags: name == "rm" ? "rfR" : name == "mkdir" ? "p" : "")
      if !(name == "rm" && o.flags.contains("f")) {
        try requireArgs(o.args, 1, usage: "\(name) path ...")
      }
      for arg in o.args {
        let path = try c.path(arg)
        switch name {
        case "touch": _ = try fs.file(path, .touch)
        case "mkdir":
          if o.flags.contains("p") {
            var dir = "/"
            for part in path.split(separator: "/") {
              dir = join(dir, String(part))
              if (try? fs.info(dir).directory) != true { try fs.mkdir(dir) }
            }
          } else {
            try fs.mkdir(path)
          }
        case "rmdir": try fs.remove(path, directory: true)
        default:
          guard try !fs.isMount(path) else { throw ShellFailure("cannot remove a mount") }
          do {
            try await removeTree(path, recursive: !o.flags.isDisjoint(with: ["r", "R"]), fs: fs)
          } catch let error as ShellFailure where o.flags.contains("f") && error.number == ENOENT {
            continue
          }
        }
      }
    case "cp", "mv":
      let o = try Options(args, flags: name == "cp" ? "rR" : "")
      try requireArgs(o.args, 2, usage: "\(name) source ... destination")
      let target = try c.path(o.args[o.args.count - 1])
      let targetDir = (try? fs.info(target).directory) == true
      guard o.args.count == 2 || targetDir else {
        throw ShellFailure("destination must be a directory")
      }
      for arg in o.args.dropLast() {
        let src = try c.path(arg)
        let dst = targetDir ? join(target, (src as NSString).lastPathComponent) : target
        let info = try fs.info(src)
        if (try? fs.info(dst).identity) == info.identity {
          throw ShellFailure("source and destination are identical")
        }
        if name == "mv" {
          try fs.rename(src, dst)
          continue
        }
        if info.directory && o.flags.isEmpty {
          throw ShellFailure("\(arg): use -r to copy directories")
        }
        if info.directory && (dst.hasPrefix(src + "/") || src == "/") {
          throw ShellFailure("cannot copy into source directory")
        }
        var outputDirectories = Set<String>()
        try await walk(src, files: fs) { path, info, _ in
          let output = dst + path.dropFirst(src.count)
          if info.directory {
            guard !outputDirectories.contains(info.identity) else {
              throw ShellFailure("recursive copy into destination")
            }
            if (try? fs.info(output).directory) != true { try fs.mkdir(output) }
            outputDirectories.insert(try fs.info(output).identity)
          } else {
            if (try? fs.info(output).identity) == info.identity {
              throw ShellFailure("source and destination are identical")
            }
            let input = try ShellInput.file(fs.file(path))
            try await atomicWrite(output, files: fs) { try await input.copy(to: $0) }
          }
        }
      }
    case "stat":
      try requireArgs(args, 1, usage: "stat path ...")
      for arg in args {
        let i = try fs.info(c.path(arg))
        try await c.stdout.print(
          "\(printable(arg))  \(modeString(i))  \(i.size) bytes  inode \(i.raw.st_ino)  links \(i.raw.st_nlink)\n"
        )
      }
    case "df":
      let o = try Options(args, flags: "h")
      try await c.stdout.print("Filesystem\tSize\tUsed\tAvailable\tMounted on\n")
      for arg in o.args.isEmpty ? ["."] : o.args {
        let path = try c.path(arg)
        let s = try fs.capacity(path)
        func size(_ blocks: UInt64) -> String {
          let n = Int64(clamping: blocks) * Int64(s.f_bsize)
          return o.flags.contains("h") ? humanSize(n) : "\(n / 1024)"
        }
        try await c.stdout.print(
          "sandbox\t\(size(s.f_blocks))\t\(size(s.f_blocks - s.f_bfree))\t\(size(s.f_bavail))\t\(printable(path))\n"
        )
      }
    case "du":
      let o = try Options(args, flags: "sh")
      for arg in o.args.isEmpty ? ["."] : o.args {
        let root = try c.path(arg)
        var totals: [String: Int64] = [:]
        var dirs: [String] = []
        try await walk(root, files: fs) { path, info, depth in
          let bytes = info.raw.st_blocks * 512
          totals[path, default: 0] += bytes
          if info.directory || depth == 0 { dirs.append(path) }
          if depth > 0 && !info.directory {
            totals[(path as NSString).deletingLastPathComponent, default: 0] += bytes
            totals[path] = nil
          }
        }
        for dir in dirs.reversed() {
          let bytes = totals[dir] ?? 0
          if dir != root {
            totals[(dir as NSString).deletingLastPathComponent, default: 0] += bytes
          }
          if dir == root || !o.flags.contains("s") {
            try await c.stdout.print(
              (o.flags.contains("h") ? humanSize(bytes) : "\(bytes / 1024)")
                + "\t\(printable(dir))\n")
          }
        }
      }
    case "find":
      var rest = args[...]
      var root = "."
      if let first = rest.first, !first.hasPrefix("-") {
        root = first
        rest = rest.dropFirst()
      }
      var pattern: String?
      var type: String?
      var depth = Int.max
      while let opt = rest.popFirst() {
        guard let value = rest.popFirst() else { throw ShellFailure("missing \(opt) argument") }
        switch opt {
        case "-name": pattern = value
        case "-maxdepth": depth = try integer(value)
        case "-type" where ["d", "f", "l"].contains(value): type = value
        default: throw ShellFailure("unsupported find expression")
        }
      }
      let path = try c.path(root)
      try await walk(path, files: fs, maxDepth: depth) { p, info, _ in
        let basename = (p as NSString).lastPathComponent
        guard pattern.map({ matches($0, basename) }) ?? true,
          type == nil || type == (info.directory ? "d" : info.regular ? "f" : "l")
        else { return }
        let suffix = p == path ? "" : String(p.dropFirst(path == "/" ? 0 : path.count))
        try await c.stdout.print(
          (root == "/" ? (suffix.isEmpty ? "/" : suffix) : root + suffix) + "\n")
      }
    default: break
    }
    return 0
  }
}

private func removeTree(_ path: String, recursive: Bool, fs: ShellFiles) async throws {
  var stack = [(path, false)]
  while let (p, visited) = stack.popLast() {
    try Task.checkCancellation()
    let info = try fs.info(p)
    if info.directory && !visited {
      guard recursive else { throw ShellFailure("\(p): is a directory") }
      guard try !fs.isMount(p) else { throw ShellFailure("cannot remove a mount") }
      stack.append((p, true))
      for n in try fs.list(p) { stack.append((join(p, n), false)) }
    } else {
      try fs.remove(p, directory: info.directory)
    }
  }
}
