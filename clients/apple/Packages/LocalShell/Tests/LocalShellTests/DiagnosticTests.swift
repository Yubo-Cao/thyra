import Foundation
import SessionKit
import Testing

@testable import LocalShell

private func checkDiagnostic(_ text: String) {
  for forbidden in ["Swift", "Error Domain", "DecodingError", "container"] {
    #expect(!text.contains(forbidden))
  }
}

private struct FailingHost: LocalShellHost {
  func resolveSession(kind: SessionDescriptor.Kind, destination: String, command: String?)
    async throws -> SessionDescriptor
  {
    throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "Swift container"))
  }
  func openFile(_ url: URL) async throws { throw CocoaError(.fileReadNoPermission) }
  func readPasteboard() async throws -> String {
    throw NSError(domain: "Swift", code: 42, userInfo: [NSLocalizedDescriptionKey: "container"])
  }
  func writePasteboard(_ text: String) async throws { throw POSIXError(.ENOSPC) }
}

@Test func errorsUseShellVocabulary() async throws {
  let home = try Home()
  try home.put(";;", "bad")
  try home.put("not an archive", "data")
  for (command, message) in [
    ("ls foo", "ls: foo: No such file or directory"),
    ("cat .", "cat: .: Is a directory"),
    ("sh bad", "sh: syntax error: unexpected ;;"),
    ("grep '['", "grep: Invalid regular expression"),
    ("sed 's/[/x/'", "sed: Invalid regular expression"),
    ("awk -F '[' '{print}'", "awk: Invalid regular expression"),
    ("unzip data", "unzip: missing ZIP directory"),
    ("tar -tf data", "tar: truncated archive"),
    ("thyra test", "thyra: Invalid data"),
    ("open data", "open: Permission denied"),
    ("pbpaste", "pbpaste: Input/output error"),
    ("pbcopy", "pbcopy: No space left on device"),
  ] {
    let result = try await home.evaluate(command, host: FailingHost())
    #expect(result.code != 0)
    #expect(result.err == message + "\n")
    checkDiagnostic(result.text + result.err)
  }
  let wrapped = NSError(
    domain: NSCocoaErrorDomain, code: 0,
    userInfo: [
      NSUnderlyingErrorKey: POSIXError(.ENOTDIR) as NSError
    ])
  #expect(shellMessage(wrapped) == "Not a directory")
  #expect(shellMessage(URLError(.cannotFindHost)) == "Unknown host")
  #expect(shellMessage(CocoaError(.fileWriteFileExists)) == "File exists")
}

@Test func historyRepairsCorruptionAndPreservesCommands() throws {
  let home = try Home()
  let files = try ShellFiles(home: home.url)
  let name = ".thyra_history"
  for bad in [
    Data([255, 10]), Data([0, 10]), Data("partial".utf8), Data("#thyra:???\n".utf8),
    Data("#thyra:/w==\n".utf8), Data(repeating: 65, count: 300000),
  ] {
    try bad.write(to: home.url.appendingPathComponent(name))
    #expect(ShellHistory.load(files).isEmpty)
    #expect(try home.read(name).isEmpty)
    ShellHistory.append("pwd", to: files)
    #expect(ShellHistory.load(files) == ["pwd"])
  }
  try home.put("echo first\r\n", name)
  let commands = ["one\ntwo", "#thyra:escaped", "line\r\nbreak"]
  for command in commands { ShellHistory.append(command, to: files) }
  #expect(ShellHistory.load(files) == ["echo first"] + commands)
  try home.put(String(repeating: "a\n", count: 150000), name)
  #expect(ShellHistory.load(files).count == 1000)
}

@Test func terminalUsesSafeDiagnosticsAndRecovers() async throws {
  let home = try Home()
  try home.put("#thyra:%%%\n", ".thyra_history")
  var provider = LocalShellProvider(home: home.url)
  provider.host = FailingHost()
  let shell = try LocalShellSession(
    provider: provider, descriptor: .init(kind: .local, title: "test"))
  try await shell.start(size: .default)
  await shell.send(Data("echo ;;\rssh test\rls missing\rexit\r".utf8))
  var output = Data()
  for await event in shell.events {
    if case .output(let bytes) = event { output.append(bytes) }
  }
  let text = String(decoding: output, as: UTF8.self)
  checkDiagnostic(text)
  #expect(text.contains("sh: syntax error: unexpected ;;\r\n"))
  #expect(text.contains("ssh: Invalid data\r\n"))
  #expect(text.contains("ls: missing: No such file or directory\r\n"))
  #expect(try home.read(".thyra_history") == Data("ssh test\nls missing\nexit\n".utf8))
}
