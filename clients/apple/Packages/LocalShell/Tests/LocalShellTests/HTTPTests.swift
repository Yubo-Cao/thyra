import Foundation
import Network
import Testing

@testable import LocalShell

private final class LoopbackServer: Sendable {
  let listener: NWListener
  let queue = DispatchQueue(label: "LocalShellTests.HTTP")
  init() throws {
    let parameters = NWParameters.tcp
    parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
    listener = try NWListener(using: parameters)
  }
  func start() async throws -> Int {
    listener.newConnectionHandler = { [queue] connection in
      connection.start(queue: queue)
      Self.receive(connection, accumulated: Data())
    }
    let (states, updates) = AsyncStream<NWListener.State>.makeStream()
    listener.stateUpdateHandler = { updates.yield($0) }
    listener.start(queue: queue)
    for await state in states {
      if case .ready = state, let port = listener.port { return Int(port.rawValue) }
      if case .failed(let error) = state { throw error }
    }
    throw ShellFailure("listener closed before becoming ready")
  }
  private static func receive(_ connection: NWConnection, accumulated: Data) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 16384) {
      data, _, complete, error in
      let bytes = accumulated + (data ?? Data())
      guard bytes.count < 65536 && error == nil else {
        connection.cancel()
        return
      }
      let separator = Data("\r\n\r\n".utf8)
      guard let end = bytes.range(of: separator) else {
        if complete { connection.cancel() } else { receive(connection, accumulated: bytes) }
        return
      }
      let headers = String(decoding: bytes[..<end.lowerBound], as: UTF8.self)
      let fields = headers.components(separatedBy: "\r\n")
      let length =
        fields.first(where: { $0.lowercased().hasPrefix("content-length:") })
        .flatMap { Int($0.dropFirst(15).trimmingCharacters(in: .whitespaces)) } ?? 0
      let body = bytes[end.upperBound...]
      guard body.count >= length else {
        receive(connection, accumulated: bytes)
        return
      }
      let route = fields.first ?? ""
      let reply: String
      if route.contains(" /redirect ") {
        reply = "302 Found\r\nLocation: /file\r\nContent-Length: 0\r\n\r\n"
      } else {
        let text =
          route.hasPrefix("POST ")
          ? String(decoding: body.prefix(length), as: UTF8.self) : "contents"
        reply =
          "200 OK\r\nX-Shell: loopback\r\nContent-Length: \(text.utf8.count)\r\n\r\n"
          + (route.hasPrefix("HEAD ") ? "" : text)
      }
      connection.send(
        content: Data(("HTTP/1.1 " + reply).utf8),
        completion: .contentProcessed { _ in connection.cancel() })
    }
  }
}

@Test func curlAndWgetUseHTTPStatusHeadersBodiesAndRedirectPolicy() async throws {
  let h = try Home()
  let server = try LoopbackServer()
  defer { server.listener.cancel() }
  let port = try await server.start()
  let base = "http://127.0.0.1:\(port)"
  let r = try await h.evaluate(
    "curl -s \(base)/redirect; curl -Ls -o saved \(base)/redirect; cat saved; curl -d message \(base)/post; wget \(base)/file; cat file"
  )
  #expect(r.err.isEmpty)
  #expect(r.text == "contentsmessagecontents")
  let head = try await h.evaluate("curl -I \(base)/file")
  #expect(head.text.hasPrefix("HTTP 200\r\n"))
  #expect(head.text.lowercased().contains("x-shell: loopback"))
}
