import Foundation
import SessionKit
import Testing

@testable import LocalShell

private actor Transcript {
  var text = "", exit: Int32?
  func consume(_ events: AsyncStream<SessionEvent>) async {
    for await event in events {
      if case .output(let bytes) = event { text += String(decoding: bytes, as: UTF8.self) }
      if case .exited(let code, _) = event { exit = code }
    }
  }
  func until(_ predicate: @Sendable (String, Int32?) -> Bool) async throws {
    let deadline = ContinuousClock.now + .seconds(10)
    while !predicate(text, exit) {
      guard ContinuousClock.now < deadline else {
        throw ShellFailure("timed out; transcript \(text.debugDescription)")
      }
      try await Task.sleep(for: .milliseconds(5))
    }
  }
}
@Test func byteSessionPipelineHistoryAndEOF() async throws {
  let home = try Home()
  let provider = LocalShellProvider(home: home.url)
  let descriptor = SessionDescriptor(kind: .local, title: "Documents")
  let session = try await provider.makeSession(for: descriptor)
  let log = Transcript()
  let consumer = Task { await log.consume(session.events) }
  try await session.start(size: .default)
  await session.send(Data("printf 'one\\ntwo\\n' | grep two | tr a-z A-Z\r".utf8))
  try await log.until { $0.contains("\r\nTWO\r\n") && $1 == nil }
  await session.send(Data([4]))
  try await log.until { _, code in code == 0 }
  await consumer.value
  #expect(
    try home.read(".thyra_history") == Data("printf 'one\\ntwo\\n' | grep two | tr a-z A-Z\n".utf8))
  let restored = try LocalShellSession(provider: provider, descriptor: descriptor)
  let history = Transcript()
  let second = Task { await history.consume(restored.events) }
  try await restored.start(size: .default)
  await restored.send(key: TerminalKey(key: "ArrowUp"))
  await restored.send(Data("\r\u{04}".utf8))
  try await history.until { text, code in text.contains("\r\nTWO\r\n") && code == 0 }
  await second.value
}

@Test func cancellationContinuationCompletionAndCookedInput() async throws {
  let home = try Home()
  try home.put("complete\n", "uniq-file")
  let session = try LocalShellSession(
    provider: .init(home: home.url), descriptor: .init(kind: .local, title: "Shell"))
  let log = Transcript()
  let consumer = Task { await log.consume(session.events) }
  try await session.start(size: .default)
  await session.send(Data("sleep 999\r".utf8))
  await session.send(Data([3]))
  await session.send(
    Data("echo $?\recho 'first\rsecond'\rcat uniq-\t\rcat\rstdin line\r\u{4}exit\r".utf8))
  try await log.until { _, code in code == 0 }
  await consumer.value
  let text = await log.text
  #expect(text.contains("\r\n130\r\n"))
  #expect(text.contains("\r\nfirst\r\nsecond\r\n"))
  #expect(text.contains("\r\ncomplete\r\n"))
  #expect(text.contains("stdin line\r\n"))
}

@Test func pagerAcceptsRawQuitAndRestoresEditor() async throws {
  let h = try Home()
  try h.put("one\ntwo\nthree\nfour\n", "page")
  let session = try LocalShellSession(
    provider: .init(home: h.url), descriptor: .init(kind: .local, title: "Pager"))
  let log = Transcript()
  let consumer = Task { await log.consume(session.events) }
  try await session.start(size: .init(columns: 80, rows: 3))
  await session.send(Data("less page\r".utf8))
  try await log.until { text, _ in text.contains("--More--") }
  await session.send(Data("q".utf8))
  try await log.until { text, _ in
    text.components(separatedBy: "--More--").last?.contains("user@thyra") == true
  }
  await session.send(Data("echo okay\rexit\r".utf8))
  try await log.until { text, code in text.contains("\r\nokay\r\n") && code == 0 }
  await consumer.value
}

@Test func outputArrivesWhileCommandIsStillRunning() async throws {
  let home = try Home()
  let session = try LocalShellSession(
    provider: .init(home: home.url), descriptor: .init(kind: .local, title: "Shell"))
  let log = Transcript()
  let consumer = Task { await log.consume(session.events) }
  try await session.start(size: .default)
  await session.send(Data("echo ready; sleep 999\r".utf8))
  try await log.until { text, _ in text.hasSuffix("\r\nready\r\n") }
  await session.send(Data("\u{3}PS1='changed$ '\recho next\rexit\r".utf8))
  try await log.until { _, code in code == 0 }
  await consumer.value
  let text = await log.text
  #expect(text.contains("changed$ "))
  #expect(text.contains("\r\nnext\r\n"))
}

@Test func completionUsesDirectoryTypeWithoutFollowingLinks() async throws {
  let home = try Home()
  try FileManager.default.createDirectory(
    at: home.url.appendingPathComponent("New Folder"), withIntermediateDirectories: false)
  try home.put("nested\n", "New Folder/inside")
  let session = try LocalShellSession(
    provider: .init(home: home.url), descriptor: .init(kind: .local, title: "Shell"))
  let log = Transcript()
  let consumer = Task { await log.consume(session.events) }
  try await session.start(size: .default)
  await session.send(Data("cat New\tins\t\rexit\r".utf8))
  try await log.until { _, code in code == 0 }
  await consumer.value
  #expect(await log.text.contains("\r\nnested\r\n"))
}
