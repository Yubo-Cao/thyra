import Darwin
import Foundation

enum EditKey: Equatable {
  case insert(String)
  case left, right, home, end, delete, backspace, killEnd, killStart, killWord
  case wordLeft, wordRight, previous, next, complete, clear, interrupt, eof, enter
  case paste(Bool)
}

/// UTF-8 scalars and terminal key sequences may span any number of send calls.
struct KeyDecoder {
  private var escape: [UInt8] = []
  private var utf8: [UInt8] = []
  private var needed = 0
  private var afterCR = false
  private var pasting = false
  mutating func takePrintableRun(_ bytes: inout Data) -> String? {
    guard escape.isEmpty, utf8.isEmpty, let first = bytes.first, (32...126).contains(first) else {
      return nil
    }
    afterCR = false
    let count = bytes.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
      raw.firstIndex(where: { !(32...126).contains($0) }) ?? raw.count
    }
    let text = String(decoding: bytes.prefix(count), as: UTF8.self)
    bytes.removeFirst(count)
    return text
  }

  mutating func feed(_ byte: UInt8) -> [EditKey] {
    if afterCR {
      afterCR = false
      if byte == 10 { return [] }
    }
    if !escape.isEmpty {
      if byte == 27 {
        escape = [27]
        return []
      }
      escape.append(byte)
      if escape.count == 2 && (byte == 91 || byte == 79) { return [] }
      if escape.count > 2 && byte < 64 && escape.count < 32 { return [] }
      let sequence = String(decoding: escape.dropFirst(), as: UTF8.self)
      escape = []
      if sequence == "[201~" {
        pasting = false
        return [.paste(false)]
      }
      if pasting { return [] }
      switch sequence {
      case "[200~":
        pasting = true
        return [.paste(true)]
      case "[A", "OA": return [.previous]
      case "[B", "OB": return [.next]
      case "[C", "OC": return [.right]
      case "[D", "OD": return [.left]
      case "[H", "OH", "[1~": return [.home]
      case "[F", "OF", "[4~": return [.end]
      case "[3~": return [.delete]
      case "b", "[1;3D", "[1;5D": return [.wordLeft]
      case "f", "[1;3C", "[1;5C": return [.wordRight]
      default: return []
      }
    }
    if !utf8.isEmpty {
      if byte & 0xc0 == 0x80 {
        utf8.append(byte)
        if utf8.count < needed { return [] }
        defer { utf8.removeAll(keepingCapacity: true) }
        return [.insert(String(decoding: utf8, as: UTF8.self))]
      }
      utf8 = []
      return [.insert("\u{fffd}")] + feed(byte)
    }
    if byte == 27 {
      escape = [byte]
      return []
    }
    if byte >= 128 {
      needed = byte < 224 ? 2 : byte < 240 ? 3 : 4
      guard byte >= 194, byte < 245 else { return [.insert("\u{fffd}")] }
      utf8 = [byte]
      return []
    }
    if pasting {
      if byte == 13 {
        afterCR = true
        return [.insert("\n")]
      }
      return byte >= 32 && byte != 127 || byte == 10 || byte == 9
        ? [.insert(String(UnicodeScalar(byte)))] : []
    }
    switch byte {
    case 1: return [.home]
    case 3: return [.interrupt]
    case 4: return [.eof]
    case 5: return [.end]
    case 8, 127: return [.backspace]
    case 9: return [.complete]
    case 10, 13:
      afterCR = byte == 13
      return [.enter]
    case 11: return [.killEnd]
    case 12: return [.clear]
    case 14: return [.next]
    case 16: return [.previous]
    case 21: return [.killStart]
    case 23: return [.killWord]
    case 32...126: return [.insert(String(UnicodeScalar(byte)))]
    default: return []
    }
  }
}

struct LineEditor {
  var before = ""
  var after = ""
  private var historyIndex: Int?
  private var draft = ""
  var text: String { before + after }

