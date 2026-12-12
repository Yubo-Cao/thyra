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

@Test func streamingCountsAndTranslationsAcrossChunks() async throws {
  let h = try Home()
  let seq = try await h.evaluate("seq 1 1000000 | cat | tr 0 9 | cat | wc -l")
  #expect(seq.text == "1000000\n" && seq.err.isEmpty)
  #expect(try await h.evaluate("seq \(Int.max) \(Int.max)").text == "\(Int.max)\n")
  #expect(try await h.evaluate("seq \(Int.min) -1 \(Int.min)").text == "\(Int.min)\n")
  let pieces = [Data([0, 65, 65]), Data([65, 66, 255])]
  let tr = try await h.evaluate("tr -ds B A", input: Chunks(pieces).input)
  #expect(tr.out == Data([0, 65, 255]))
  let input = Chunks([Data([0, 97, 10]).dropFirst(), Data([98]), Data([99, 10, 100])])
  var reader = LineReader(input.input)
  #expect(try await reader.next() == Data("a\n".utf8))
  #expect(try await reader.next() == Data("bc\n".utf8))
  #expect(try await reader.next() == Data([100]))
  #expect(try await reader.next() == nil)
}

@Test func framesTranslateNewlinesAcrossWritesWithoutTouchingOtherBytes() {
  var frame = TerminalFrame()
  frame.append(Data())
  #expect(frame.take() == nil)
  frame.append(Data([0, 255, 13]))
  #expect(frame.take() == Data([0, 255, 13]))
  frame.append(Data([10, 10, 13]))
  frame.append(Data([10, 65, 10]))
  #expect(frame.take() == Data([10, 13, 10, 13, 10, 65, 13, 10]))
  frame.append(Data(repeating: 0, count: 65536))
  #expect(frame.full)
  #expect(frame.take()?.count == 65536)
  #expect(!frame.full)
}

@Test func editorRunsRespectPendingEscapesAndUTF8() {
  var decoder = KeyDecoder()
  var pending = Data("a string\t".utf8)
  #expect(decoder.takePrintableRun(&pending) == "a string")
  #expect(pending == Data([9]))
  #expect(decoder.feed(27).isEmpty)
  pending = Data("[A".utf8)
  #expect(decoder.takePrintableRun(&pending) == nil)
  #expect(pending.flatMap { decoder.feed($0) } == [.previous])
  #expect(decoder.feed(195).isEmpty)
  #expect(decoder.takePrintableRun(&pending) == nil)
  #expect(decoder.feed(169) == [.insert("é")])
  #expect(decoder.feed(13) == [.enter])
  #expect(decoder.takePrintableRun(&pending) == "[A")
  #expect(decoder.feed(10) == [.enter])
  var editor = LineEditor()
  editor.before = "abcdefghij"
  #expect(editor.render(prompt: "$ ", columns: 6) == "\rfghij\u{1b}[K")
}
