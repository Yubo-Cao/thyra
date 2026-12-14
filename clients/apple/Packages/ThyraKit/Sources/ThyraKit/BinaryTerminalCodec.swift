import Compression
import Foundation

extension ThyraRPC.TerminalHistoryViewport: @retroactive Equatable {
    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.revision == rhs.revision &&
            lhs.top == rhs.top &&
            lhs.total == rhs.total &&
            lhs.cols == rhs.cols &&
            lhs.rows == rhs.rows
    }
}

struct DecodedBinaryFrame: Sendable, Equatable {
    let connectionID: String
    let terminalID: String
    let width: Int
    let height: Int
    let full: Bool
    let follow: Bool
    let mouseReporting: Bool
    let linkFrame: String?
    let history: ThyraRPC.TerminalHistoryViewport?
    let frameSeq: Int?
    let baseSeq: Int?
    let chunkIndex: Int?
    let chunkTotal: Int?
    let dictReset: Bool
    let bytes: Data
}

enum BinaryTerminalCodec {
    enum Failure: Error { case invalidHeader, invalidDeflate, invalidAck }

    private struct Cursor {
        let data: Data
        var offset: Int

        mutating func byte() throws -> Int {
            guard offset < data.endIndex else { throw Failure.invalidHeader }
            defer { offset += 1 }
            return Int(data[offset])
        }

        mutating func u16() throws -> Int {
            let high = try byte()
            return try (high << 8) | byte()
        }

        mutating func u32() throws -> Int {
            let high = try u16()
            return try (high << 16) | u16()
        }

        mutating func string() throws -> String {
            let length = try byte()
            guard length <= data.endIndex - offset,
                  let value = String(data: data[offset..<(offset + length)], encoding: .utf8)
            else { throw Failure.invalidHeader }
            offset += length
            return value
        }
    }

    /// Parse routing metadata first so a bad payload can be resynced independently.
    struct Packet {
        let connectionID: String
        let terminalID: String
        private let flags: Int
        private let ext: Int
        private let width: Int
        private let height: Int
        private let frameSeq: Int?
        private let baseSeq: Int?
        private let chunkIndex: Int?
        private let chunkTotal: Int?
        private let linkFrame: String?
        private let history: ThyraRPC.TerminalHistoryViewport?
        private let payload: Data

        init(_ data: Data) throws {
            var cursor = Cursor(data: data, offset: data.startIndex)
            guard try cursor.byte() == 1 else { throw Failure.invalidHeader }
            flags = try cursor.byte()
            ext = flags & 0x80 != 0 ? try cursor.byte() : 0
            guard ext & ~15 == 0 else { throw Failure.invalidHeader }
            width = try cursor.u16()
            height = try cursor.u16()
            connectionID = try cursor.string()
            terminalID = try cursor.string()
            guard !connectionID.isEmpty, !terminalID.isEmpty else { throw Failure.invalidHeader }
            frameSeq = flags & 0x10 != 0 ? try cursor.u32() : nil
            baseSeq = flags & 0x20 != 0 ? try cursor.u32() : nil
            if flags & 0x40 != 0 {
                let index = try cursor.u16()
                let total = try cursor.u16()
                guard index < total else { throw Failure.invalidHeader }
                chunkIndex = index
                chunkTotal = total
            } else {
                chunkIndex = nil
                chunkTotal = nil
            }
            linkFrame = ext & 2 != 0 ? try cursor.string() : nil
            if ext & 8 != 0 {
                let revision = try cursor.u32()
                let top = try cursor.u32()
                let total = try cursor.u32()
                let cols = try cursor.u16()
                let rows = try cursor.u16()
                history = .init(revision: revision, top: top, total: total, cols: cols, rows: rows)
            } else {
                history = nil
            }
            payload = data[cursor.offset...]
        }

        func decode(using dictionary: inout ThyraDictLZ) throws -> DecodedBinaryFrame {
            let reset = ext & 4 != 0
            let stream = flags & 4 != 0 ? try inflateRaw(payload) : payload
            let bytes = try dictionary.apply(stream, compressed: flags & 8 != 0,
                                             seq: frameSeq, baseSeq: baseSeq, reset: reset)
            return DecodedBinaryFrame(connectionID: connectionID, terminalID: terminalID,
                                      width: width, height: height, full: flags & 1 != 0, follow: flags & 2 != 0,
                                      mouseReporting: ext & 1 != 0, linkFrame: linkFrame, history: history,
                                      frameSeq: frameSeq, baseSeq: baseSeq, chunkIndex: chunkIndex,
                                      chunkTotal: chunkTotal, dictReset: reset, bytes: bytes)
        }
    }

    static func encodeAck(connectionID: String, terminalID: String, seq: Int?, generation: Int?, resync: Bool) throws -> Data {
        var flags: UInt8 = resync ? 1 : 0
        if seq != nil { flags |= 2 }
        if generation != nil { flags |= 4 }
        var packet = Data([2, flags])
        for case let number? in [seq, generation] {
            guard let value = UInt32(exactly: number) else { throw Failure.invalidAck }
            withUnsafeBytes(of: value.bigEndian) { packet.append(contentsOf: $0) }
        }
        for id in [connectionID, terminalID] {
            guard !id.isEmpty, let length = UInt8(exactly: id.utf8.count) else { throw Failure.invalidAck }
            packet.append(length)
            packet.append(contentsOf: id.utf8)
        }
        return packet
    }

    /// Compression's ZLIB stream consumes raw RFC 1951, without a zlib wrapper.
    private static func inflateRaw(_ data: Data) throws -> Data {
        guard !data.isEmpty else { throw Failure.invalidDeflate }
        return try data.withUnsafeBytes { (source: UnsafeRawBufferPointer) -> Data in
            guard let src = source.bindMemory(to: UInt8.self).baseAddress else { throw Failure.invalidDeflate }
            return try withUnsafeTemporaryAllocation(of: UInt8.self, capacity: 16_384) { scratch in
                guard let dst = scratch.baseAddress else { throw Failure.invalidDeflate }
                var stream = compression_stream(dst_ptr: dst, dst_size: 0, src_ptr: src, src_size: 0, state: nil)
                guard compression_stream_init(&stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK
                else { throw Failure.invalidDeflate }
                defer { compression_stream_destroy(&stream) }
                stream.src_ptr = src
                stream.src_size = source.count
                var result = Data()
                while true {
                    let remaining = stream.src_size
                    stream.dst_ptr = dst
                    stream.dst_size = scratch.count
                    let status = compression_stream_process(&stream, Int32(COMPRESSION_STREAM_FINALIZE.rawValue))
                    let written = scratch.count - stream.dst_size
                    guard written <= ThyraDictLZ.maxOutputBytes - result.count else { throw ThyraDictLZ.Failure.tooLarge }
                    result.append(dst, count: written)
                    if status == COMPRESSION_STATUS_END {
                        guard stream.src_size == 0 else { throw Failure.invalidDeflate }
                        return result
                    }
                    guard status == COMPRESSION_STATUS_OK, written > 0 || stream.src_size < remaining else {
                        throw Failure.invalidDeflate
                    }
                }
            }
        }
    }
}
