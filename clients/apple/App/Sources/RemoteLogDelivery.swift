import Foundation

enum RemoteLogEndpoint {
    static let standard = "https://kitu.tail104cf.ts.net:9448/log"

    static func parse(_ text: String) -> URL? {
        guard text.utf8.count <= 1024,
            let parts = URLComponents(string: text, encodingInvalidCharacters: false),
            parts.scheme?.lowercased() == "https", parts.host?.isEmpty == false,
            parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
            (1...65535).contains(parts.port ?? 443)
        else { return nil }
        return parts.url
    }
}

struct RemoteLogBackoff {
    private var seconds = 2

    mutating func failure() -> Int {
        defer { seconds = min(300, seconds * 2) }
        return seconds
    }

    mutating func reset() { seconds = 2 }
}

/// The only owner of SQLite and the upload task. Inserts can continue during a request;
/// only records up through the last row in the acknowledged batch are marked sent.
actor RemoteLogDelivery {
    typealias Post = @Sendable (URL, Data) async throws -> Int
    private let file: URL
    private let context: RemoteLogContext
    private let post: Post
    private let pause: @Sendable (Int) async throws -> Void
    private let report: @Sendable (String) -> Void
    private var store: RemoteLogStore?
    private var endpoint: URL?
    private var backoff = RemoteLogBackoff()
    private var worker: Task<Void, Never>?

    init(file: URL, context: RemoteLogContext, post: @escaping Post = RemoteLogDelivery.upload,
        pause: @escaping @Sendable (Int) async throws -> Void = { try await Task.sleep(for: .seconds($0)) },
        report: @escaping @Sendable (String) -> Void) {
        self.file = file
        self.context = context
        self.post = post
        self.pause = pause
        self.report = report
    }

    static func upload(_ url: URL, body: Data) async throws -> Int {
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.httpBody = body
        request.setValue("application/x-ndjson", forHTTPHeaderField: "Content-Type")
        let (bytes, response) = try await DebugHTTP.session.bytes(for: request)
        defer { bytes.task.cancel() }
        guard let response = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        return response.statusCode
    }

    private func database() throws -> RemoteLogStore {
        if let store { return store }
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        let db = try RemoteLogStore(file: file)
        try db.selectDestination(endpoint)
        store = db
        return db
    }

    func configure(_ url: URL?) {
        worker?.cancel()
        worker = nil
        endpoint = url
        backoff.reset()
        store = nil
        do {
            _ = try database()
            report(url == nil ? "Off" : "Waiting for events")
            schedule()
        } catch { report("Local log unavailable") }
    }

    func record(_ event: RemoteLogEvent) {
        do {
            try database().append(context.encode(event), destination: endpoint)
            schedule()
        } catch { report("Could not save event") }
    }

    func export() throws -> Data { try database().export() }

    private func schedule(after seconds: Int = 2) {
        guard endpoint != nil, worker == nil else { return }
        worker = Task(priority: .utility) { [weak self, pause] in
            do { try await pause(seconds) } catch { return }
            await self?.flush()
        }
    }

    private func flush() async {
        guard !Task.isCancelled, let endpoint else { return }
        var failure: String?
        do {
            let batch = try database().batch()
            if batch.count == 0 {
                worker = nil
                return
            }
            let status = try await post(endpoint, batch.body)
            guard !Task.isCancelled else { return }
            if (200...299).contains(status) {
                try database().acknowledge(through: batch.through)
                backoff.reset()
                report("Sent \(batch.count) at \(Date.now.formatted(date: .abbreviated, time: .standard))")
            } else {
                failure = "HTTP \(status)"
            }
        } catch {
            guard !Task.isCancelled else { return }
            failure = error is RemoteLogStore.Failure ? "Local log unavailable" : "Network error \((error as NSError).code)"
        }
        worker = nil
        if let failure {
            let seconds = backoff.failure()
            report("\(failure). Retrying in \(seconds)s")
            schedule(after: seconds)
        } else {
            schedule(after: 0)
        }
    }
}
