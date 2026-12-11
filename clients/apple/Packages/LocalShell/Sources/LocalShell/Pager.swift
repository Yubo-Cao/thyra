import Foundation

/// Keep a bounded scrollback even when paging a non-seekable pipe.
struct PagerHistory {
  private var lines: ArraySlice<Data> = []
  private var byteCount = 0
  var first: Int { lines.startIndex }
  var end: Int { lines.endIndex }
  mutating func append(_ data: Data) {
    lines.append(data)
    byteCount += data.count
    while lines.count > 1 && (byteCount > 1 << 20 || lines.count > 2048) {
      byteCount -= lines.removeFirst().count
    }
    if lines.startIndex > 4096 { lines = ArraySlice(lines) }
  }
  func page(endingAt end: Int, rows: Int) -> ArraySlice<Data> {
    lines[max(first, end - rows)..<end]
  }
}

func page(_ input: ShellInput, _ c: AppletContext) async throws {
  guard c.stdout.isTerminal else {
    try await input.copy(to: c.stdout)
    return
  }
  var reader = LineReader(input)
  var history = PagerHistory()
  var remaining = max(1, await c.terminalSize().rows - 1)
  while let data = try await reader.next() {
    if remaining == 0 {
      var end = history.end
      await c.setRawMode(true)
      do {
        while remaining == 0 {
          try await c.stdout.print("\u{1b}[7m--More--\u{1b}[0m")
          let key = try await c.terminalInput.read()?.first
          try await c.stdout.print("\r\u{1b}[K")
          let rows = max(1, await c.terminalSize().rows - 1)
          switch key {
          case nil, 4, 113:
            await c.setRawMode(false)
            return
          case 98, 103:  // b and g go back within retained lines.
            end =
              key == 103
              ? min(history.end, history.first + rows)
              : max(min(history.end, history.first + rows), end - rows)
          case 32, 10, 13, 102:
            let step = key == 10 || key == 13 ? 1 : rows
            if end == history.end {
              remaining = step
              continue
            }
            end = min(history.end, end + step)
          default: continue
          }
          try await c.stdout.print("\u{1b}[2J\u{1b}[H")
          for line in history.page(endingAt: end, rows: rows) { try await c.stdout.write(line) }
        }
        await c.setRawMode(false)
      } catch {
        await c.setRawMode(false)
        throw error
      }
    }
    history.append(data)
    try await c.stdout.write(data)
    remaining -= 1
  }
}
