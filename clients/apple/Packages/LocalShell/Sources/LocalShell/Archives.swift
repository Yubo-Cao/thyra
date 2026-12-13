import Foundation
import zlib

func archivePath(_ member: String, under directory: String) throws -> String {
  let parts = member.split(separator: "/").filter { $0 != "." }
  guard !member.isEmpty, !member.hasPrefix("/"), !parts.contains(".."), !member.utf8.contains(0)
  else { throw ShellFailure("unsafe archive member: \(printable(member))") }
  return parts.reduce(directory) { join($0, String($1)) }
}
func makeParents(_ path: String, files: ShellFiles) throws {
  var dir = "/"
  for part in path.split(separator: "/") {
    dir = join(dir, String(part))
    if (try? files.info(dir).directory) != true { try files.mkdir(dir) }
  }
}

struct TarHeader {
  enum Kind: UInt8 {
    case file = 48
    case directory = 53
    case pax = 120
    case globalPax = 103
    case longName = 76
  }
  let name: String, size: Int, mode: mode_t, kind: Kind
  var directory: Bool { kind == .directory }
  static func encode(name: String, info: FileInfo) throws -> Data {
    var bytes = [UInt8](repeating: 0, count: 512)
    func put(_ text: String, _ offset: Int, _ width: Int) throws {
      let data = Array(text.utf8)
      guard data.count <= width else { throw ShellFailure("tar field too long: \(name)") }
      bytes.replaceSubrange(offset..<(offset + data.count), with: data)
    }
    func number(_ value: Int64, _ offset: Int, _ width: Int) throws {
      let digits = String(max(0, value), radix: 8)
      try put(
        String(repeating: "0", count: max(0, width - 1 - digits.count)) + digits + "\0", offset,
        width)
    }
    var base = name
    var prefix = ""
    if name.utf8.count > 100 {
      guard
        let slash = name.indices.reversed().first(where: {
          name[$0] == "/" && name[..<$0].utf8.count <= 155
            && name[name.index(after: $0)...].utf8.count <= 100
        })
      else { throw ShellFailure("pathname exceeds ustar limits: \(name)") }
      base = String(name[name.index(after: slash)...])
      prefix = String(name[..<slash])
    }
    try put(base, 0, 100)
    try put(prefix, 345, 155)
    try number(Int64(info.raw.st_mode & 0o777), 100, 8)
    try number(0, 108, 8)
    try number(0, 116, 8)
    try number(info.directory ? 0 : info.size, 124, 12)
    try number(Int64(info.raw.st_mtimespec.tv_sec), 136, 12)
    try put("        ", 148, 8)
    bytes[156] = info.directory ? 53 : 48
    try put("ustar\0", 257, 6)
    try put("00", 263, 2)
    let sum = bytes.reduce(0) { $0 + Int64($1) }
    try number(sum, 148, 7)
    bytes[155] = 32
    return Data(bytes)
  }
  init(_ header: Data) throws {
    guard header.count == 512 else { throw ShellFailure("invalid tar header length") }
    let bytes = Array(header)
    func text(_ offset: Int, _ width: Int) throws -> String {
      let data = bytes[offset..<(offset + width)].prefix(while: { $0 != 0 })
      guard let text = String(bytes: data, encoding: .utf8) else {
        throw ShellFailure("invalid UTF-8 tar field")
      }
      return text
    }
    func octal(_ offset: Int, _ width: Int) throws -> Int {
      guard let v = try Int(text(offset, width).trimmingCharacters(in: .whitespaces), radix: 8),
        v >= 0
      else { throw ShellFailure("invalid tar number") }
      return v
    }
    let sum = bytes.enumerated().reduce(0) {
      $0 + ((148..<156).contains($1.offset) ? 32 : Int($1.element))
    }
    guard sum == (try octal(148, 8)) else { throw ShellFailure("tar header checksum mismatch") }
    let base = try text(0, 100)
    let prefix = bytes[257..<263].elementsEqual("ustar\0".utf8) ? try text(345, 155) : ""
    name = prefix.isEmpty ? base : prefix + "/" + base
    size = try octal(124, 12)
    mode = try mode_t(octal(100, 8) & 0o777)
    guard let type = Kind(rawValue: bytes[156] == 0 ? 48 : bytes[156]),
      type != .directory || size == 0
    else {
      throw ShellFailure("unsupported tar entry type for \(name)")
    }
    kind = type
  }
}

