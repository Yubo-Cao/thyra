import Foundation
import SessionKit
import Testing

@testable import LocalShell

final class Home: Sendable {
  let url: URL
  init() throws {
    url = FileManager.default.temporaryDirectory.appendingPathComponent(
      UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
  }
  deinit { try? FileManager.default.removeItem(at: url) }
  func put(_ s: String, _ path: String) throws {
    try Data(s.utf8).write(to: url.appendingPathComponent(path))
  }
  func read(_ path: String) throws -> Data {
    try Data(contentsOf: url.appendingPathComponent(path))
  }

  func evaluate(
    _ script: String, input: ShellInput = .empty, host: (any LocalShellHost)? = nil,
    open: @escaping @Sendable (SessionDescriptor) async -> Void = { _ in }
  ) async throws -> Result {
    let files = try ShellFiles(home: url)
    let stdout = Buffer()
    let stderr = Buffer()
    let runtime = ShellRuntime(
      files: files, registry: .standard, host: host, openSession: open, keyboard: .empty,
      raw: { _ in }, size: { .default })
    var shell = Interpreter(state: ShellState(), runtime: runtime)
    let code = try await shell.run(
      Parser.parse(script), Streams(input: input, out: stdout.output, err: stderr.output))
    return await Result(out: stdout.data, err: stderr.text, code: code, state: shell.state)
  }
}
struct Result {
  let out: Data, err: String, code: Int, state: ShellState
  var text: String { String(decoding: out, as: UTF8.self) }
}
actor Buffer {
  var data = Data()
  var text: String { String(decoding: data, as: UTF8.self) }
  func append(_ bytes: Data) { data.append(bytes) }
  nonisolated var output: ShellOutput { ShellOutput { await self.append($0) } }
}
actor Chunks {
  private var bytes: ArraySlice<Data>
  init(_ pieces: [Data]) { bytes = pieces[...] }
  func next() -> Data? { bytes.popFirst() }
  nonisolated var input: ShellInput { ShellInput { await self.next() } }
}
