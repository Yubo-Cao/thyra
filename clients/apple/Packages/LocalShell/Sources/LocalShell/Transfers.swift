import CryptoKit
import Foundation
import SessionKit

struct RequestOptions {
  var request: URLRequest
  var output: String?
  var follow: Bool
  var headersOnly = false
  init(_ args: [String], wget: Bool) throws {
    var url: URL?
    var headers: [(String, String)] = []
    var body: [String] = []
    var method: String?
    var it = args.makeIterator()
    follow = wget
    func value(_ flag: String) throws -> String {
      guard let value = it.next() else { throw ShellFailure("missing value for \(flag)") }
      return value
    }
    while let arg = it.next() {
      switch arg {
      case "-o", "-O": output = try value(arg)
      case "-X": method = try value(arg)
      case "-d", "--data": try body.append(value(arg))
      case "-H", "--header":
        let header = try value(arg)
        guard let colon = header.firstIndex(of: ":"), colon != header.startIndex,
          header.utf8.allSatisfy({ $0 >= 32 && $0 != 127 || $0 == 9 })
        else { throw ShellFailure("invalid HTTP header") }
        headers.append(
          (
            String(header[..<colon]),
            header[header.index(after: colon)...].trimmingCharacters(in: .whitespaces)
          ))
      case let opt
      where opt.hasPrefix("-") && opt.count > 1
        && opt.dropFirst().allSatisfy({ "LsIq".contains($0) }):
        follow = follow || opt.contains("L")
        headersOnly = headersOnly || opt.contains("I")
      default:
        guard url == nil, let parsed = URL(string: arg),
          ["http", "https"].contains(parsed.scheme?.lowercased()),
          parsed.host != nil
        else { throw ShellFailure("expected one HTTP(S) URL") }
        url = parsed
      }
    }
    guard let url else { throw ShellFailure("missing URL") }
    request = URLRequest(url: url)
    request.httpMethod = headersOnly ? "HEAD" : method ?? (body.isEmpty ? "GET" : "POST")
    if !body.isEmpty {
      request.httpBody = Data(body.joined(separator: "&").utf8)
      request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
    }
    for (key, value) in headers { request.setValue(value, forHTTPHeaderField: key) }
    if wget && output == nil {
      output =
        url.lastPathComponent.isEmpty || url.lastPathComponent == "/"
        ? "index.html" : url.lastPathComponent
    }
  }
}

private final class RedirectPolicy: NSObject, URLSessionTaskDelegate {
  let follow: Bool
  init(follow: Bool) { self.follow = follow }
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    guard follow, let url = request.url, ["http", "https"].contains(url.scheme?.lowercased()) else {
      completionHandler(nil)
      return
    }
    if let from = response.url,
      from.scheme != url.scheme || from.host != url.host || from.port != url.port
    {
      // User-provided cookies, tokens and custom headers belong to the original origin.
      var clean = URLRequest(url: url)
      clean.httpMethod = request.httpMethod
      clean.httpBody = request.httpBody
      if clean.httpBody != nil {
        clean.setValue(
          request.value(forHTTPHeaderField: "Content-Type"), forHTTPHeaderField: "Content-Type")
      }
      completionHandler(clean)
    } else {
      completionHandler(request)
    }
  }
}