/// PAX records carry their own byte length, so names may include spaces and newlines.
func paxFields(_ data: Data) throws -> [String: String] {
  var fields: [String: String] = [:]
  var rest = data[...]
  while !rest.isEmpty {
    guard let space = rest.firstIndex(of: 32),
      let count = Int(String(decoding: rest[..<space], as: UTF8.self)),
      count > rest.distance(from: rest.startIndex, to: space) + 3, count <= rest.count
    else {
      throw ShellFailure("invalid PAX record length")
    }
    let record = rest.prefix(count)
    guard record.last == 10, let equals = record.suffix(from: space + 1).firstIndex(of: 61),
      equals > space + 1,
      let key = String(data: record[(space + 1)..<equals], encoding: .utf8)
    else {
      throw ShellFailure("invalid PAX record")
    }
    if key == "path" || key == "size" {
      guard let value = String(data: record[(equals + 1)..<(record.endIndex - 1)], encoding: .utf8)
      else { throw ShellFailure("invalid PAX value") }
      fields[key] = value
    } else if key.hasPrefix("GNU.sparse") {
      throw ShellFailure("sparse tar members are unsupported")
    }
    rest = rest.dropFirst(count)
  }
  return fields
}

func registerArchives(_ registry: inout AppletRegistry) {
  registry.group([
    "tar -c|x|t[zvf] [archive] [-C directory] [path ...]", "gzip [-cdf] [file ...]",
    "gunzip [-cf] [file ...]", "unzip [-l] [-d directory] archive",
  ]) { name, args, c in
    if name == "tar" {
      try await tar(args, c)
      return 0
    }
    if name == "unzip" {
      try await unzip(args, c)
      return 0
    }
    let o = try Options(args, flags: "cdf")
    let decode = name == "gunzip" || o.flags.contains("d")
    for file in o.args.isEmpty ? ["-"] : o.args {
      let input = try c.input(file)
      func transform(_ output: ShellOutput) async throws {
        if decode {
          try await Inflater(input).source.copy(to: output)
        } else {
          let encoder = try Deflater(output)
          try await input.copy(to: encoder.sink)
          try await encoder.finish()
        }
      }
      if file == "-" || o.flags.contains("c") {
        try await transform(c.stdout)
        continue
      }
      if decode && !file.hasSuffix(".gz") { throw ShellFailure("expected .gz suffix") }
      let src = try c.path(file)
      let dst = try c.path(decode ? String(file.dropLast(3)) : file + ".gz")
      if !o.flags.contains("f"), (try? c.files.info(dst)) != nil {
        throw ShellFailure("\(dst) already exists")
      }
      try await atomicWrite(dst, files: c.files, body: transform)
      try c.files.remove(src, directory: false)
    }
    return 0
  }
}

