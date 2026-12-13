import Foundation
import zlib

/// zlib only borrows the Swift buffers during each synchronous step.
private final class Codec {
  var stream = z_stream()
  let encoding: Bool
  init(encode: Bool, window: Int32) throws {
    encoding = encode
    let code: Int32
    if encode {
      code = deflateInit2_(
        &stream, Z_DEFAULT_COMPRESSION, Z_DEFLATED, window, 8, Z_DEFAULT_STRATEGY,
        ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size))
    } else {
      code = inflateInit2_(&stream, window, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size))
    }
    guard code == Z_OK else { throw ShellFailure("zlib initialization failed (\(code))") }
  }
  deinit { if encoding { deflateEnd(&stream) } else { inflateEnd(&stream) } }
  func step(_ bytes: Data, finish: Bool = false) throws -> (Data, Int, Bool) {
    var output = Data(count: 32768)
    let count = min(bytes.count, 1 << 30)
    let code = bytes.withUnsafeBytes { src in
      output.withUnsafeMutableBytes { dst in
        stream.next_in = UnsafeMutablePointer(mutating: src.bindMemory(to: Bytef.self).baseAddress)
        stream.avail_in = uInt(count)
        stream.next_out = dst.bindMemory(to: Bytef.self).baseAddress
        stream.avail_out = uInt(dst.count)
        defer {
          stream.next_in = nil
          stream.next_out = nil
        }
        return encoding
          ? deflate(&stream, finish ? Z_FINISH : Z_NO_FLUSH) : inflate(&stream, Z_NO_FLUSH)
      }
    }
    guard code == Z_OK || code == Z_STREAM_END || code == Z_BUF_ERROR else {
      throw ShellFailure("invalid compressed stream (\(code))")
    }
    output.removeLast(Int(stream.avail_out))
    let used = count - Int(stream.avail_in)
    guard used > 0 || !output.isEmpty || code == Z_STREAM_END else {
      throw ShellFailure("truncated compressed stream")
    }
    return (output, used, code == Z_STREAM_END)
  }
}

actor Inflater {
  let input: ShellInput
  let window: Int32
  private var codec: Codec
  private var pending = Data()
  private var memberEnd = false, eof = false
  init(_ input: ShellInput, raw: Bool = false) throws {
    self.input = input
    window = raw ? -15 : 31
    codec = try Codec(encode: false, window: window)
  }
  nonisolated var source: ShellInput { ShellInput { try await self.read() } }
  private func read() async throws -> Data? {
    while true {
      try Task.checkCancellation()
      if pending.isEmpty && !eof {
        if let data = try await input.read() { pending = data } else { eof = true }
      }
      if memberEnd {
        if pending.isEmpty && eof { return nil }
        guard window == 31 else { throw ShellFailure("trailing deflate data") }
        memberEnd = false
        codec = try Codec(encode: false, window: window)
      }
      let (out, used, end) = try codec.step(pending)
      pending = pending.dropFirst(used)
      memberEnd = end
      if !out.isEmpty { return out }
    }
  }
}
actor Deflater {
  private let codec: Codec
  let output: ShellOutput
  init(_ output: ShellOutput) throws {
    self.output = output
    codec = try Codec(encode: true, window: 31)
  }
  nonisolated var sink: ShellOutput { ShellOutput { try await self.write($0) } }
  private func write(_ data: Data) async throws {
    var rest = data
    while !rest.isEmpty {
      try Task.checkCancellation()
      let (out, used, _) = try codec.step(rest)
      rest = rest.dropFirst(used)
      if !out.isEmpty { try await output.write(out) }
    }
  }
  func finish() async throws {
    while true {
      let (out, _, done) = try codec.step(Data(), finish: true)
      if !out.isEmpty { try await output.write(out) }
      if done { break }
    }
  }
}

/// Exact-size reads over arbitrarily fragmented input, without reading a whole member.
struct BlockReader {
  let input: ShellInput
  var pending = Data()
  init(_ input: ShellInput) { self.input = input }
  mutating func read(_ size: Int) async throws -> Data {
    var result = Data()
    while result.count < size {
      if pending.isEmpty {
        guard let data = try await input.read() else { throw ShellFailure("truncated archive") }
        pending = data
      }
      let n = min(pending.count, size - result.count)
      result.append(pending.prefix(n))
      pending = pending.dropFirst(n)
    }
    return result
  }
  mutating func copy(_ size: Int, to sink: ShellOutput) async throws {
    var remaining = size
    while remaining > 0 {
      let data = try await read(min(32768, remaining))
      try await sink.write(data)
      remaining -= data.count
    }
  }
}
