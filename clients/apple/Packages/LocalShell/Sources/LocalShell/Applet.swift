import Darwin
import Foundation
import SessionKit

/// Pull-based byte input. An empty file or a closed pipe returns nil.
public struct ShellInput: Sendable {
  public let read: @Sendable () async throws -> Data?
  public init(read: @escaping @Sendable () async throws -> Data?) { self.read = read }
  static let empty = ShellInput { nil }

  static func file(_ handle: FileHandle) -> Self {
    Self {
      try Task.checkCancellation()
      return try handle.read(upToCount: 128 * 1024)
    }
  }

  func copy(to output: ShellOutput) async throws {
    while let chunk = try await read() {
      try Task.checkCancellation()
      try await output.write(chunk)
    }
  }

  func collect(limit: Int = 16 << 20) async throws -> Data {
    var result = Data()
    while let chunk = try await read() {
      try Task.checkCancellation()
      guard chunk.count <= limit - result.count else {
        throw ShellFailure("input exceeds \(limit) byte limit")
      }
      result.append(chunk)
    }
    return result
  }
}

public struct ShellOutput: Sendable {
  public let write: @Sendable (Data) async throws -> Void
  public let isTerminal: Bool
  public init(isTerminal: Bool = false, write: @escaping @Sendable (Data) async throws -> Void) {
    self.isTerminal = isTerminal
    self.write = write
  }
  public func print(_ string: String) async throws { try await write(Data(string.utf8)) }
  static func file(_ handle: FileHandle) -> Self {
    Self {
      try Task.checkCancellation()
      try handle.write(contentsOf: $0)
    }
  }
}

/// One reader and one writer rendezvous on each chunk. Closing either end wakes the peer.
actor BytePipe {
  private struct WaitingWrite {
    let data: Data
    let done: CheckedContinuation<Void, any Error>
  }
  private var readers: [CheckedContinuation<Data?, Never>] = []
  private var writes: [WaitingWrite] = []
  private var closed = false
  nonisolated var input: ShellInput { ShellInput { await self.take() } }
  nonisolated var output: ShellOutput { ShellOutput { try await self.put($0) } }

  private func take() async -> Data? {
    await withTaskCancellationHandler {
      if Task.isCancelled { return nil }
      if !writes.isEmpty {
        let next = writes.removeFirst()
        next.done.resume()
        return next.data
      }
      if closed { return nil }
      return await withCheckedContinuation { readers.append($0) }
    } onCancel: {
      Task { await self.close() }
    }
  }

  private func put(_ data: Data) async throws {
    try await withTaskCancellationHandler {
      try Task.checkCancellation()
      guard !closed else { throw BrokenPipe() }
      if !readers.isEmpty {
        readers.removeFirst().resume(returning: data)
        return
      }
      try await withCheckedThrowingContinuation {
        writes.append(WaitingWrite(data: data, done: $0))
      }
    } onCancel: {
      Task { await self.close() }
    }
  }

  func close() {
    closed = true
    for reader in readers { reader.resume(returning: nil) }
    readers.removeAll()
    for write in writes { write.done.resume(throwing: BrokenPipe()) }
    writes.removeAll()
  }
}
struct BrokenPipe: Error {}

struct LineReader {
  let input: ShellInput
  private var buffer = Data()
  private var offset = 0
  private var eof = false
  init(_ input: ShellInput, initial: Data = Data()) {
    self.input = input
    buffer = initial
    offset = initial.startIndex
  }

  /// Includes the newline, preserving unterminated last lines for byte-oriented filters.
  mutating func next() async throws -> Data? {
    var line = Data()
    while true {
      try Task.checkCancellation()
      if offset < buffer.endIndex {
        let tail = buffer[offset...]
        let newline = tail.withUnsafeBytes { bytes -> Int? in
          guard let start = bytes.baseAddress, let match = memchr(start, 10, bytes.count) else {
            return nil
          }
          return offset + start.distance(to: match)
        }
        let end = newline.map { $0 + 1 } ?? buffer.endIndex
        guard end - offset <= (64 << 20) - line.count else {
          throw ShellFailure("line exceeds 64 MiB")
        }
        line.append(buffer[offset..<end])
        offset = end
        if newline != nil { return line }
      }
      if eof { return line.isEmpty ? nil : line }
      if let data = try await input.read() {
        buffer = data
        offset = data.startIndex
      } else {
        eof = true
      }
    }
  }
}
func lineText(_ bytes: Data) -> String {
  String(decoding: bytes.last == 10 ? bytes.dropLast() : bytes[...], as: UTF8.self)
}

public protocol Applet: Sendable {
  var name: String { get }
  var usage: String { get }
  func run(_ arguments: [String], in context: AppletContext) async throws -> Int
}

struct Command: Applet {
  let name: String
  let usage: String
  let implementation: @Sendable ([String], AppletContext) async throws -> Int
  func run(_ arguments: [String], in context: AppletContext) async throws -> Int {
    try await implementation(arguments, context)
  }
}

public struct AppletRegistry: Sendable {
  private var entries: [String: any Applet] = [:]
  public init() {}
  public mutating func register(_ applet: any Applet) { entries[applet.name] = applet }
  public subscript(_ name: String) -> (any Applet)? { entries[name] }
  public var names: [String] { entries.keys.sorted() }
  mutating func group(
    _ usages: [String],
    _ run: @escaping @Sendable (String, [String], AppletContext) async throws -> Int
  ) {
    for usage in usages {
      let name = String(usage.prefix(while: { !$0.isWhitespace }))
      register(Command(name: name, usage: usage) { try await run(name, $0, $1) })
    }
  }
  public static var standard: Self {
    var result = Self()
    registerUtilities(&result)
    registerFiles(&result)
    registerFilters(&result)
    registerEditors(&result)
    registerTransfers(&result)
    registerArchives(&result)
    return result
  }
}

public struct AppletContext: Sendable {
  public var stdin: ShellInput
  public var stdout: ShellOutput
  public var stderr: ShellOutput
  public let cwd: String
  public let environment: [String: String]
  public let registry: AppletRegistry
  let files: ShellFiles
  let history: [String]
  let host: (any LocalShellHost)?
  let openSession: @Sendable (SessionDescriptor) async -> Void
  /// Keyboard input remains available to a pager when stdin is a pipe or file.
  public let terminalInput: ShellInput
  public let setRawMode: @Sendable (Bool) async -> Void
  public let terminalSize: @Sendable () async -> TerminalSize
  let invoke: @Sendable ([String], ShellInput, ShellOutput, ShellOutput) async throws -> Int

  func path(_ arg: String) throws -> String { try files.path(arg, from: cwd) }
  public func inputFile(_ path: String) throws -> ShellInput {
    try .file(files.file(self.path(path)))
  }
  public func outputFile(_ path: String, append: Bool = false) throws -> ShellOutput {
    try .file(files.file(self.path(path), append ? .append : .truncate))
  }
  func input(_ arg: String) throws -> ShellInput { arg == "-" ? stdin : try inputFile(arg) }
}