private func tar(_ args: [String], _ c: AppletContext) async throws {
  var args = args
  if let first = args.first, !first.hasPrefix("-") { args[0] = "-" + first }
  let o = try Options(args, flags: "cxtzv", values: "fC")
  let modes = o.flags.intersection(Set("cxt"))
  guard modes.count == 1 else { throw ShellFailure("specify exactly one of c, x or t") }
  let file = o.values["f"] ?? "-"
  let base = try c.path(o.values["C"] ?? ".")
  if modes.contains("c") {
    try requireArgs(o.args, 1, usage: "tar -cf archive paths ...")
    func create(_ stream: ShellOutput, skipping skip: Set<String>) async throws {
      let gzip = try o.flags.contains("z") ? Deflater(stream) : nil
      let sink = gzip?.sink ?? stream
      for arg in o.args {
        let root = try c.files.path(arg, from: base)
        let member = arg.split(separator: "/").filter { $0 != "." }.joined(separator: "/")
        _ = try archivePath(member.isEmpty ? "." : member, under: "/")
        try await walk(root, files: c.files) { path, info, _ in
          if skip.contains(info.identity) { return }
          guard info.regular || info.directory else {
            throw ShellFailure("unsupported file type: \(path)")
          }
          let suffix = path.dropFirst(root.count).drop(while: { $0 == "/" })
          let name = [member, String(suffix)].filter { !$0.isEmpty }.joined(separator: "/")
          try await sink.write(TarHeader.encode(name: name.isEmpty ? "." : name, info: info))
          if o.flags.contains("v") { try await c.stderr.print(path + "\n") }
          if info.regular {
            var reader = try BlockReader(.file(c.files.file(path)))
            try await reader.copy(Int(info.size), to: sink)
            try await sink.write(Data(count: (512 - Int(info.size % 512)) % 512))
          }
        }
      }
      try await sink.write(Data(count: 1024))
      try await gzip?.finish()
    }
    if file == "-" {
      try await create(c.stdout, skipping: [])
    } else {
      let dest = try c.path(file)
      let tmp = join(
        (dest as NSString).deletingLastPathComponent, ".thyra-tar-\(UUID().uuidString)")
      let handle = try c.files.file(tmp, .exclusive)
      defer { try? c.files.remove(tmp, directory: false) }
      let skip = Set(
        [try c.files.info(tmp).identity, try? c.files.info(dest).identity].compactMap { $0 })
      try await create(.file(handle), skipping: skip)
      try handle.close()
      try c.files.rename(tmp, dest)
    }
  } else {
    let stream = try c.input(file)
    var reader = try BlockReader(o.flags.contains("z") ? Inflater(stream).source : stream)
    let discard = ShellOutput { _ in }
    var global: [String: String] = [:]
    var local: [String: String] = [:]
    while true {
      let header = try await reader.read(512)
      if header.allSatisfy({ $0 == 0 }) {
        guard try await reader.read(512).allSatisfy({ $0 == 0 }) else {
          throw ShellFailure("invalid tar terminator")
        }
        // Consume the gzip trailer so CRC/truncation errors reach the caller.
        if o.flags.contains("z") { try await reader.input.copy(to: discard) }
        break
      }
      let h = try TarHeader(header)
      switch h.kind {
      case .pax, .globalPax, .longName:
        guard h.size <= 1 << 20 else { throw ShellFailure("tar metadata exceeds 1 MiB") }
        let payload = try await reader.read(h.size)
        if h.kind == .longName {
          guard let name = String(data: payload.prefix(while: { $0 != 0 }), encoding: .utf8) else {
            throw ShellFailure("invalid GNU long name")
          }
          local["path"] = name
        } else if h.kind == .pax {
          try local.merge(paxFields(payload)) { _, new in new }
        } else {
          try global.merge(paxFields(payload)) { _, new in new }
        }
        _ = try await reader.read((512 - h.size % 512) % 512)
        continue
      case .file, .directory: break
      }
      let fields = global.merging(local) { _, value in value }
      local.removeAll()
      let name = fields["path"] ?? h.name
      let length = try fields["size"].map { try integer($0) } ?? h.size
      guard !h.directory || length == 0 else { throw ShellFailure("invalid directory size") }
      let path = try archivePath(name, under: base)
      let wanted =
        o.args.isEmpty || o.args.contains(where: { name == $0 || name.hasPrefix($0 + "/") })
      if wanted && (modes.contains("t") || o.flags.contains("v")) {
        try await c.stdout.print(name + "\n")
      }
      if wanted && modes.contains("x") {
        if h.directory {
          try makeParents(path, files: c.files)
        } else {
          try makeParents((path as NSString).deletingLastPathComponent, files: c.files)
          try await atomicWrite(path, files: c.files, mode: h.mode) {
            try await reader.copy(length, to: $0)
          }
        }
      } else {
        try await reader.copy(length, to: discard)
      }
      _ = try await reader.read((512 - length % 512) % 512)
    }
  }
}

/// A bounded slice of a seekable ZIP file. The central directory supplies sizes even for entries
/// written with a trailing data descriptor.
private actor ZipMember {
  let handle: FileHandle
  var remaining: Int
  init(_ handle: FileHandle, length: Int) {
    self.handle = handle
    remaining = length
  }
  func read() throws -> Data? {
    if remaining == 0 { return nil }
    guard let data = try handle.read(upToCount: min(32768, remaining)), !data.isEmpty else {
      throw ShellFailure("truncated zip member")
    }
    remaining -= data.count
    return data
  }
}

