import Foundation
import Testing

@testable import LocalShell

@Test func directoryCursorMergesMountsAndPinsParents() async throws {
  let home = try Home()
  let grant = try Home()
  try home.put("shadowed", "shared")
  try home.put("regular", "file")
  try grant.put("grant", "shared-file")
  let fs = try ShellFiles(home: home.url, grants: ["shared": grant.url])
  #expect(try fs.list("/") == ["file", "shared"])
  var entries: [String: ShellDirectory.Entry] = [:]
  do {
    let directory = try fs.directory("/")
    while let entry = try directory.next() { entries[entry.name] = entry }
  }
  let mounted = try #require(entries["shared"])
  #expect(mounted.isDirectory)
  #expect(try mounted.info(fs).directory)
  #expect(throws: ShellFailure.self) { try mounted.lines() }
  let regular = try #require(entries["file"])
  #expect(regular.isRegular)
  #expect(try regular.info(fs).size == 7)
  var reader = try regular.lines()
  #expect(try await reader.next() == Data("regular".utf8))
  #expect(try await reader.next() == nil)
  var visited: [String] = []
  try await descendants(of: "/", files: fs) { visited.append($0.path) }
  #expect(visited.sorted() == ["/file", "/shared", "/shared/shared-file"])
  try fs.remove("/file", directory: false)
  try FileManager.default.createSymbolicLink(
    at: home.url.appendingPathComponent("file"),
    withDestinationURL: grant.url.appendingPathComponent("shared-file"))
  #expect(throws: ShellFailure.self) { try regular.lines() }
}

@Test func recursiveSearchHonorsDepthAndDoesNotFollowLinks() async throws {
  let home = try Home()
  let outside = try Home()
  try outside.put("needle", "secret")
  try FileManager.default.createSymbolicLink(
    at: home.url.appendingPathComponent("link"), withDestinationURL: outside.url)
  _ = try await home.evaluate("mkdir -p tree/sub; touch empty; echo needle > tree/a")
  try home.put(String(repeating: "b", count: 140000) + "\nNEEDLE", "tree/sub/b")
  #expect(try await home.evaluate("find tree -maxdepth 0").text == "tree\n")
  #expect(try await home.evaluate("find tree -type f -maxdepth 1").text == "tree/a\n")
  #expect(try await home.evaluate("find . -type l").text == "./link\n")
  #expect(try await home.evaluate("grep -rn needle .").text == "/tree/a:1:needle\n")
  let regex = try await home.evaluate("grep -rin '^needle$' tree")
  #expect(
    regex.text.split(separator: "\n").sorted() == ["/tree/a:1:needle", "/tree/sub/b:2:NEEDLE"])
  let listing = try await home.evaluate("ls -lR tree")
  #expect(listing.err.isEmpty)
  #expect(listing.text.contains(" a\n") && listing.text.contains("/tree/sub:\n"))
}

@Test func recursiveSearchDrainsFullAndPartialBatchesInOrder() async throws {
  let home = try Home()
  for index in 0..<19 { try home.put("literal\nskip\n", "entry\(index)") }
  let dir = try ShellFiles(home: home.url).directory("/")
  var expected = ""
  while let entry = try dir.next() { expected += "\(entry.path):1:literal\n" }
  let matches = try await home.evaluate("grep -rn literal .")
  #expect(matches.err.isEmpty)
  #expect(matches.text == expected)
  let piped = try await home.evaluate("grep -r 'lit.ral' . | wc -l")
  #expect(piped.text == "19\n")
}
