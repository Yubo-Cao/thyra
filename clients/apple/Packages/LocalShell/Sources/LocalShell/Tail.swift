import Foundation

/// Find the last N lines by seeking backwards; memory use is independent of line and file size.
func tailFile(_ file: FileHandle, lines: Int, follow: Bool, output: ShellOutput) async throws {
  let end = try file.seekToEnd()
  var cursor = end
  var start = lines == 0 ? end : 0
  var needed = lines
  search: while needed > 0 && cursor > 0 {
    try Task.checkCancellation()
    let count = min(cursor, 32768)
    cursor -= count
    try file.seek(toOffset: cursor)
    guard let data = try file.read(upToCount: Int(count)) else { break }
    for i in data.indices.reversed() where data[i] == 10 {
      let next = cursor + UInt64(i - data.startIndex) + 1
      if next == end { continue }
      needed -= 1
      if needed == 0 {
        start = next
        break search
      }
    }
  }
  try file.seek(toOffset: start)
  let input = ShellInput.file(file)
  repeat {
    try await input.copy(to: output)
    if !follow { return }
    try await Task.sleep(for: .milliseconds(150))
    var info = stat()
    if fstat(file.fileDescriptor, &info) == 0, try file.offset() > UInt64(max(0, info.st_size)) {
      try file.seek(toOffset: 0)
    }
  } while true
}
