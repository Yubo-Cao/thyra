import Foundation
import SessionKit
import Testing

@testable import LocalShell

struct Example: Sendable {
  let command: String, output: String
  init(_ command: String, _ output: String) {
    self.command = command
    self.output = output
  }
}
@Test(arguments: [
  Example(#"printf '%03d:%-3s:%x:%%\n' 5 a 15"#, "005:a  :f:%\n"),
  Example(#"printf 'a,b,c,d\nx,y,z,w\n' | cut -d , -f 1,3-"#, "a,c,d\nx,z,w\n"),
  Example(#"printf 'b\na\nb\n' | sort | uniq -c"#, "1 a\n2 b\n"),
  Example(#"printf 'AaBB123\n' | tr -d '0-9' | tr -s '[:upper:]' '[:lower:]'"#, "ab\n"),
  Example(#"seq 3 -1 1 | tail -n 2 | head -n 1"#, "2\n"),
  Example(#"printf 'ê x\nz' | wc -clmw"#, "1\t3\t5\t6\n"),
  Example(#"printf 'ab\nAC\nz\n' | grep -inE '^a[bc]$'"#, "1:ab\n2:AC\n"),
  Example(#"printf 'a a\nb\n' | grep -vc a"#, "1\n"),
  Example(#"printf 'abc\nabc\n' | sed -n '2s#(b)#<&:\1>#gp'"#, "a<b:b>c\n"),
  Example(#"seq 3 | sed '$d' | sed -n '/2/p'"#, "2\n"),
  Example(
    #"printf 'a:1\nb:9\n' | awk -F: 'BEGIN {print "start"} $2 > 2 {print NR, $1, NF, $NF} END {print "end",NR}'"#,
    "start\n2 b 2 9\nend 2\n"),
  Example(#"printf 'a\nb' | awk '/a/'"#, "a\n"),
  Example(#"printf "%s\n" "'a b' c" | xargs -n 1 printf '<%s>\n'"#, "<a b>\n<c>\n"),
  Example(#"echo one | tee out; echo two | tee -a out; cat out"#, "one\ntwo\none\ntwo\n"),
  Example(
    #"mkdir -p src/sub; echo hello > src/sub/file; cp -r src dest; mv dest/sub/file dest/file; rm -r src; rmdir dest/sub; find dest -name 'fi*' -type f -maxdepth 1; cat dest/file"#,
    "dest/file\nhello\n"),
  Example(
    #"mkdir dir; touch dir/a dir/.b; cd dir; pwd; ls -a1; cd -; basename aa.txt .txt; dirname a/b; realpath dir"#,
    "/dir\n.\n..\n.b\na\n/\naa\na\n/dir\n"),
  Example(#"printf 'x\nx\n' > f; sed -i 's/x/long/g' f; grep -l long f; cat f"#, "f\nlong\nlong\n"),
  Example(
    #"printf 'a\nb\n' > a; printf 'a\nc\n' > b; diff -u a b; echo $?"#,
    "--- a\n+++ b\n@@ -2,1 +2,1 @@\n-b\n+c\n1\n"),
  Example(
    #"echo -n abc | sha256sum; echo -n abc | md5sum"#,
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  -\n900150983cd24fb0d6963f7d28e17f72  -\n"
  ),
  Example(
    #"printf abc | xxd; printf A | hexdump -C"#,
    "00000000: 6162 63                                  abc\n00000000  41                                               |A|\n00000001\n"
  ),
  Example(
    #"man grep; which mkdir cd; type cd; date -u +literal"#,
    "grep [-ivnrEcl] pattern [file ...]\nmkdir\ncd\ncd is a shell builtin\nliteral\n"),
]) func appletOutput(_ example: Example) async throws {
  let h = try Home()
  let r = try await h.evaluate(example.command)
  #expect(r.text == example.output)
  #expect(r.err.isEmpty)
  #expect(r.code == 0)
}
@Test func inspectAndRejectInvalidArguments() async throws {
  let h = try Home()
  try h.put("abc", "f")
  for command in ["stat f", "du -sh .", "df -h", "ls -lhR", "help"] {
    let r = try await h.evaluate(command)
    #expect(r.code == 0 && !r.out.isEmpty && r.err.isEmpty)
  }
  for command in [
    "cut -f 3-1", "tr z-a x", "grep '['", "sed 's/a/'", "awk '{print BAD}'", "seq 2 0 5",
    "test 2 -eq x", "[ x", "printf %z", "ls -Z", "cp f f", "mkdir dir; cp -r dir dir/nest",
  ] {
    let r = try await h.evaluate(command)
    #expect(r.code != 0 && !r.err.isEmpty, "\(command)")
  }
  #expect(try h.read("f") == Data("abc".utf8))
}
@Test func base64StreamingAcrossEveryBoundary() async throws {
  let data = Data(0...255)
  let output = Buffer()
  try await base64(Chunks(data.map { Data([$0]) }).input, output: output.output, decode: false)
  let encoded = await output.data
  #expect(encoded == data.base64EncodedData() + Data([10]))
  let decoded = Buffer()
  try await base64(Chunks(encoded.map { Data([$0]) }).input, output: decoded.output, decode: true)
  #expect(await decoded.data == data)
  for invalid in ["a", "A===", "eA==AAAA", "!!!!"] {
    await #expect(throws: ShellFailure.self) {
      try await base64(Chunks([Data(invalid.utf8)]).input, output: decoded.output, decode: true)
    }
  }
}
@Test func optionAndURLRequestParsing() throws {
  let options = try Options(["-lah", "-n10", "--", "-file"], flags: "lah", values: "n")
  #expect(options.flags == Set("lah") && options.values["n"] == "10" && options.args == ["-file"])
  let req = try RequestOptions(
    [
      "-sL", "-H", "X-One: 1", "-H", "X-Two: 2", "-d", "a=1", "-d", "b=2", "-o", "out",
      "https://example.test/a",
    ], wget: false)
  #expect(req.follow && req.output == "out")
  #expect(req.request.httpMethod == "POST" && req.request.httpBody == Data("a=1&b=2".utf8))
  #expect(req.request.value(forHTTPHeaderField: "X-One") == "1")
  #expect(try RequestOptions(["-I", "https://example.test/name"], wget: true).output == "name")
  #expect(throws: ShellFailure.self) { try RequestOptions(["file:///etc/passwd"], wget: false) }
  #expect(throws: ShellFailure.self) {
    try RequestOptions(["-H", "X: a\r\nb", "http://example.test"], wget: false)
  }
}

private actor Host: LocalShellHost {
  var descriptors: [SessionDescriptor] = []
  var targets: [String] = [], files: [URL] = [], text = ""
  func resolveSession(kind: SessionDescriptor.Kind, destination: String, command: String?)
    -> SessionDescriptor
  {
    targets.append(destination)
    return .init(kind: kind, profileID: UUID(), target: command, title: destination)
  }
  func opened(_ descriptor: SessionDescriptor) { descriptors.append(descriptor) }
  func openFile(_ url: URL) { files.append(url) }
  func readPasteboard() -> String { text }
  func writePasteboard(_ value: String) { text = value }
}
@Test func hostCallbacksRouteSessionsFilesAndPasteboard() async throws {
  let h = try Home()
  let host = Host()
  let r = try await h.evaluate(
    "touch f; open f; echo hi | pbcopy; pbpaste; ssh user@host:2222 ls -a; thyra myserver",
    host: host
  ) { await host.opened($0) }
  #expect(r.text == "hi\n" && r.err.isEmpty)
  #expect(await host.targets == ["user@host:2222", "myserver"])
  #expect(await host.descriptors.map(\.kind) == [.ssh, .thyra])
  #expect(await host.descriptors.first?.target == "ls -a")
  #expect(await host.files.first?.path == h.url.appendingPathComponent("f").path)
}