private func unzip(_ args: [String], _ c: AppletContext) async throws {
  let o = try Options(args, flags: "l", values: "d")
  try requireArgs(o.args, 1, 1, usage: "unzip [-l] [-d directory] archive")
  let path = try c.path(o.args[0])
  let file = try c.files.file(path)
  let size = try file.seekToEnd()
  let root = try c.path(o.values["d"] ?? ".")
  func read(_ n: Int) throws -> [UInt8] {
    if n == 0 { return [] }
    guard let data = try file.read(upToCount: n), data.count == n else {
      throw ShellFailure("truncated zip file")
    }
    return Array(data)
  }
  func u16(_ bytes: [UInt8], _ i: Int) -> Int { Int(bytes[i]) | Int(bytes[i + 1]) << 8 }
  func u32(_ bytes: [UInt8], _ i: Int) -> Int { u16(bytes, i) | u16(bytes, i + 2) << 16 }
  let n = Int(min(65557, size))
  guard n >= 22 else { throw ShellFailure("missing ZIP directory") }
  try file.seek(toOffset: size - UInt64(n))
  let tail = try read(n)
  guard
    let end = stride(from: n - 22, through: 0, by: -1).first(where: {
      u32(tail, $0) == 0x0605_4b50 && $0 + 22 + u16(tail, $0 + 20) == n
    }), u32(tail, end + 4) == 0, u16(tail, end + 8) == u16(tail, end + 10)
  else { throw ShellFailure("expected a single-volume ZIP directory") }
  var offset = UInt64(u32(tail, end + 16))
  for _ in 0..<u16(tail, end + 10) {
    try Task.checkCancellation()
    try file.seek(toOffset: offset)
    let entry = try read(46)
    guard u32(entry, 0) == 0x0201_4b50 else { throw ShellFailure("invalid ZIP directory record") }
    let compressed = u32(entry, 20)
    let raw = u32(entry, 24)
    let method = u16(entry, 10)
    let length = u16(entry, 28)
    let attrs = u32(entry, 38) >> 16
    guard let name = try String(bytes: read(length), encoding: .utf8) else {
      throw ShellFailure("expected UTF-8 ZIP filename")
    }
    offset += UInt64(46 + length + u16(entry, 30) + u16(entry, 32))
    let dest = try archivePath(name, under: root)
    if o.flags.contains("l") {
      try await c.stdout.print("\(raw)\t\(name)\n")
      continue
    }
    guard u16(entry, 8) & 1 == 0, [0, 8].contains(method),
      [0, S_IFDIR, S_IFREG].contains(UInt16(attrs) & S_IFMT)
    else { throw ShellFailure("unsupported ZIP member \(name)") }
    if name.hasSuffix("/") {
      try makeParents(dest, files: c.files)
      continue
    }
    try file.seek(toOffset: UInt64(u32(entry, 42)))
    let local = try read(30)
    guard u32(local, 0) == 0x0403_4b50, u16(local, 8) == method else {
      throw ShellFailure("invalid local ZIP header")
    }
    let start = try file.offset() + UInt64(u16(local, 26) + u16(local, 28))
    try file.seek(toOffset: start)
    let slice = ZipMember(file, length: compressed)
    let input = ShellInput { try await slice.read() }
    let source = try method == 8 ? Inflater(input, raw: true).source : input
    try makeParents((dest as NSString).deletingLastPathComponent, files: c.files)
    try await atomicWrite(dest, files: c.files) { output in
      var total = 0
      var crc: uLong = 0
      while let data = try await source.read() {
        total += data.count
        guard total <= raw else { throw ShellFailure("ZIP member exceeds directory size") }
        crc = data.withUnsafeBytes {
          crc32(crc, $0.bindMemory(to: Bytef.self).baseAddress, uInt(data.count))
        }
        try await output.write(data)
      }
      guard total == raw, crc == u32(entry, 16) else {
        throw ShellFailure("ZIP checksum or size mismatch")
      }
    }
  }
}
