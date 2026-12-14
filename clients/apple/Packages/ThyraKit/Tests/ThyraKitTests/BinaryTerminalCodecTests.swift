import CryptoKit
import Foundation
import Testing
@testable import ThyraKit

struct BinaryTerminalCodecTests {
    @Test func sharedPresetIsBitExact() {
        let preset = ThyraDictLZ.presetDictionary
        let digest = SHA256.hash(data: preset).map { String(format: "%02x", $0) }.joined()
        #expect(preset.count == 1462)
        #expect(digest == "06e03b02fd6fefc78619f93b370c2b0fc59dd91e50063eb6014b978d455c3c96")
    }

    @Test func dictionaryTokensOverlapAndRollBack() throws {
        let raw = Data("abcdefgh".utf8)
        let short = Data([0x94, 7]) // Length eight at distance eight.
        let medium = Data([0xc4, 0, 7])
        let long = Data([0xff, 0xff, 0, 0])
        #expect(try ThyraDictLZ.decode(long, history: Data([65])) == Data(repeating: 65, count: 4099))
        #expect(try ThyraDictLZ.decode(Data([0xc0, 5, 181])) == Data("\u{1b}[0m".utf8))
        var dict = ThyraDictLZ()
        _ = try dict.apply(raw, compressed: false, seq: 1, baseSeq: nil, reset: true)
        _ = try dict.apply(Data(repeating: 66, count: 20_000), compressed: false, seq: 2, baseSeq: 1, reset: false)
        #expect(dict.history == Data(repeating: 66, count: 16_384))
        let rollback = try dict.apply(short, compressed: true, seq: 3, baseSeq: 1, reset: false)
        #expect(rollback == raw)
        #expect(dict.history == raw + raw)
        let branched = try dict.apply(medium, compressed: true, seq: 4, baseSeq: 2, reset: false)
        #expect(branched == Data(repeating: 66, count: 8))
        #expect(throws: ThyraDictLZ.Failure.self) {
            try dict.apply(Data([0xff]), compressed: true, seq: 5, baseSeq: 4, reset: true)
        }
        #expect(dict.history(for: 1) == raw)
        _ = try dict.apply(raw, compressed: false, seq: 5, baseSeq: 99, reset: true)
        #expect(dict.history(for: 1) == nil)
        #expect(dict.history == raw)
        for seq in 6...21 { _ = try dict.apply(raw, compressed: false, seq: seq, baseSeq: seq - 1, reset: false) }
        #expect(dict.history(for: 5) == nil)
        #expect(throws: ThyraDictLZ.Failure.self) {
            try dict.apply(short, compressed: true, seq: 22, baseSeq: 5, reset: false)
        }
    }

    @Test func dictionaryRoundTripsAndRejectsCorruption() throws {
        let base = Data("terminal display history ".utf8)
        for bytes in [Data(), Data([42]), Data(0...255), ThyraDictLZ.presetDictionary,
                      Data(repeating: 65, count: 80_000), Data(String(repeating: "terminal display history ", count: 75).utf8)] {
            let encoded = ThyraDictLZ.encode(bytes, history: base)
            #expect(try ThyraDictLZ.decode(encoded, history: base) == bytes)
        }
        for truncated in [Data([0]), Data([1, 0]), Data([0x80]), Data([0xc0, 0]), Data([0xf0, 0, 0]), Data([0xc0, 255, 255])] {
            #expect(throws: ThyraDictLZ.Failure.self) { try ThyraDictLZ.decode(truncated) }
        }
        let bomb = Data(Array(repeating: [UInt8(255), 255, 0, 0], count: 512).joined())
        #expect(throws: ThyraDictLZ.Failure.self) { try ThyraDictLZ.decode(bomb) }
    }

    @Test func allFourPayloadModesAndEnvelopeFields() throws {
        let hello = Data("hello".utf8)
        // Python zlib.compress(..., wbits=-15) reference vectors.
        let payloads = [hello, Data([203, 72, 205, 201, 201, 7, 0]),
                        Data([4]) + hello, Data([99, 201, 72, 205, 201, 201, 7, 0])]
        for (mode, payload) in payloads.enumerated() {
            var dict = ThyraDictLZ()
            let flags = UInt8(0xf3 | (mode << 2))
            let header = Data([1, flags, 7, 1, 2, 0, 24, 1, 99, 1, 116, 255, 0, 0, 3,
                               0, 0, 0, 9, 0, 0, 0, 3, 2, 0xc3, 0xa9])
            let packet = try BinaryTerminalCodec.Packet(header + payload)
            let frame = try packet.decode(using: &dict)
            #expect(frame.connectionID == "c" && frame.terminalID == "t")
            #expect(frame.width == 258 && frame.height == 24)
            #expect(frame.frameSeq == 0xff00_0003 && frame.baseSeq == 9)
            #expect(frame.chunkIndex == 0 && frame.chunkTotal == 3)
            #expect(frame.full && frame.follow && frame.mouseReporting && frame.dictReset)
            #expect(frame.linkFrame == "é")
            #expect(frame.bytes == hello)
            #expect(dict.history == hello)
            for index in header.indices {
                #expect(throws: BinaryTerminalCodec.Failure.self) { try BinaryTerminalCodec.Packet(header.prefix(index)) }
            }
        }
    }

    @Test func streamingInflateAndBounds() throws {
        var dict = ThyraDictLZ()
        let header = Data([1, 5, 0, 80, 0, 24, 1, 99, 1, 116])
        var encoded = Data([237, 193, 65, 13, 0, 0, 8, 4, 160, 32, 182, 48, 134, 9, 110, 179, 127, 15, 107, 248, 0, 106, 123, 2])
        encoded.append(Data(count: 47))
        encoded.append(contentsOf: [15, 28])
        let packet = try BinaryTerminalCodec.Packet(header + encoded)
        let frame = try packet.decode(using: &dict)
        #expect(frame.bytes == Data("\u{1b}[2J".utf8) + Data(repeating: 88, count: 49_152))
        let invalid = try BinaryTerminalCodec.Packet(header + Data([255]))
        #expect(throws: BinaryTerminalCodec.Failure.self) { try invalid.decode(using: &dict) }
        #expect(throws: BinaryTerminalCodec.Failure.self) {
            try BinaryTerminalCodec.Packet(Data([1, 0, 0, 1, 0, 2, 1, 255, 1, 116]))
        }
        #expect(throws: BinaryTerminalCodec.Failure.self) {
            try BinaryTerminalCodec.Packet(Data([1, 64, 0, 1, 0, 2, 1, 99, 1, 116, 0, 2, 0, 2]))
        }
    }

    @Test func progressiveRepaintAndJSONFallback() throws {
        var stream = TerminalStream()
        var dict = ThyraDictLZ()
        let packet = try BinaryTerminalCodec.Packet(Data([1, 0x51, 0, 80, 0, 24, 1, 99, 1, 116,
                                                         0, 0, 0, 5, 0, 0, 0, 4, 65]))
        let first = try packet.decode(using: &dict)
        #expect(stream.apply(first) == .output(Data([65]), reset: true, sequence: 5))
        #expect(stream.lastSeq == nil)
        #expect(stream.chunkProgress == .init(received: 1, total: 4))
        func chunk(_ index: Int, seq: Int, base: Int) -> ThyraRPC.WireFrame {
            .byteFrame(.init(terminal_id: "t", width: 80, height: 24, full: false,
                             bytes: "Qg==", frame_seq: seq, base_seq: base, chunk_index: index, chunk_total: 3))
        }
        #expect(stream.apply(chunk(1, seq: 6, base: 5)) == .output(Data([66]), reset: false, sequence: 6))
        #expect(stream.apply(chunk(1, seq: 6, base: 5)) == .ignored)
        #expect(stream.chunkProgress == .init(received: 2, total: 3))
        #expect(stream.apply(chunk(2, seq: 7, base: 6)) == .output(Data([66]), reset: false, sequence: 7))
        #expect(stream.lastSeq == 7 && stream.chunkProgress == nil)
        stream.restart(resuming: true)
        #expect(stream.apply(first) == .output(Data([65]), reset: true, sequence: 5))
        #expect(stream.apply(chunk(2, seq: 8, base: 5)) == .resync)
    }

    @Test func compactAckUsesUTF8LengthsAndBigEndianIntegers() throws {
        let ack = try BinaryTerminalCodec.encodeAck(connectionID: "é", terminalID: "t", seq: 0x1234_5678,
                                                    generation: 0xfedc_ba98, resync: false)
        #expect(ack == Data([2, 6, 18, 52, 86, 120, 254, 220, 186, 152, 2, 195, 169, 1, 116]))
        let resync = try BinaryTerminalCodec.encodeAck(connectionID: "c", terminalID: "t", seq: nil,
                                                       generation: nil, resync: true)
        #expect(resync == Data([2, 1, 1, 99, 1, 116]))
        #expect(throws: BinaryTerminalCodec.Failure.self) {
            try BinaryTerminalCodec.encodeAck(connectionID: "c", terminalID: "t", seq: -1, generation: nil, resync: true)
        }
    }

    @Test func decodesLiveBunServerFramesAckAndAdpcmBitForBit() throws {
        // Generated directly by server/src/bridge/terminal-binary.ts, terminal-dict-lz.ts & voice/adpcm.ts.
        let vectors: [(frame: String, expected: String)] = [
            ("ARAAZAAyBWxvY2FsBnRlcm0tMQAAAAEbWzI7NUh4",
             "G1syOzVIeA=="),
            ("ATQAZAAyBWxvY2FsBnRlcm0tMQAAAAIAAAABS8wpyEhUSEotSVRIT8zNTVRISc0pSVRILSjOzMnPU6gCSSQOQTUA",
             "YWxwaGEgYmV0YSBnYW1tYSBkZWx0YSBlcHNpbG9uIHpldGEgYWxwaGEgYmV0YSBnYW1tYSBkZWx0YSBlcHNpbG9uIHpldGEgYWxwaGEgYmV0YSBnYW1tYSBkZWx0YSBlcHNpbG9uIHpldGEgYWxwaGEgYmV0YSBnYW1tYSBkZWx0YSBlcHNpbG9uIHpldGEgYWxwaGEgYmV0YSBnYW1tYSBkZWx0YSBlcHNpbG9uIHpldGEgYWxwaGEgYmV0YSBnYW1tYSBkZWx0YSBlcHNpbG9uIHpldGEg"),
            ("AdkHAGQAMgVsb2NhbAZ0ZXJtLTEAAAADAAAAAgRsZi0xwgW1xAWhATdshwPwXARW1AACAZWugIYCOzFIg28AIIdboyEAII5zBXl1Ym8vZIE1AC+CBAVqZWN0LyCALMEGbQ==",
             "G1swbRtbSBtbMkobWz83bOKVreKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKVrhtbMjsxSOKUgiDina8gQ2xhdWRlIENvZGUgL2hvbWUveXViby9kYXRhL3Byb2plY3QvIOKUghtbPzdo"),
            ("AX4AZAAyBWxvY2FsBnRlcm0tMQAAAAQAAAADAAEAAjvMVv6GwZ4rI7UopUi/JKOyKHHWhqaLDElNRozpqR2xjUqfShgiGTIA",
             "G1s/N2wbWzI7MUjilIIg4p2vIENsYXVkZSBDb2RlIC9ob21lL3l1Ym8vZGF0YS9wcm9qZWN0L2hlcmRyL3RoeXJhL3NlcnZlci9zcmMvYnJpZGdlLyDilIIKG1s/N2wbWzI7MUjilIIg4p2vIENsYXVkZSBDb2RlIC9ob21lL3l1Ym8vZGF0YS9wcm9qZWN0L2hlcmRyL3RoeXJhL3NlcnZlci9zcmMvYnJpZGdlLyDilIIKG1s/N2wbWzI7MUjilIIg4p2vIENsYXVkZSBDb2RlIC9ob21lL3l1Ym8vZGF0YS9wcm9qZWN0L2hlcmRyL3RoeXJhL3NlcnZlci9zcmMvYnJpZGdlLyDilIIKG1s/N2wbWzI7MUjilIIg4p2vIENsYXVkZSBDb2RlIC9ob21lL3l1Ym8vZGF0YS9wcm9qZWN0L2hlcmRyL3RoeXJhL3NlcnZlci9zcmMvYnJpZGdlLyDilIIKG1s/N2wbWzI7MUjilIIg4p2vIENsYXVkZSBDb2RlIC9ob21lL3l1Ym8vZGF0YS9wcm9qZWN0L2hlcmRyL3RoeXJhL3NlcnZlci9zcmMvYnJpZGdlLyDilIIKG1s/N2wbWzI7MUjilIIg4p2vIENsYXVkZSBDb2RlIC9ob21lL3l1Ym8vZGF0YS9wcm9qZWN0L2hlcmRyL3RoeXJhL3NlcnZlci9zcmMvYnJpZGdlLyDilIIKG1s/N2wbWzI7MUjilIIg4p2vIENsYXVkZSBDb2RlIC9ob21lL3l1Ym8vZGF0YS9wcm9qZWN0L2hlcmRyL3RoeXJhL3NlcnZlci9zcmMvYnJpZGdlLyDilIIKG1s/N2wbWzI7MUjilIIg4p2vIENsYXVkZSBDb2RlIC9ob21lL3l1Ym8vZGF0YS9wcm9qZWN0L2hlcmRyL3RoeXJhL3NlcnZlci9zcmMvYnJpZGdlLyDilIIKG1s/N2g="),
        ]
        var dict = ThyraDictLZ()
        for (i, item) in vectors.enumerated() {
            let wire = try #require(Data(base64Encoded: item.frame))
            let expected = try #require(Data(base64Encoded: item.expected))
            let packet = try BinaryTerminalCodec.Packet(wire)
            let decoded = try packet.decode(using: &dict)
            #expect(decoded.connectionID == "local" && decoded.terminalID == "term-1")
            #expect(decoded.width == 100 && decoded.height == 50)
            #expect(decoded.frameSeq == i + 1)
            #expect(decoded.bytes == expected)
            if i == 2 {
                #expect(decoded.full && decoded.mouseReporting && decoded.dictReset && decoded.linkFrame == "lf-1")
                #expect(decoded.chunkIndex == 0 && decoded.chunkTotal == 2)
            }
            if i == 3 {
                #expect(!decoded.full && decoded.follow && decoded.baseSeq == 3)
                #expect(decoded.chunkIndex == 1 && decoded.chunkTotal == 2)
            }
        }
        let ack = try BinaryTerminalCodec.encodeAck(connectionID: "local", terminalID: "term-1", seq: 4, generation: 7, resync: false)
        #expect(ack == Data(base64Encoded: "AgYAAAAEAAAABwVsb2NhbAZ0ZXJtLTE="))

        // Verify ext & 8 inline TerminalHistoryViewport decoding matches server/src/bridge/terminal-binary.ts.
        var histDict = ThyraDictLZ()
        let histWire = try #require(Data(base64Encoded: "AZMPAGQAKAVsb2NhbAZ0ZXJtLTEAAAABAmxmAAGk1AAAAAwAAADwAGQAKGhp"))
        let histFrame = try BinaryTerminalCodec.Packet(histWire).decode(using: &histDict)
        #expect(histFrame.history == .init(revision: 107732, top: 12, total: 240, cols: 100, rows: 40))
        #expect(histFrame.bytes == Data("hi".utf8))

        // Verify bit-for-bit IMA-ADPCM parity with server/src/voice/adpcm.ts.
        var pcm = Data(capacity: 640 * 2)
        for i in 0..<640 {
            let sample = Int16((sin(Double(i) * 0.17) * 18_000).rounded())
            pcm.append(UInt8(truncatingIfNeeded: sample))
            pcm.append(UInt8(truncatingIfNeeded: sample >> 8))
        }
        let adpcm = try VoiceAudio.adpcm(pcm)
        let serverAdpcm = try #require(Data(base64Encoded: "VEFEUAEBoACAAgAAAAAAAHd3d3c3iJmqu8u7u6qIIFRTQzM0MyIBmMvNy7y7y6qJCDJFU0NCIiICALnry7y8yqqZCSBDRDRDMyQSAZjKzMu8u8uqiRhBUzQ0JDMjEoC63Ly9u6yrqoghY1NDQyMzIgGo28zLvLu7u5kYQ0U0NCQzIyGQuc28vbusq5oJIEREQ0MyMxIBmNvMvMu7rKqJAEJTNDQkMyMRgMnbzLu8y6qaCCBEU0NDMjMSAajbzLzLu6yaihAyRTQ0JDMyEYC6zcy7vKyqmgghU0RDQyMjEwGZzNu8y8uqmpkQQmMzNTNDIhGQuc3bu7ysqooJIURTQyQjMxKBqOvby7u8u6qJEENFQzQzQyIBgLrN28vKqqqKCTFjQzQ0IzMigajc28vLuruqiRBTREM0M0MSApC6zdu7vKyqmQghRDQ1MyQjIgAJ"))
        #expect(adpcm == serverAdpcm)
    }
}
