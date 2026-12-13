import Foundation
import Testing

@testable import LocalShell

@Test func quotingSubstitutionAndFieldSplitting() async throws {
  let home = try Home()
  let result = try await home.evaluate(
    #"""
    X='a b'; printf '<%s>\n' prefix$X "$X" '' a\ b '$X' "\$X" x${X}z
    echo "$(echo "$(printf 'hello\n\n') world")"
    false; echo $?; echo ~
    """#)
  #expect(
    result.text == "<prefixa>\n<b>\n<a b>\n<>\n<a b>\n<$X>\n<$X>\n<xa>\n<bz>\nhello world\n1\n/\n")
  #expect(result.err.isEmpty)
}
@Test func commandListsControlFlowAndSubshellState() async throws {
  let home = try Home()
  let r = try await home.evaluate(
    #"""
    n=first; for x in 'one two' three; do echo "$x"; done
    while test "$n" = first; do n=last; done
    if false || [ "$n" = last ]; then echo yes; else echo no; fi
    if false; then echo bad; else if true; then echo nested; fi; fi
    false && echo bad || echo fallback
    echo "$(n=inside; echo "$n") $n"; cd / | echo right; pwd
    """#)
  #expect(r.text == "one two\nthree\nyes\nnested\nfallback\ninside last\nright\n/\n")
  #expect(r.code == 0)
}
@Test func scriptEnvironmentAliasesAndStatus() async throws {
  let home = try Home()
  try home.put(#"echo "$1:$P:$Q"; exit 7; echo bad"#, "script")
  let r = try await home.evaluate(
    #"""
    P=public; Q=private; export P
    alias hi='echo hello'; hi 'two words'; sh script argument; echo $?
    unset P; printenv P || echo unset; M=on printenv M; printenv M || echo scoped
    """#)
  #expect(r.text == "hello two words\nargument:public:\n7\nunset\non\nscoped\n")
}
@Test func redirectsAreOrderedAndFailuresHaveStatus() async throws {
  let h = try Home()
  let r = try await h.evaluate(
    #"""
    missing > both 2>&1; echo $?; echo plus >> both; cat < both
    missing 2>&1 > empty; wc -c < empty; missing 2> error; cat error
    echo no > absent/dir || echo recovered
    """#)
  #expect(
    r.text
      == "127\nmissing: command not found\nplus\nmissing: command not found\n0\nmissing: command not found\nrecovered\n"
  )
  #expect(r.err.contains("absent/dir"))
}
@Test func globsRespectFragmentsDotfilesAndDirectories() async throws {
  let h = try Home()
  let r = try await h.evaluate(
    #"""
    mkdir a b; touch a/x1 b/x2 .hidden '*' '?z'
    echo ?/x[12] '*' \?z *.unmatched .h*
    """#)
  #expect(r.text == "a/x1 b/x2 * ?z *.unmatched .hidden\n")
}
@Test func earlyPipeCloseAndLargeStreaming() async throws {
  let h = try Home()
  let r = try await h.evaluate("yes abc | head -n 30000 | wc -lc")
  #expect(r.code == 0)
  #expect(r.text == "30000\t120000\n")
  #expect(r.err.isEmpty)
}
@Test func sandboxAndGrantBoundaries() async throws {
  let h = try Home()
  let outside = try Home()
  try outside.put("secret", "keep")
  try FileManager.default.createSymbolicLink(
    at: h.url.appendingPathComponent("link"), withDestinationURL: outside.url)
  try FileManager.default.createSymbolicLink(
    at: h.url.appendingPathComponent("leaf"),
    withDestinationURL: outside.url.appendingPathComponent("keep"))
  let r = try await h.evaluate(
    "cat ../keep; cat link/keep; echo erased > leaf; rm -rf link; rm -rf /; cat leaf")
  #expect(r.text.isEmpty)
  #expect(r.code != 0)
  #expect(try outside.read("keep") == Data("secret".utf8))
  let fs = try ShellFiles(home: h.url, grants: ["shared": outside.url])
  #expect(try fs.list("/").contains("shared"))
  #expect(try fs.file("/shared/keep").readToEnd() == Data("secret".utf8))
  #expect(throws: ShellFailure.self) { try fs.remove("/shared", directory: true) }
  #expect(throws: ShellFailure.self) { try fs.file("/nul\0suffix") }
}
@Test func pipeCancellationWakesBothEnds() async throws {
  let p = BytePipe()
  let q = BytePipe()
  let writer = Task { try await p.output.print("waiting") }
  let reader = Task { try await q.input.read() }
  writer.cancel()
  reader.cancel()
  await #expect(throws: (any Error).self) { try await writer.value }
  #expect(try await reader.value == nil)
  await p.close()
  await q.close()
}
