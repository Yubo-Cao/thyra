import Foundation
import SessionKit
import Testing
import ThyraKit

@Test func restrictCollectorURLs() {
    #expect(RemoteLogEndpoint.parse(RemoteLogEndpoint.standard)?.port == 9448)
    #expect(RemoteLogEndpoint.parse("https://example.org/collect")?.path == "/collect")
    for invalid in ["", "file:///tmp/log", "http://example.org", "https:///log", "https://user:pass@host/log",
        "https://host/log?token=x", "https://host/#x", "https://host:65536/log", "https://host:0/log",
        "https://a b/log", "https://host/" + String(repeating: "x", count: 1024)] {
        #expect(RemoteLogEndpoint.parse(invalid) == nil)
    }
}

@Test func boundedJSONLineHasSessionAndClock() throws {
    let context = RemoteLogContext(device: "Test\niPad", build: "192")
    let id = UUID()
    let encoded = try context.encode(.init(name: "session.ready", date: Date(timeIntervalSince1970: 1.5),
        session: id, kind: .ssh, duration: .microseconds(1250)))
    #expect(!encoded.contains(10))
    let json = try #require(try JSONSerialization.jsonObject(with: encoded) as? [String: Any])
    #expect(json["device"] as? String == "Test\niPad")
    #expect(json["build"] as? String == "192")
    #expect(json["session"] as? String == id.uuidString)
    #expect(json["launch"] as? String == context.launch.uuidString)
    #expect(json["kind"] as? String == "ssh")
    #expect(json["timestamp"] as? String == "1970-01-01T00:00:01.500Z")
    #expect(json["duration_ms"] as? Double == 1.25)
    #expect(json["event"] as? String == "session.ready")
    let long = RemoteLogContext(device: String(repeating: "\u{1}", count: 10000), build: "1")
    #expect(try long.encode(.init(name: "scene.active")).count < RemoteLogStore.maxLine)
}

@Test func neverLogTerminalPayloadsOrStatusDetails() async {
    let id = UUID()
    var events = Logger.events.stream.makeAsyncIterator()
    Logger.receive(.output(Data("secret".utf8)), session: id)
    Logger.receive(.title("secret"), session: id)
    Logger.receive(.status("Reconnecting: secret"), session: id)
    Logger.receive(.status("secret"), session: id)
    Logger.receive(.status(nil), session: id)
    Logger.receive(.exited(code: 3, reason: "secret"), session: id)
    for name in ["session.reconnecting", "session.status", "session.connected", "session.exited"] {
        let event = await events.next()
        #expect(event?.session == id)
        #expect(event.map { String(describing: $0.name) } == name)
    }
}

@Test func batchLimitsAndEvictionDuringRequest() throws {
    let file = URL.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: file) }
    let db = try RemoteLogStore(file: file, capacity: 3)
    let url = try #require(RemoteLogEndpoint.parse(RemoteLogEndpoint.standard))
    for n in 1...3 { try db.append(Data("{\"n\":\(n)}".utf8), destination: url) }
    let batch = try db.batch(byteLimit: 16)
    #expect(batch.count == 2)
    #expect(try db.batch(lineLimit: 1).count == 1)
    #expect(try db.batch(byteLimit: 15).count == 1)
    #expect(batch.body == Data("{\"n\":1}\n{\"n\":2}\n".utf8))
    try db.append(Data("{}".utf8), destination: url)
    try db.acknowledge(through: batch.through)
    #expect(try db.batch().body == Data("{\"n\":3}\n{}\n".utf8))
    #expect(try db.export() == Data("{\"n\":2}\n{\"n\":3}\n{}\n".utf8))
    for bad in [Data(), Data([10]), Data(repeating: 120, count: RemoteLogStore.maxLine + 1)] {
        #expect(throws: RemoteLogStore.Failure.self) { try db.append(bad, destination: nil) }
    }
}

