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
/// Stream descendants in filesystem order. Keep only pending subdirectories, not
/// every path in the tree or one open descriptor per level of nesting.
func descendants(
  of root: String, files: ShellFiles, maxDepth: Int = .max,
  visit: (ShellDirectory.Entry) async throws -> Void
) async throws {
  guard maxDepth > 0 else { return }
  var pending = [(root, 1)]
  while let (path, depth) = pending.popLast() {
    let directory = try files.directory(path)
    while let entry = try directory.next() {
      try await visit(entry)
      if entry.isDirectory && depth < maxDepth { pending.append((entry.path, depth + 1)) }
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
      let long = o.flags.contains("l")
      let recursive = o.flags.contains("R")
      let all = o.flags.contains("a")
      var lastDate: (time_t, String)?
      func entry(_ name: String, _ info: FileInfo?) async throws {
        var line = ""
        if long, let info {
          let size = o.flags.contains("h") ? humanSize(info.size) : "\(info.size)"
          let seconds = info.raw.st_mtimespec.tv_sec
          if lastDate?.0 != seconds {
            lastDate = (seconds, Date(timeIntervalSince1970: Double(seconds)).ISO8601Format())
          }
          line =
            "\(modeString(info)) \(info.raw.st_nlink) \(info.raw.st_uid) \(info.raw.st_gid) \(size) \(lastDate?.1 ?? "") "
        }
        try await c.stdout.print(line + printable(name) + "\n")
      }
      for arg in o.args.isEmpty ? ["."] : o.args {
        let root = try c.path(arg)
        let info = try fs.info(root)
        if !info.directory {
          try await entry(arg, info)
          continue
        }
        var stack = [root]
        while let dir = stack.popLast() {
          try Task.checkCancellation()
          if o.args.count > 1 || recursive {
            try await c.stdout.print((first ? "" : "\n") + printable(dir) + ":\n")
            first = false
          }
          let directory = try fs.directory(dir)
          var entries: [ShellDirectory.Entry] = []
          while let item = try directory.next() {
            if all || !item.name.hasPrefix(".") { entries.append(item) }
          }
          entries.sort { $0.name < $1.name }
          if all {
            try await entry(".", long ? fs.info(dir) : nil)
            try await entry("..", long ? fs.info(dir == "/" ? "/" : fs.path("..", from: dir)) : nil)
          }
          for item in entries { try await entry(item.name, long ? item.info(fs) : nil) }
          if recursive {
            for item in entries.reversed() where item.isDirectory { stack.append(item.path) }
          }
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
      let info = try fs.info(path)
      func wanted(_ name: String, directory: Bool, regular: Bool) -> Bool {
        (pattern.map { matches($0, name) } ?? true)
          && (type == nil || type == (directory ? "d" : regular ? "f" : "l"))
      }
      if wanted(
        (path as NSString).lastPathComponent, directory: info.directory, regular: info.regular)
      {
        try await c.stdout.print(root + "\n")
      }
      if info.directory {
        let offset = path == "/" ? 0 : path.count
        try await descendants(of: path, files: fs, maxDepth: depth) { item in
          guard wanted(item.name, directory: item.isDirectory, regular: item.isRegular) else {
            return
          }
          let suffix = item.path.dropFirst(offset)
          try await c.stdout.print((root == "/" ? "" : root) + suffix + "\n")
        }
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
