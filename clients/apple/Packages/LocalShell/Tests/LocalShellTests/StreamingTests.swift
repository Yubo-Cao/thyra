import Foundation
import SessionKit
import Testing

@testable import LocalShell

@Test func compoundRedirectsAndAssignmentExpansion() async throws {
  let h = try Home()
  let r = try await h.evaluate(
    #"""
    phrase='two words *'; copied=$phrase; export other=$phrase
    for x in "$copied" "$other"; do echo "$x"; done > output
    if true; then cat output; fi | wc -l
    cat output
    """#)
  #expect(r.text == "2\ntwo words *\ntwo words *\n" && r.err.isEmpty)
}
@Test func completionParsesQuotesEscapesAndCommandPositions() {
  for prefix in ["cat 'New D", #"cat New\ D"#, "echo x > New\\ D"] {
    let word = CompletionWord(prefix)
    #expect(word.text == "New D" && !word.command)
    #expect(word.encoded("New Directory/[f]") == #"New\ Directory/\[f\]"#)
  }
  #expect(CompletionWord("echo a | gr").command)
  #expect(CompletionWord("FOO=bar pr").command)
}
@Test func tailSeeksAcrossBlocksAndFollowsAppends() async throws {
  let h = try Home()
  let prefix = String(repeating: "x", count: 70000)
  try h.put(prefix + "\nlast", "data")
  #expect(try await h.evaluate("tail -n 1 data").text == "last")
  try h.put(prefix + "\nlast\n", "data")
  #expect(try await h.evaluate("tail -n 1 data").text == "last\n")
  #expect(try await h.evaluate("tail -n 0 data").out.isEmpty)
  let fs = try ShellFiles(home: h.url)
  let log = Buffer()
  let job = Task {
    try await tailFile(fs.file("/data"), lines: 1, follow: true, output: log.output)
  }
  defer { job.cancel() }
  let deadline = ContinuousClock.now + .seconds(10)
  while await log.data.isEmpty {
    guard ContinuousClock.now < deadline else { throw ShellFailure("tail never reached EOF") }
    try await Task.sleep(for: .milliseconds(5))
  }
  try fs.file("/data", .append).write(contentsOf: Data("new\n".utf8))
  while await log.text != "last\nnew\n" {
    guard ContinuousClock.now < deadline else { throw ShellFailure("tail missed append") }
    try await Task.sleep(for: .milliseconds(10))
  }
  job.cancel()
  await #expect(throws: CancellationError.self) { try await job.value }
}
@Test func terminalQueuePreservesOutputAcrossBackpressureAndClose() async throws {
  let events = TerminalEvents()
  let block = Data(repeating: 65, count: 256 * 1024)
  events.yield(.output(block))
  let producer = Task {
    try await events.ready()
    events.yield(.exited(code: 0, reason: nil))
    events.finish()
  }
  var iterator = events.stream.makeAsyncIterator()
  #expect(await iterator.next() == .output(block))
  #expect(await iterator.next() == .exited(code: 0, reason: nil))
  #expect(await iterator.next() == nil)
  try await producer.value
  await #expect(throws: BrokenPipe.self) { try await events.ready() }
}
@Test func boundedPagerPagesForwardAndBackward() {
  var h = PagerHistory()
  for i in 0..<5000 { h.append(Data("\(i)\n".utf8)) }
  #expect(h.end - h.first <= 2048)
  #expect(h.page(endingAt: h.end - 2, rows: 2).map(lineText) == ["4996", "4997"])
  #expect(h.page(endingAt: h.end, rows: 2).map(lineText) == ["4998", "4999"])
}
