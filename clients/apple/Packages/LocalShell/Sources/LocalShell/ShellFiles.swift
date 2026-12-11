import Darwin
import Foundation

struct ShellFailure: Error, CustomStringConvertible, Sendable {
  let description: String
  let number: Int32?
  init(_ message: String, number: Int32? = nil) {
    description = message
    self.number = number
  }
}

private func checked(_ result: Int32, _ path: String) throws -> Int32 {
  if result == -1 {
    let e = errno
    throw ShellFailure("\(path): \(String(cString: strerror(e)))", number: e)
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

  func list(_ path: String) throws -> [String] {
    let (dir, name) = try parent(path)
    let fd = try checked(
      openat(dir.fileDescriptor, name, O_DIRECTORY | O_NOFOLLOW | O_RDONLY | O_CLOEXEC), path)
    guard let stream = fdopendir(fd) else {
      Darwin.close(fd)
      throw ShellFailure("cannot list \(path)")
    }
    defer { closedir(stream) }
    var names: Set<String> = path == "/" ? Set(grants.keys) : []
    while true {
      errno = 0
      guard let entry = readdir(stream) else {
        if errno != 0 { throw ShellFailure("cannot read directory \(path)") }
        break
      }
      let name = withUnsafeBytes(of: &entry.pointee.d_name) {
        String(decoding: $0.prefix(while: { $0 != 0 }), as: UTF8.self)
      }
      if name != ".", name != ".." { names.insert(name) }
    }
    return names.sorted()
  }

  enum Access { case read, truncate, append, touch, exclusive }

  func file(_ path: String, _ access: Access = .read) throws -> FileHandle {
    let (dir, name) = try parent(path)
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
      throw ShellFailure("\(path): expected regular file")
    }
    if access != .read && st.st_nlink > 1 {
      throw ShellFailure("\(path): refusing to modify multiply linked file")
    }
    if access == .truncate { try handle.truncate(atOffset: 0) }
    if access == .touch { _ = try checked(futimens(fd, nil), path) }
    return handle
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
