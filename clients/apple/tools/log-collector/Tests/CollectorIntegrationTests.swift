import Foundation
import Testing

/// Exercise URLSession's actual POST framing against the Python service on an ephemeral loopback port.
@Test(.timeLimit(.minutes(1))) func postAndTail() async throws {
    let directory = URL.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let process = Process()
    process.currentDirectoryURL = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    process.executableURL = URL(filePath: "/usr/bin/env")
    process.arguments = ["python3", "-B", "-u", "-c", """
        import sys
        from pathlib import Path
        from collector import Collector
        with Collector(0, Path(sys.argv[1])) as server:
            print(server.server_port)
            server.serve_forever()
        """, directory.path]
    let pipe = Pipe()
    process.standardOutput = pipe
    try process.run()
    defer {
        if process.isRunning { process.terminate() }
        process.waitUntilExit()
    }
    let line = String(decoding: pipe.fileHandleForReading.availableData, as: UTF8.self)
    let port = try #require(Int(line.trimmingCharacters(in: .whitespacesAndNewlines)))
    let base = try #require(URL(string: "http://127.0.0.1:\(port)"))
    let context = RemoteLogContext(device: "Test", build: "123")
    var body = try context.encode(.init(name: "app.launch"))
    body.append(10)
    body.append(try context.encode(.init(name: "scene.active")))
    body.append(10)
    #expect(try await RemoteLogDelivery.upload(base.appending(path: "log"), body: body) == 204)
    let (tail, _) = try await URLSession.shared.data(from: base.appending(path: "tail"))
    #expect(tail == body)
}
