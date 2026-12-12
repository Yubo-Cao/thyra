import Foundation
import SQLite3

/// Confined to the delivery actor. One transaction inserts a line and evicts the oldest record.
final class RemoteLogStore {
    struct Failure: Error { let code: Int32 }

    private let db: OpaquePointer
    static let capacity = 1024
    static let maxLine = 4096

    init(file: URL, capacity: Int = RemoteLogStore.capacity) throws {
        var database: OpaquePointer?
        let result = sqlite3_open(file.path, &database)
        guard result == SQLITE_OK, let database else {
            sqlite3_close(database)
            throw Failure(code: result)
        }
        db = database
        try execute("""
            CREATE TABLE IF NOT EXISTS records (
                id INTEGER PRIMARY KEY AUTOINCREMENT, line BLOB NOT NULL, pending TEXT);
            CREATE TRIGGER IF NOT EXISTS trim_records AFTER INSERT ON records BEGIN
                DELETE FROM records WHERE id <= NEW.id - \(capacity);
            END;
            """)
    }

    deinit { sqlite3_close(db) }

    private func execute(_ sql: String) throws {
        let code = sqlite3_exec(db, sql, nil, nil, nil)
        guard code == SQLITE_OK else { throw Failure(code: code) }
    }

    private func statement<T>(_ sql: String, _ body: (OpaquePointer) throws -> T) throws -> T {
        var stmt: OpaquePointer?
        let code = sqlite3_prepare_v2(db, sql, -1, &stmt, nil)
        guard code == SQLITE_OK, let stmt else { throw Failure(code: code) }
        defer { sqlite3_finalize(stmt) }
        return try body(stmt)
    }

    private func bind(_ endpoint: URL?, to stmt: OpaquePointer, at index: Int32) throws {
        let result = sqlite3_bind_text(stmt, index, endpoint?.absoluteString, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        guard result == SQLITE_OK else { throw Failure(code: result) }
    }

    /// Never forward retained records to a different collector or replay local-only records.
    func selectDestination(_ endpoint: URL?) throws {
        try statement("UPDATE records SET pending=NULL WHERE pending IS NOT NULL AND pending IS NOT ?") { stmt in
            try bind(endpoint, to: stmt, at: 1)
            let result = sqlite3_step(stmt)
            guard result == SQLITE_DONE else { throw Failure(code: result) }
        }
    }

    func append(_ line: Data, destination: URL?) throws {
        guard !line.isEmpty, line.count <= Self.maxLine, !line.contains(10) else { throw Failure(code: SQLITE_MISMATCH) }
        try statement("INSERT INTO records(line,pending) VALUES (?,?)") { stmt in
            try bind(destination, to: stmt, at: 2)
            try line.withUnsafeBytes { bytes in
                // SQLite uses the buffer only through this step, before withUnsafeBytes returns.
                let bind = sqlite3_bind_blob(stmt, 1, bytes.baseAddress, Int32(bytes.count), nil)
                guard bind == SQLITE_OK else { throw Failure(code: bind) }
                defer { sqlite3_clear_bindings(stmt) }
                let result = sqlite3_step(stmt)
                guard result == SQLITE_DONE else { throw Failure(code: result) }
            }
        }
    }

    struct Batch {
        var body = Data()
        var count = 0
        var through: Int64 = 0
    }

    func batch(pendingOnly: Bool = true, byteLimit: Int = 32 * 1024, lineLimit: Int = 64) throws -> Batch {
        let filter = pendingOnly ? " WHERE pending IS NOT NULL" : ""
        return try statement("SELECT id,line FROM records\(filter) ORDER BY id LIMIT \(lineLimit)") { stmt in
            var batch = Batch()
            while true {
                let code = sqlite3_step(stmt)
                if code == SQLITE_DONE { break }
                guard code == SQLITE_ROW, let bytes = sqlite3_column_blob(stmt, 1) else { throw Failure(code: code) }
                let count = Int(sqlite3_column_bytes(stmt, 1))
                guard batch.body.count + count + 1 <= byteLimit else { break }
                batch.body.append(bytes.assumingMemoryBound(to: UInt8.self), count: count)
                batch.body.append(10)
                batch.count += 1
                batch.through = sqlite3_column_int64(stmt, 0)
            }
            return batch
        }
    }

    func acknowledge(through id: Int64) throws {
        try execute("UPDATE records SET pending=NULL WHERE pending IS NOT NULL AND id <= \(id)")
    }

    func export() throws -> Data {
        try batch(pendingOnly: false, byteLimit: Self.capacity * (Self.maxLine + 1), lineLimit: Self.capacity).body
    }
}