  mutating func edit(_ key: EditKey, history: [String]) {
    switch key {
    case .insert(let value): before += value
    case .left: if let c = before.popLast() { after.insert(c, at: after.startIndex) }
    case .right: if !after.isEmpty { before.append(after.removeFirst()) }
    case .home:
      after = before + after
      before = ""
    case .end:
      before += after
      after = ""
    case .backspace: _ = before.popLast()
    case .delete: if !after.isEmpty { after.removeFirst() }
    case .killStart: before = ""
    case .killEnd: after = ""
    case .wordLeft, .killWord:
      let tail = before.reversed().prefix(while: \.isWhitespace).count
      let length = before.dropLast(tail).reversed().prefix(while: { !$0.isWhitespace }).count + tail
      if key == .wordLeft { after = before.suffix(length) + after }
      before.removeLast(length)
    case .wordRight:
      let lead = after.prefix(while: \.isWhitespace).count
      let length = after.dropFirst(lead).prefix(while: { !$0.isWhitespace }).count + lead
      before += after.prefix(length)
      after.removeFirst(length)
    case .previous, .next:
      guard !history.isEmpty else { return }
      if historyIndex == nil { draft = text }
      let index = min(
        history.count, max(0, (historyIndex ?? history.count) + (key == .previous ? -1 : 1)))
      before = index == history.count ? draft : history[index]
      after = ""
      historyIndex = index == history.count ? nil : index
    default: break
    }
  }

  /// A horizontal viewport avoids terminal autowrap and stale rows after a resize.
  func render(prompt: String, columns: Int) -> String {
    let width = max(1, min(8192, columns) - 1)
    if after.isEmpty && before.utf8.allSatisfy({ (32...126).contains($0) })
      && prompt.utf8.allSatisfy({ (32...126).contains($0) })
    {
      let line = prompt + before
      let visible = String(decoding: line.utf8.suffix(width), as: UTF8.self)
      return "\r" + visible + "\u{1b}[K"
    }
    let left = printable(prompt + before)
    var leftWidth = 0
    var rightWidth = 0
    let visibleLeft = left.reversed().prefix { c in
      let n = cellWidth(c)
      guard leftWidth + n <= width else { return false }
      leftWidth += n
      return true
    }
    let visibleRight = printable(after).prefix { c in
      let n = cellWidth(c)
      guard leftWidth + rightWidth + n <= width else { return false }
      rightWidth += n
      return true
    }
    return "\r" + String(visibleLeft.reversed()) + visibleRight + "\u{1b}[K"
      + (rightWidth > 0 ? "\u{1b}[\(rightWidth)D" : "")
  }
}

func printable(_ s: String) -> String {
  if s.utf8.allSatisfy({ (32...126).contains($0) }) { return s }
  return String(
    s.unicodeScalars.map {
      $0.value < 32 || (127...159).contains($0.value) ? Character(" ") : Character($0)
    })
}
private func cellWidth(_ c: Character) -> Int {
  c.unicodeScalars.map { scalar in
    if scalar.properties.isEmojiPresentation { return 2 }
    return max(0, Int(wcwidth(wchar_t(scalar.value))))
  }.max() ?? 0
}

func prompt(for state: ShellState) -> String {
  var text = ""
  var escaped = false
  for c in state.vars["PS1"] ?? "$ " {
    if escaped {
      switch c {
      case "u": text += state.vars["USER"] ?? "user"
      case "h", "H": text += "thyra"
      case "w": text += state.cwd == "/" ? "~" : "~" + state.cwd
      case "W": text += state.cwd.split(separator: "/").last.map(String.init) ?? "~"
      case "$": text += "$"
      case "\\": text += "\\"
      default: text += "\\" + String(c)
      }
      escaped = false
    } else if c == "\\" {
      escaped = true
    } else {
      text.append(c)
    }
  }
  return printable(text)
}
