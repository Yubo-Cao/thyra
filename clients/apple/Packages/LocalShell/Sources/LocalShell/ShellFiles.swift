import Darwin
import Foundation

private func checked(_ result: Int32, _ path: String) throws -> Int32 {
  if result == -1 {
    let e = errno
    throw ShellFailure(errno: e, path: path)
  }
  return result
}

struct FileInfo: Sendable {
  let raw: stat
  var directory: Bool { raw.st_mode & S_IFMT == S_IFDIR }
  var regular: Bool { raw.st_mode & S_IFMT == S_IFREG }
  var size: Int64 { raw.st_size }
  var identity: String { "\(raw.st_dev):\(raw.st_ino)" }
}

private final class Mount: Sendable {
  let url: URL
  let handle: FileHandle
  let scoped: Bool

  init(_ url: URL, scoped: Bool) throws {
    guard url.isFileURL else { throw ShellFailure("mount requires a file URL") }
    self.url = url
    self.scoped = scoped && url.startAccessingSecurityScopedResource()
    do {
      handle = try FileHandle(
        fileDescriptor: checked(open(url.path, O_DIRECTORY | O_RDONLY | O_CLOEXEC), url.path),
        closeOnDealloc: true)
    } catch {
      if self.scoped { url.stopAccessingSecurityScopedResource() }
      throw error
    }
  }

  deinit { if scoped { url.stopAccessingSecurityScopedResource() } }
}

/// Absolute paths are relative to Documents. Each grant adds a named top-level mount.
/// Every lookup below a mount uses a pinned directory descriptor and disallows symlink traversal.
struct ShellFiles: Sendable {
  private let home: Mount
  private let grants: [String: Mount]

  init(home: URL, grants: [String: URL] = [:]) throws {
    self.home = try Mount(home, scoped: false)
    var mounts: [String: Mount] = [:]
    for (name, url) in grants {
      guard !name.isEmpty, name != ".", name != "..", !name.contains("/"), !name.utf8.contains(0)
      else { throw ShellFailure("invalid mount name") }
      mounts[name] = try Mount(url, scoped: true)
    }
    self.grants = mounts
  }

  func path(_ value: String, from cwd: String) throws -> String {
    guard !value.isEmpty, !value.utf8.contains(0) else {
      throw ShellFailure("invalid empty path or NUL")
    }
    var parts = value.hasPrefix("/") ? [] : cwd.split(separator: "/")
    for part in value.split(separator: "/") {
      if part == "." { continue }
      if part == ".." {
        guard !parts.isEmpty else { throw ShellFailure("\(value): outside shell root") }
        parts.removeLast()
      } else {
        parts.append(part)
      }
    }
    return "/" + parts.joined(separator: "/")
  }

  private func location(_ path: String) throws -> (Mount, [String]) {
    let canonical = try self.path(path, from: "/")
    let parts = canonical.split(separator: "/").map(String.init)
    if let first = parts.first, let grant = grants[first] {
      return (grant, Array(parts.dropFirst()))
    }
    return (home, parts)
  }

  private func parent(_ path: String) throws -> (FileHandle, String) {
    let (mount, parts) = try location(path)
    var folder = mount.handle
    for part in parts.dropLast() {
      let fd = try checked(
        openat(folder.fileDescriptor, part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC), path)
      folder = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    }
    return (folder, parts.last ?? ".")
  }

  func info(_ path: String) throws -> FileInfo {
    let (dir, name) = try parent(path)
    var st = stat()
    _ = try checked(fstatat(dir.fileDescriptor, name, &st, AT_SYMLINK_NOFOLLOW), path)
    return FileInfo(raw: st)
  }

  func directory(_ path: String) throws -> ShellDirectory {
    let (dir, name) = try parent(path)
    let fd = try checked(
      openat(dir.fileDescriptor, name, O_DIRECTORY | O_NOFOLLOW | O_RDONLY | O_CLOEXEC), path)
    return try ShellDirectory(fd: fd, path: path, mounts: path == "/" ? Set(grants.keys) : [])
  }

  func list(_ path: String) throws -> [String] {
    let dir = try directory(path)
    var names: [String] = []
    while let entry = try dir.next() { names.append(entry.name) }
    return names.sorted()
  }

  enum Access { case read, truncate, append, touch, exclusive }

  func file(_ path: String, _ access: Access = .read) throws -> FileHandle {
    let (dir, name) = try parent(path)
    return try Self.openFile(dir, name: name, path: path, access: access).handle
  }

  fileprivate static func openFile(
    _ dir: FileHandle, name: String, path: String, access: Access
  ) throws -> (handle: FileHandle, size: Int64) {
    var flags = O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC
    switch access {
    case .read: flags |= O_RDONLY
    case .exclusive: flags |= O_WRONLY | O_CREAT | O_EXCL
    case .truncate, .touch: flags |= O_WRONLY | O_CREAT
    case .append: flags |= O_WRONLY | O_CREAT | O_APPEND
    }
    let fd = try checked(openat(dir.fileDescriptor, name, flags, mode_t(0o644)), path)
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    var st = stat()
    _ = try checked(fstat(fd, &st), path)
    guard st.st_mode & S_IFMT == S_IFREG else {
      throw ShellFailure(errno: st.st_mode & S_IFMT == S_IFDIR ? EISDIR : EINVAL, path: path)
    }
    if access != .read && st.st_nlink > 1 {
      throw ShellFailure("\(path): refusing to modify multiply linked file")
    }
    if access == .truncate { try handle.truncate(atOffset: 0) }
    if access == .touch { _ = try checked(futimens(fd, nil), path) }
    return (handle, st.st_size)
  }

