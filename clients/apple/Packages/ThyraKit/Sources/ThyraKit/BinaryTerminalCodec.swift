import Compression
import Foundation

extension ThyraRPC.TerminalHistoryViewport: Equatable {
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
    enum Failure: Error { case invalidHeader, invalidDeflate, invalidAck, invalidEnvelope }
    static let maxEnvelopeOutputBytes = 16 * 1024 * 1024
    static let outboundEnvelopeMinBytes = 256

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
            guard ext & ~0x3f == 0 else { throw Failure.invalidHeader }
            let outerBits = ext & 0x30
            // iOS supports raw-deflate (flags & 4) and native Brotli (ext & 0x10).
            guard outerBits == 0 || outerBits == 0x10 else { throw Failure.invalidHeader }
            guard outerBits == 0 || flags & 4 == 0 else { throw Failure.invalidHeader }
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
            let stream: Data
            if ext & 0x10 != 0 {
                stream = try decompress(payload, algorithm: COMPRESSION_BROTLI, maxOutputBytes: ThyraDictLZ.maxOutputBytes)
            } else if flags & 4 != 0 {
                stream = try decompress(payload, algorithm: COMPRESSION_ZLIB, maxOutputBytes: ThyraDictLZ.maxOutputBytes)
            } else {
                stream = payload
            }
            let bytes = try dictionary.apply(stream, compressed: flags & 8 != 0,
                                             seq: frameSeq, baseSeq: baseSeq, reset: reset)
            return DecodedBinaryFrame(connectionID: connectionID, terminalID: terminalID,
                                      width: width, height: height, full: flags & 1 != 0, follow: flags & 2 != 0,
                                      mouseReporting: ext & 1 != 0, linkFrame: linkFrame, history: history,
                                      frameSeq: frameSeq, baseSeq: baseSeq, chunkIndex: chunkIndex,
                                      chunkTotal: chunkTotal, dictReset: reset, bytes: bytes)
        }
    }

    /// Decode a bidirectional 0x03 compressed UTF-8 JSON envelope (`1 = deflateRaw`, `2 = brotli`).
    static func decodeEnvelope(_ data: Data) throws -> Data {
        guard data.count >= 2, data[data.startIndex] == 3 else { throw Failure.invalidEnvelope }
        let codec = data[data.index(after: data.startIndex)]
        let payload = data[data.index(data.startIndex, offsetBy: 2)...]
        switch codec {
        case 1:
            return try decompress(payload, algorithm: COMPRESSION_ZLIB, maxOutputBytes: maxEnvelopeOutputBytes)
        case 2:
            return try decompress(payload, algorithm: COMPRESSION_BROTLI, maxOutputBytes: maxEnvelopeOutputBytes)
        default:
            throw Failure.invalidEnvelope
        }
    }

    /// Wrap a large outbound JSON payload in a 0x03 Brotli envelope when strictly smaller.
    static func encodeEnvelope(_ json: Data) -> Data? {
        guard json.count >= outboundEnvelopeMinBytes,
              let compressed = compress(json, algorithm: COMPRESSION_BROTLI),
              compressed.count + 2 < json.count
        else { return nil }
        var packet = Data(capacity: compressed.count + 2)
        packet.append(3)
        packet.append(2)
        packet.append(compressed)
        return packet
    }

    /// Wrap bytes in an RFC 1952 gzip container using native raw DEFLATE when strictly smaller.
    static func gzipIfSmaller(_ data: Data) -> Data? {
        guard data.count >= 256,
              let deflated = compress(data, algorithm: COMPRESSION_ZLIB),
              deflated.count + 18 < data.count
        else { return nil }
        var out = Data(capacity: deflated.count + 18)
        out.append(contentsOf: [0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff])
        out.append(deflated)
        let crc = crc32(data)
        let size = UInt32(truncatingIfNeeded: data.count)
        withUnsafeBytes(of: crc.littleEndian) { out.append(contentsOf: $0) }
        withUnsafeBytes(of: size.littleEndian) { out.append(contentsOf: $0) }
        return out
    }

    private static func crc32(_ data: Data) -> UInt32 {
        var crc: UInt32 = 0xffff_ffff
        for byte in data {
            crc ^= UInt32(byte)
            for _ in 0..<8 {
                crc = (crc & 1) != 0 ? (crc >> 1) ^ 0xedb8_8320 : (crc >> 1)
            }
        }
        return ~crc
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

    /// Stream-decompress raw RFC 1951 (`COMPRESSION_ZLIB`) or RFC 7932 (`COMPRESSION_BROTLI`).
    static func decompress(_ data: Data, algorithm: compression_algorithm, maxOutputBytes: Int) throws -> Data {
        guard !data.isEmpty else { throw Failure.invalidDeflate }
        return try data.withUnsafeBytes { (source: UnsafeRawBufferPointer) -> Data in
            guard let src = source.bindMemory(to: UInt8.self).baseAddress else { throw Failure.invalidDeflate }
            return try withUnsafeTemporaryAllocation(of: UInt8.self, capacity: 16_384) { scratch in
                guard let dst = scratch.baseAddress else { throw Failure.invalidDeflate }
                var stream = compression_stream(dst_ptr: dst, dst_size: 0, src_ptr: src, src_size: 0, state: nil)
                guard compression_stream_init(&stream, COMPRESSION_STREAM_DECODE, algorithm) == COMPRESSION_STATUS_OK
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
                    guard written <= maxOutputBytes - result.count else { throw ThyraDictLZ.Failure.tooLarge }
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

    /// Stream-compress bytes with Apple native `Compression.framework` (`COMPRESSION_BROTLI` / `COMPRESSION_ZLIB`).
    static func compress(_ data: Data, algorithm: compression_algorithm) -> Data? {
        guard !data.isEmpty else { return nil }
        return data.withUnsafeBytes { (source: UnsafeRawBufferPointer) -> Data? in
            guard let src = source.bindMemory(to: UInt8.self).baseAddress else { return nil }
            return withUnsafeTemporaryAllocation(of: UInt8.self, capacity: 16_384) { scratch in
                guard let dst = scratch.baseAddress else { return nil }
                var stream = compression_stream(dst_ptr: dst, dst_size: 0, src_ptr: src, src_size: 0, state: nil)
                guard compression_stream_init(&stream, COMPRESSION_STREAM_ENCODE, algorithm) == COMPRESSION_STATUS_OK
                else { return nil }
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
                    result.append(dst, count: written)
                    if status == COMPRESSION_STATUS_END { return result }
                    guard status == COMPRESSION_STATUS_OK, written > 0 || stream.src_size < remaining else { return nil }
                }
            }
        }
    }
}
