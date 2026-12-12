import Foundation
import Synchronization

/// History is optional. Serialize appends with corruption repair across open shell windows.
enum ShellHistory {
  private static let lock = Mutex(())
  private static let path = "/.thyra_history"
  private static let window = 256 * 1024
  private static let prefix = "#thyra:"

  static func load(_ files: ShellFiles) -> [String] {
    lock.withLock { _ in
      guard let file = try? files.file(path), let end = try? file.seekToEnd() else { return [] }
      let partial = end > window
      do {
        try file.seek(toOffset: partial ? end - UInt64(window) : 0)
        let data = try file.read(upToCount: window) ?? Data()
        let records = partial ? data.drop(while: { $0 != 10 }).dropFirst() : data[...]
        if data.isEmpty || data.last == 10, let entries = decode(records) { return entries }
        // Only malformed contents trigger repair. Read failures may be transient.
        _ = try? files.file(path, .truncate)
      } catch {}
      return []
    }
  }

  static func decode(_ data: Data) -> [String]? {
    guard data.isEmpty || data.last == 10 else { return nil }
    var entries: [String] = []
    for record in data.split(separator: UInt8(10)).suffix(1000) {
      let bytes = record.last == 13 ? record.dropLast() : record
      guard !bytes.contains(0), let line = String(data: bytes, encoding: .utf8) else { return nil }
      if line.hasPrefix(prefix) {
        guard let bytes = Data(base64Encoded: String(line.dropFirst(prefix.count))),
          !bytes.isEmpty, let command = String(data: bytes, encoding: .utf8), !bytes.contains(0)
        else { return nil }
        entries.append(command)
      } else {
        entries.append(String(line))
      }
    }
    return entries
  }

  static func append(_ command: String, to files: ShellFiles) {
    let record =
      command.utf8.contains(10) || command.utf8.contains(13) || command.hasPrefix(prefix)
      ? prefix + Data(command.utf8).base64EncodedString() : command
    lock.withLock { _ in
      try? files.file(path, .append).write(contentsOf: Data((record + "\n").utf8))
    }
  }
}
