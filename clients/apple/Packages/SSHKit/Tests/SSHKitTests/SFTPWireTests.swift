import Foundation
import NIOCore
import Testing

@testable import SSHKit

@Test func sftpFramingAndValidation() throws {
    var data = ByteBuffer(bytes: [0, 0, 0, 3, 1, 2])
    #expect(try SFTPWire.frame(&data) == nil && data.readerIndex == 0)
    data.writeInteger(UInt8(3))
    #expect(try SFTPWire.frame(&data) == ByteBuffer(bytes: [1, 2, 3]))
    var invalid = ByteBuffer(bytes: [0, 0, 0, 0])
    #expect(throws: SFTPError.malformedReply) { try SFTPWire.frame(&invalid) }
    var attrs = ByteBuffer()
    attrs.writeInteger(UInt32(15))
    attrs.writeInteger(UInt64(42))
    attrs.writeInteger(UInt64(0))
    attrs.writeInteger(UInt32(0o40700))
    attrs.writeInteger(UInt32(0))
    attrs.writeInteger(UInt32(120))
    let value = try SFTPWire.attributes(&attrs)
    #expect(value.isDirectory && value.size == 42 && value.modificationDate == Date(timeIntervalSince1970: 120))
    var status = ByteBuffer(bytes: [101, 0, 0, 0, 1, 0, 0, 0, 2])
    status.putField(Data("missing".utf8))
    status.putField(Data())
    #expect(throws: SFTPError.remote(code: 2, message: "missing")) {
        try SFTPWire.response(status, id: 1, expecting: 105)
    }
    #expect(throws: SFTPError.malformedReply) { try SFTPWire.response(status, id: 2, expecting: 105) }
}