func registerTransfers(_ r: inout AppletRegistry) {
  r.group([
    "ssh profile|user@host[:port] [command ...]", "thyra server", "open path", "pbcopy", "pbpaste",
    "curl [-sIL] [-X method] [-H header] [-d data] [-o file] URL",
    "wget [-sIL] [-H header] [-d data] [-O file] URL",
    "base64 [-d] [file]", "sha256sum [file ...]", "md5sum [file ...]", "hexdump [-C] [file]",
    "xxd [file]",
  ]) { name, args, c in
    switch name {
    case "ssh", "thyra", "open", "pbcopy", "pbpaste":
      guard let host = c.host else { throw ShellFailure("\(name) requires an app host") }
      switch name {
      case "ssh", "thyra":
        try requireArgs(args, 1, name == "thyra" ? 1 : .max, usage: c.registry[name]?.usage ?? name)
        let kind: SessionDescriptor.Kind = name == "ssh" ? .ssh : .thyra
        let command = args.count > 1 ? args.dropFirst().joined(separator: " ") : nil
        let descriptor = try await host.resolveSession(
          kind: kind, destination: args[0], command: command)
        guard descriptor.kind == kind else {
          throw ShellFailure("host returned wrong session kind")
        }
        await c.openSession(descriptor)
      case "open":
        try requireArgs(args, 1, 1, usage: "open path")
        try await host.openFile(c.files.hostURL(c.path(args[0])))
      case "pbcopy":
        try await host.writePasteboard(String(decoding: c.stdin.collect(), as: UTF8.self))
      default: try await c.stdout.print(host.readPasteboard())
      }
    case "curl", "wget":
      let o = try RequestOptions(args, wget: name == "wget")
      let policy = RedirectPolicy(follow: o.follow)
      let config = URLSessionConfiguration.ephemeral
      config.httpCookieStorage = nil
      config.urlCredentialStorage = nil
      let session = URLSession(configuration: config)
      defer { session.invalidateAndCancel() }
      let (bytes, response) = try await session.bytes(for: o.request, delegate: policy)
      guard let http = response as? HTTPURLResponse else {
        throw ShellFailure("expected HTTP response")
      }
      if name == "wget" && !(200..<300).contains(http.statusCode) {
        throw ShellFailure("HTTP \(http.statusCode)")
      }
      func download(_ output: ShellOutput) async throws {
        if o.headersOnly {
          try await output.print("HTTP \(http.statusCode)\r\n")
          for (k, v) in http.allHeaderFields { try await output.print("\(k): \(v)\r\n") }
          try await output.print("\r\n")
          return
        }
        var data = Data()
        for try await byte in bytes {
          data.append(byte)
          if data.count == 32 * 1024 {
            try await output.write(data)
            data.removeAll(keepingCapacity: true)
          }
        }
        if !data.isEmpty { try await output.write(data) }
      }
      if let path = o.output, path != "-" {
        try await atomicWrite(c.path(path), files: c.files, body: download)
      } else {
        try await download(c.stdout)
      }
    case "sha256sum", "md5sum":
      for arg in args.isEmpty ? ["-"] : args {
        let input = try c.input(arg)
        let digest: [UInt8]
        if name == "sha256sum" {
          digest = try await hash(SHA256(), input)
        } else {
          digest = try await hash(Insecure.MD5(), input)
        }
        try await c.stdout.print(digest.map { String(format: "%02x", $0) }.joined() + "  \(arg)\n")
      }
    case "base64":
      let o = try Options(args, flags: "dD")
      try requireArgs(o.args, 0, 1, usage: "base64 [-d] [file]")
      try await base64(c.input(o.args.first ?? "-"), output: c.stdout, decode: !o.flags.isEmpty)
    case "hexdump", "xxd":
      let o = try Options(args, flags: "C")
      try requireArgs(o.args, 0, 1, usage: "\(name) [file]")
      let input = try c.input(o.args.first ?? "-")
      var remaining = Data()
      var offset = 0
      func emit(_ row: Data) async throws {
        let pairs = row.map { String(format: "%02x", $0) }
        let hex =
          name == "xxd"
          ? stride(from: 0, to: pairs.count, by: 2).map {
            pairs[$0..<min($0 + 2, pairs.count)].joined()
          }.joined(separator: " ") : pairs.joined(separator: " ")
        let ascii = String(decoding: row.map { (32...126).contains($0) ? $0 : 46 }, as: UTF8.self)
        let suffix = name == "xxd" ? "  \(ascii)" : "  |\(ascii)|"
        try await c.stdout.print(
          String(format: "%08llx", Int64(offset)) + (name == "xxd" ? ": " : "  ")
            + hex.padding(toLength: name == "xxd" ? 39 : 47, withPad: " ", startingAt: 0) + suffix
            + "\n")
        offset += row.count
      }
      while let data = try await input.read() {
        remaining.append(data)
        while remaining.count >= 16 {
          try await emit(remaining.prefix(16))
          remaining = remaining.dropFirst(16)
        }
      }
      if !remaining.isEmpty { try await emit(remaining) }
      if name == "hexdump" { try await c.stdout.print(String(format: "%08llx\n", Int64(offset))) }
    default: break
    }
    return 0
  }
}
private func hash<H: HashFunction>(_ initial: H, _ input: ShellInput) async throws -> [UInt8] {
  var hasher = initial
  while let data = try await input.read() {
    try Task.checkCancellation()
    hasher.update(data: data)
  }
  return Array(hasher.finalize())
}
func base64(_ input: ShellInput, output: ShellOutput, decode: Bool) async throws {
  var pending = Data()
  var ended = false
  while let chunk = try await input.read() {
    if decode {
      let bytes = chunk.filter { ![9, 10, 13, 32].contains($0) }
      if ended && !bytes.isEmpty { throw ShellFailure("trailing base64 data") }
      pending.append(bytes)
    } else {
      pending.append(chunk)
    }
    let block = decode ? 4 : 3
    let n = pending.count / block * block
    if n == 0 { continue }
    let batch = pending.prefix(n)
    if decode {
      if let pad = batch.firstIndex(of: 61) {
        guard batch.distance(from: pad, to: batch.endIndex) <= 2,
          batch[pad...].allSatisfy({ $0 == 61 }), n == pending.count
        else { throw ShellFailure("invalid base64 padding") }
        ended = true
      }
      guard let decoded = Data(base64Encoded: batch) else { throw ShellFailure("invalid base64") }
      try await output.write(decoded)
    } else {
      try await output.write(batch.base64EncodedData())
    }
    pending = Data(pending.dropFirst(n))
  }
  if decode {
    if !pending.isEmpty { throw ShellFailure("incomplete base64 input") }
  } else {
    if !pending.isEmpty { try await output.write(pending.base64EncodedData()) }
    try await output.print("\n")
  }
}
