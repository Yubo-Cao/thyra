import Foundation
import SessionKit
import Testing

@testable import LocalShell

// Run in Release with LOCALSHELL_BENCHMARK=1 (TEST_RUNNER_LOCALSHELL_BENCHMARK=1 for xcodebuild).
// Timings end when a consumer receives the VT bytes, before terminal emulation or drawing.
@Test(.enabled(if: ProcessInfo.processInfo.environment["LOCALSHELL_BENCHMARK"] == "1"))
func shellBenchmarks() async throws {
  let home = try Home()
  let fm = FileManager.default
  try fm.createDirectory(
    at: home.url.appendingPathComponent("tree"), withIntermediateDirectories: false)
  for group in 0..<4 {
    let dir = home.url.appendingPathComponent("tree/d\(group)")
    try fm.createDirectory(at: dir, withIntermediateDirectories: false)
    for i in 0..<5000 {
      try Data((i == 0 ? "needle\n" : "haystack\n").utf8).write(
        to: dir.appendingPathComponent("entry\(i)"))
    }
  }
  try Data(repeating: 65, count: 50_000_000).write(to: home.url.appendingPathComponent("large"))
  let prompt = Data("\ruser@thyra:~$ \u{1b}[K".utf8)
  var samples: [String: [Double]] = [:]
  func record(_ key: String, _ start: ContinuousClock.Instant) {
    let delta = start.duration(to: .now).components
    samples[key, default: []].append(
      Double(delta.seconds) * 1000 + Double(delta.attoseconds) / 1e15)
  }
  for _ in 0..<3 {
    let start = ContinuousClock.now
    let session = try LocalShellSession(
      provider: .init(home: home.url), descriptor: .init(kind: .local, title: "bench"))
    var events = session.events.makeAsyncIterator()
    try await session.start(size: .default)
    func readPrompt(expecting result: String? = nil) async throws -> Int {
      var transcript = Data()
      var total = 0
      while let event = await events.next() {
        if case .output(let bytes) = event {
          total += bytes.count
          if result != nil { transcript.append(bytes) }
          if bytes.suffix(prompt.count) == prompt {
            if let result {
              #expect(transcript.range(of: Data(("\r\n" + result + "\r\n").utf8)) != nil)
            }
            return total
          }
        }
      }
      throw ShellFailure("unexpected end of benchmark session")
    }
    _ = try await readPrompt()
    record("startup", start)
    for _ in 0..<50 {
      let render = ContinuousClock.now
      await session.resize(.default)
      _ = try await readPrompt()
      record("prompt", render)
      let echo = ContinuousClock.now
      await session.send(Data([97]))
      guard case .output = await events.next() else { throw ShellFailure("missing echo") }
      record("key", echo)
      await session.send(Data([127]))
      _ = try await readPrompt()
    }
    await session.send(Data("cat tree/d0/entry".utf8))
    _ = await events.next()
    let tab = ContinuousClock.now
    await session.send(Data([9]))
    var received = 0
    while let event = await events.next() {
      if case .output(let bytes) = event {
        received += bytes.count
        if bytes.suffix(3) == Data("\u{1b}[K".utf8) { break }
      }
    }
    #expect(received > 50_000)
    record("tab", tab)
    await session.send(Data([21]))
    _ = try await readPrompt()
    for (label, command, minimum) in [
      ("ls", "ls -l tree/d0", 200_000), ("cat", "cat large", 50_000_000),
      ("grep", "grep -r needle tree", 50), ("find", "find tree", 200_000),
      ("pipeline", "seq 1 10000 | cat | tr 0 9 | cat | wc -l", 0),
      ("seq", "seq 1 1000000 | wc -l", 0),
    ] {
      let tick = ContinuousClock.now
      await session.send(Data((command + "\r").utf8))
      let expected = label == "seq" ? "1000000" : label == "pipeline" ? "10000" : nil
      let count = try await readPrompt(expecting: expected)
      record(label, tick)
      #expect(count >= minimum)
    }
    await session.close()
  }
  for (key, values) in samples.sorted(by: { $0.key < $1.key }) {
    print(
      "SHELLBENCH \(key) \(String(format: "%.5f", values.sorted()[values.count / 2])) ms (n=\(values.count))"
    )
  }
}
