import Foundation
import Testing

@testable import LocalShell

@Test func tarAndGzipRoundTripStreamingFiles() async throws {
  let h = try Home()
  let bytes = Data((0..<180000).map { UInt8(truncatingIfNeeded: $0 * 17) })
  try bytes.write(to: h.url.appendingPathComponent("blob"))
  for extensionName in ["tar", "tgz"] {
    let z = extensionName == "tgz" ? "z" : ""
    let r = try await h.evaluate(
      "mkdir -p src/deep; cp blob src/deep/file; touch src/empty; tar -c\(z)f backup src; tar -t\(z)f backup; rm -r src; tar -x\(z)f backup"
    )
    #expect(r.code == 0 && r.err.isEmpty)
    #expect(r.text == "src\nsrc/deep\nsrc/deep/file\nsrc/empty\n")
    #expect(try h.read("src/deep/file") == bytes)
    #expect(try h.read("src/empty").isEmpty)
  }
  let r = try await h.evaluate("gzip blob; gunzip blob.gz; cat blob | gzip | gunzip | wc -c")
  #expect(r.text == "180000\n" && r.err.isEmpty)
  #expect(try h.read("blob") == bytes)
}
@Test func gzipRejectsTruncatedFooterAndSupportsMultipleMembers() async throws {
  let h = try Home()
  let r = try await h.evaluate("echo one | gzip > both; echo two | gzip >> both; gunzip -c both")
  #expect(r.text == "one\ntwo\n")
  var bytes = try h.read("both")
  bytes.removeLast(4)
  try bytes.write(to: h.url.appendingPathComponent("damaged.gz"))
  let bad = try await h.evaluate("gunzip damaged.gz")
  #expect(bad.code != 0)
  #expect(!FileManager.default.fileExists(atPath: h.url.appendingPathComponent("damaged").path))
}
@Test func tarHeaderChecksumAndExtractionBoundary() throws {
  let h = try Home()
  try h.put("abc", "f")
  let fs = try ShellFiles(home: h.url)
  let path = String(repeating: "x", count: 120) + "/note"
  let encoded = try TarHeader.encode(name: path, info: fs.info("/f"))
  let decoded = try TarHeader(encoded)
  #expect(decoded.name == path && decoded.size == 3 && !decoded.directory)
  var bad = encoded
  bad[12] ^= 1
  #expect(throws: ShellFailure.self) { try TarHeader(bad) }
  #expect(throws: ShellFailure.self) { try TarHeader(Data()) }
  for path in ["/abs", "../escaped", "a/../b", "a/\0b"] {
    #expect(throws: ShellFailure.self) { try archivePath(path, under: "/dest") }
  }
}
@Test func unzipIndependentDeflateFixtureAndTraversalRejection() async throws {
  let h = try Home()
  let good =
    "UEsDBBQAAAAIALBji11IyRFIDAAAAAoAAAAIAAAAZGlyL25vdGXLSM3JyVeoyizgAgBQSwECFAMUAAAACACwY4tdSMkRSAwAAAAKAAAACAAAAAAAAAAAAAAAgAEAAAAAZGlyL25vdGVQSwUGAAAAAAEAAQA2AAAAMgAAAAAA"
  let escape =
    "UEsDBBQAAAAIALBji11IyRFIDAAAAAoAAAAJAAAALi4vZXNjYXBly0jNyclXqMos4AIAUEsBAhQDFAAAAAgAsGOLXUjJEUgMAAAACgAAAAkAAAAAAAAAAAAAAIABAAAAAC4uL2VzY2FwZVBLBQYAAAAAAQABADcAAAAzAAAAAAA="
  for (name, data) in [("ok.zip", good), ("escape.zip", escape)] {
    try #require(Data(base64Encoded: data)).write(to: h.url.appendingPathComponent(name))
  }
  let r = try await h.evaluate("unzip -l ok.zip; unzip -d dest ok.zip; cat dest/dir/note")
  #expect(r.text == "10\tdir/note\nhello zip\n")
  #expect(try await h.evaluate("unzip -d dest escape.zip").code != 0)
  #expect(!FileManager.default.fileExists(atPath: h.url.appendingPathComponent("escape").path))
}

@Test func extractIndependentPAXArchiveAndPreserveFileMode() async throws {
  let h = try Home()
  let fixture =
    "H4sIAAAAAAAC/+3TMQqDMBSA4cyeIicwL0ZNF6Fjx14hUEEHS0kjePzaFgodHA2U/t/ywlveEP7SlOZ4DsupD5c+ql3I29aUyraf92tv11Wt9KIymO8pxPW8+k+2qvUtpKELWZk4Xwt70FMap76zlavLpvWFQmY5PvsZtW+azf5F3Hf/Trx4pYX+dzeMRAcAAAAAAAAAAAAAAPDLHgh0UTUAKAAA"
  try #require(Data(base64Encoded: fixture)).write(to: h.url.appendingPathComponent("archive.tgz"))
  let r = try await h.evaluate("tar -xzf archive.tgz")
  #expect(r.code == 0 && r.err.isEmpty)
  let path = String(repeating: "a", count: 110) + "/run"
  #expect(try h.read(path) == Data("hi\n".utf8))
  #expect(try ShellFiles(home: h.url).info("/" + path).raw.st_mode & 0o777 == 0o755)
  for record in ["0 path=a\n", "9 badkey\n", "999 size=3\n"] {
    #expect(throws: ShellFailure.self) { try paxFields(Data(record.utf8)) }
  }
}