  func mkdir(_ path: String) throws {
    let (dir, name) = try parent(path)
    _ = try checked(mkdirat(dir.fileDescriptor, name, 0o755), path)
  }

  func remove(_ path: String, directory: Bool) throws {
    let (dir, name) = try parent(path)
    guard name != "." else { throw ShellFailure("cannot remove a mount") }
    _ = try checked(unlinkat(dir.fileDescriptor, name, directory ? AT_REMOVEDIR : 0), path)
  }

  func rename(_ src: String, _ dst: String) throws {
    let (a, old) = try parent(src)
    let (b, new) = try parent(dst)
    guard old != ".", new != "." else { throw ShellFailure("cannot rename a mount") }
    _ = try checked(renameat(a.fileDescriptor, old, b.fileDescriptor, new), src)
  }

  func isMount(_ path: String) throws -> Bool { try location(path).1.isEmpty }

  func hostURL(_ path: String) throws -> URL {
    let info = try info(path)
    guard info.directory || info.regular else {
      throw ShellFailure("\(path): unsupported file type")
    }
    let (mount, parts) = try location(path)
    return parts.reduce(mount.url) { $0.appendingPathComponent($1) }
  }

  func capacity(_ path: String) throws -> statfs {
    let (dir, _) = try parent(path)
    var stats = statfs()
    _ = try checked(fstatfs(dir.fileDescriptor, &stats), path)
    return stats
  }
}

func join(_ dir: String, _ name: String) -> String { dir == "/" ? "/" + name : dir + "/" + name }
func matches(_ pattern: String, _ name: String) -> Bool { fnmatch(pattern, name, 0) == 0 }

/// One open directory per enumeration. Entries retain their pinned parent so stat and
/// open need no additional path walks. Never trust d_type for access checks.
final class ShellDirectory {
  struct Entry: Sendable {
    let name: String
    let type: UInt8
    fileprivate let parent: FileHandle?
    fileprivate let directory: String
    var path: String { join(directory, name) }
    var isDirectory: Bool { type == DT_DIR }
    var isRegular: Bool { type == DT_REG }

    func info(_ files: ShellFiles) throws -> FileInfo {
      guard let parent else { return try files.info(path) }
      var st = stat()
      if fstatat(parent.fileDescriptor, name, &st, AT_SYMLINK_NOFOLLOW) != 0 {
        throw ShellFailure(errno: errno, path: path)
      }
      return FileInfo(raw: st)
    }

    func lines() throws -> LineReader {
      guard let parent else { throw ShellFailure(errno: EISDIR, path: path) }
      let (handle, size) = try ShellFiles.openFile(parent, name: name, path: path, access: .read)
      // The open descriptor was already statted. Read small files once, without a
      // second 128 KiB allocation and read just to discover EOF.
      if size > 0 && size <= 64 * 1024 {
        let bytes = try handle.read(upToCount: Int(size)) ?? Data()
        if bytes.count == size { return LineReader(.empty, initial: bytes) }
        return LineReader(.file(handle), initial: bytes)
      }
      return LineReader(.file(handle))
    }
  }

  private let handle: FileHandle
  private let stream: UnsafeMutablePointer<DIR>
  private let path: String
  private let mounts: Set<String>
  private var virtual: Set<String>.Iterator

  fileprivate init(fd: Int32, path: String, mounts: Set<String>) throws {
    handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    let copy = try checked(fcntl(fd, F_DUPFD_CLOEXEC, 0), path)
    guard let stream = fdopendir(copy) else {
      let code = errno
      Darwin.close(copy)
      throw ShellFailure(errno: code, path: path)
    }
    self.stream = stream
    self.path = path
    self.mounts = mounts
    virtual = mounts.makeIterator()
  }

  deinit { closedir(stream) }

  func next() throws -> Entry? {
    try Task.checkCancellation()
    if let name = virtual.next() {
      return Entry(name: name, type: UInt8(DT_DIR), parent: nil, directory: path)
    }
    while true {
      errno = 0
      guard let item = readdir(stream) else {
        if errno != 0 { throw ShellFailure(errno: errno, path: path) }
        return nil
      }
      let length = Int(item.pointee.d_namlen)
      let name = withUnsafeBytes(of: &item.pointee.d_name) {
        String(decoding: $0.prefix(length), as: UTF8.self)
      }
      if name == "." || name == ".." || mounts.contains(name) { continue }
      var type = item.pointee.d_type
      if type == DT_UNKNOWN {
        var st = stat()
        if fstatat(handle.fileDescriptor, name, &st, AT_SYMLINK_NOFOLLOW) != 0 {
          throw ShellFailure(errno: errno, path: join(path, name))
        }
        type = UInt8((st.st_mode & S_IFMT) >> 12)
      }
      return Entry(name: name, type: type, parent: handle, directory: path)
    }
  }
}