@Test func persistPendingAndKeepOtherDestinationsLocal() throws {
    let file = URL.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: file) }
    let url = try #require(RemoteLogEndpoint.parse(RemoteLogEndpoint.standard))
    do {
        let db = try RemoteLogStore(file: file)
        try db.append(Data("{}".utf8), destination: url)
        try db.append(Data("{}".utf8), destination: nil)
    }
    let reopened = try RemoteLogStore(file: file)
    try reopened.selectDestination(url)
    #expect(try reopened.batch().count == 1)
    try reopened.selectDestination(URL(string: "https://test.invalid/log"))
    #expect(try reopened.batch().count == 0)
    try reopened.append(Data("{}".utf8), destination: url)
    try reopened.selectDestination(nil)
    try reopened.selectDestination(url)
    #expect(try reopened.batch().count == 0)
    #expect(try reopened.export() == Data("{}\n{}\n{}\n".utf8))
}

@Test func backoffCapsAndResets() {
    var backoff = RemoteLogBackoff()
    #expect((0..<11).map { _ in backoff.failure() } == [2, 4, 8, 16, 32, 64, 128, 256, 300, 300, 300])
    backoff.reset()
    #expect(backoff.failure() == 2)
}

private actor FakeCollector {
    var requests: [Data] = []
    func post(_ body: Data) throws -> Int {
        requests.append(body)
        if requests.count == 1 { throw URLError(.timedOut) }
        return requests.count == 2 ? 503 : 204
    }
}

@Test func retryIdenticalBatchThenAcknowledge() async throws {
    let file = URL.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: file) }
    let url = try #require(RemoteLogEndpoint.parse(RemoteLogEndpoint.standard))
    let collector = FakeCollector()
    let statuses = AsyncStream.makeStream(of: String.self)
    let sender = RemoteLogDelivery(file: file, context: .init(device: "Test", build: "1"),
        post: { _, body in try await collector.post(body) }, pause: { _ in },
        report: { statuses.continuation.yield($0) })
    await sender.configure(url)
    await sender.record(.init(name: "test"))
    var messages = statuses.stream.makeAsyncIterator()
    _ = await messages.next()
    #expect(await messages.next()?.contains("Retrying in 2s") == true)
    #expect(await messages.next()?.contains("Retrying in 4s") == true)
    #expect(await messages.next()?.hasPrefix("Sent 1") == true)
    let body = try await sender.export()
    #expect(await collector.requests == [body, body, body])
    #expect(try RemoteLogStore(file: file).batch().count == 0)
    await sender.configure(nil)
    await sender.record(.init(name: "local"))
    #expect(try await sender.export().split(separator: 10).count == 2)
}

@Test func diagnosticFieldsExcludeServerTextAndURLs() throws {
    let error = NSError(domain: NSURLErrorDomain, code: NSURLErrorNetworkConnectionLost,
        userInfo: [NSLocalizedDescriptionKey: "secret", NSURLErrorFailingURLErrorKey: URL(string: "https://secret")!])
    let failure = ThyraDiagnostic.Failure(error)
    let context = RemoteLogContext(device: "Test", build: "1")
    let line = try context.encode(.init(name: "session.reconnecting", code: failure.code,
        reason: "receive", failure: failure, retry: .seconds(2), grid: .default, closeCode: 1001))
    let json = try #require(try JSONSerialization.jsonObject(with: line) as? [String: Any])
    #expect(json["reason"] as? String == "receive")
    #expect(json["error_domain"] as? String == NSURLErrorDomain)
    #expect(json["code"] as? Int == NSURLErrorNetworkConnectionLost)
    #expect(json["error_description"] as? String == failure.description)
    #expect(json["retry_ms"] as? Int == 2000)
    #expect(json["websocket_close"] as? Int == 1001)
    #expect(json["columns"] as? Int == 80)
    #expect(json["rows"] as? Int == 24)
    #expect(!String(decoding: line, as: UTF8.self).contains("secret"))
    #expect(!ThyraDiagnostic.Failure(ThyraRPC.RpcError(message: "secret")).description.contains("secret"))
}
