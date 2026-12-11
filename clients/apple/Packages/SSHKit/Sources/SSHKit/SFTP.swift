import Foundation
import NIOCore
@preconcurrency import NIOSSH

public struct SSHFileAttributes: Sendable, Equatable {
    public var size: UInt64?
    public var permissions: UInt32?
    public var modificationDate: Date?
    public var isDirectory: Bool { permissions.map { $0 & 0o170000 == 0o040000 } ?? false }
}

public struct SSHDirectoryEntry: Sendable, Equatable {
    public let name: String
    public let attributes: SSHFileAttributes
}

public enum SFTPError: Error, Equatable, Sendable {
    case malformedReply
    case remote(code: UInt32, message: String)
}

extension ByteBuffer {
    fileprivate mutating func integer<T: FixedWidthInteger>(_ type: T.Type) throws -> T {
        guard let value = readInteger(as: type) else { throw SFTPError.malformedReply }
        return value
    }

    fileprivate mutating func field() throws -> Data {
        guard let size = readInteger(as: UInt32.self), let bytes = readSlice(length: Int(size)) else {
            throw SFTPError.malformedReply
        }
        return Data(bytes.readableBytesView)
    }

    fileprivate mutating func string() throws -> String {
        guard let s = String(data: try field(), encoding: .utf8) else { throw SFTPError.malformedReply }
        return s
    }

    fileprivate mutating func path(_ path: String) { putField(Data(path.utf8)) }
}

enum SFTPWire {
    static let maxFrame = 4 * 1024 * 1024
    static func frame(_ stream: inout ByteBuffer) throws -> ByteBuffer? {
        guard let count: UInt32 = stream.getInteger(at: stream.readerIndex) else { return nil }
        guard count > 0, count <= maxFrame else { throw SFTPError.malformedReply }
        guard stream.readableBytes >= Int(count) + 4 else { return nil }
        stream.moveReaderIndex(forwardBy: 4)
        return stream.readSlice(length: Int(count))
    }

    static func attributes(_ data: inout ByteBuffer) throws -> SSHFileAttributes {
        let flags = try data.integer(UInt32.self)
        guard flags & ~0x8000_000f == 0 else { throw SFTPError.malformedReply }
        var result = SSHFileAttributes()
        if flags & 1 != 0 { result.size = try data.integer(UInt64.self) }
        if flags & 2 != 0 { _ = try data.integer(UInt64.self) }
        if flags & 4 != 0 { result.permissions = try data.integer(UInt32.self) }
        if flags & 8 != 0 {
            _ = try data.integer(UInt32.self)
            result.modificationDate = try Date(timeIntervalSince1970: Double(data.integer(UInt32.self)))
        }
        if flags & 0x8000_0000 != 0 {
            let count = try data.integer(UInt32.self)
            for _ in 0..<count {
                _ = try data.field()
                _ = try data.field()
            }
        }
        return result
    }

    static func response(_ packet: ByteBuffer, id: UInt32, expecting type: UInt8) throws -> ByteBuffer {
        var data = packet
        let actual = try data.integer(UInt8.self)
        guard try data.integer(UInt32.self) == id else { throw SFTPError.malformedReply }
        if actual == 101 {
            let code = try data.integer(UInt32.self)
            let message = try data.string()
            _ = try data.field()
            guard code == 0 else { throw SFTPError.remote(code: code, message: message) }
        }
        guard actual == type else { throw SFTPError.malformedReply }
        return data
    }
}

/// One in-flight request per subsystem. Independent transfers use independent channels on the same transport.
private final class SFTPHandler: ChannelInboundHandler {
    typealias InboundIn = SSHChannelData
    var input = ByteBuffer()
    var pending: EventLoopPromise<ByteBuffer>?
    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let payload = unwrapInboundIn(data)
        guard payload.type == .channel, case .byteBuffer(var bytes) = payload.data else { return }
        input.writeBuffer(&bytes)
        do {
            if let packet = try SFTPWire.frame(&input) {
                guard let pending, input.readableBytes == 0 else { throw SFTPError.malformedReply }
                self.pending = nil
                input.clear()
                pending.succeed(packet)
            }
        } catch { errorCaught(context: context, error: error) }
    }
    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        if event is ChannelFailureEvent {
            errorCaught(context: context, error: SSHError.requestFailed("SFTP subsystem unavailable"))
        } else {
            context.fireUserInboundEventTriggered(event)
        }
    }
    func errorCaught(context: ChannelHandlerContext, error: Error) {
        pending?.fail(error)
        context.close(promise: nil)
    }
    func handlerRemoved(context: ChannelHandlerContext) { pending?.fail(ChannelError.eof) }
}

private struct SFTPChannel {
    let channel: any Channel
    var id: UInt32 = 0
    var posixRename = false

    mutating func start() async throws {
        try await channel.triggerUserOutboundEvent(
            SSHChannelRequestEvent.SubsystemRequest(subsystem: "sftp", wantReply: true))
        var data = ByteBuffer()
        data.writeInteger(UInt32(3))
        var reply = try await exchange(1, data)
        guard try reply.integer(UInt8.self) == 2, try reply.integer(UInt32.self) == 3 else {
            throw SFTPError.malformedReply
        }
        while reply.readableBytes > 0 {
            let name = try reply.string()
            let version = try reply.field()
            if name == "posix-rename@openssh.com", version == Data("1".utf8) { posixRename = true }
        }
    }

    func exchange(_ type: UInt8, _ data: ByteBuffer) async throws -> ByteBuffer {
        try Task.checkCancellation()
        let channel = self.channel
        return try await channel.eventLoop.flatSubmit {
            let handler: SFTPHandler
            do { handler = try channel.pipeline.syncOperations.handler(type: SFTPHandler.self) } catch {
                return channel.eventLoop.makeFailedFuture(error)
            }
            let reply = channel.eventLoop.makePromise(of: ByteBuffer.self)
            handler.pending = reply
            var packet = ByteBuffer()
            packet.writeInteger(UInt32(data.readableBytes + 1))
            packet.writeInteger(type)
            packet.writeImmutableBuffer(data)
            let timeout = channel.eventLoop.scheduleTask(in: .seconds(30)) {
                reply.fail(SSHError.timeout("SFTP request"))
                channel.close(promise: nil)
            }
            reply.futureResult.whenComplete { _ in timeout.cancel() }
            channel.writeAndFlush(SSHChannelData(type: .channel, data: .byteBuffer(packet))).cascadeFailure(to: reply)
            return reply.futureResult
        }.get()
    }

    @discardableResult
    mutating func request(_ type: UInt8, reply: UInt8 = 101, _ fields: (inout ByteBuffer) -> Void) async throws
        -> ByteBuffer
    {
        id &+= 1
        var data = ByteBuffer()
        data.writeInteger(id)
        fields(&data)
        let packet = try await exchange(type, data)
        return try SFTPWire.response(packet, id: id, expecting: reply)
    }

    mutating func handle(_ type: UInt8, _ fields: (inout ByteBuffer) -> Void) async throws -> Data {
        var reply = try await request(type, reply: 102, fields)
        return try reply.field()
    }
}

public struct SSHFileTransfer: Sendable {
    private let connection: SSHConnection
    public init(connection: SSHConnection) { self.connection = connection }

    private func withSFTP<T: Sendable>(_ operation: (inout SFTPChannel) async throws -> T) async throws -> T {
        let child = try await connection.open { child in
            child.eventLoop.makeCompletedFuture { try child.pipeline.syncOperations.addHandler(SFTPHandler()) }
        }
        defer { child.close(promise: nil) }
        return try await withTaskCancellationHandler {
            var sftp = SFTPChannel(channel: child)
            try await sftp.start()
            return try await operation(&sftp)
        } onCancel: {
            child.close(promise: nil)
        }
    }

    public func stat(_ path: String) async throws -> SSHFileAttributes {
        try await withSFTP { sftp in
            var reply = try await sftp.request(17, reply: 105) { $0.path(path) }
            return try SFTPWire.attributes(&reply)
        }
    }

    public func listDirectory(_ path: String) async throws -> [SSHDirectoryEntry] {
        try await withSFTP { sftp in
            let handle = try await sftp.handle(11) { $0.path(path) }
            var entries = [SSHDirectoryEntry]()
            do {
                while true {
                    var reply = try await sftp.request(12, reply: 104) { $0.putField(handle) }
                    let count = try reply.integer(UInt32.self)
                    guard count > 0 else { throw SFTPError.malformedReply }
                    for _ in 0..<count {
                        let name = try reply.string()
                        _ = try reply.field()
                        let attributes = try SFTPWire.attributes(&reply)
                        if name != "." && name != ".." { entries.append(.init(name: name, attributes: attributes)) }
                    }
                }
            } catch SFTPError.remote(code: 1, message: _) {}
            try await sftp.request(4) { $0.putField(handle) }
            return entries
        }
    }

    public func download(_ path: String, to destination: URL) async throws {
        let temporary = destination.deletingLastPathComponent().appending(path: ".thyra-\(UUID().uuidString)")
        try Data().write(to: temporary, options: .withoutOverwriting)
        defer { try? FileManager.default.removeItem(at: temporary) }
        let file = try FileHandle(forWritingTo: temporary)
        do {
            try await withSFTP { sftp in
                let handle = try await sftp.handle(3) {
                    $0.path(path)
                    $0.writeInteger(UInt32(1))
                    $0.writeInteger(UInt32(0))
                }
                var offset: UInt64 = 0
                do {
                    while true {
                        var reply = try await sftp.request(5, reply: 103) {
                            $0.putField(handle)
                            $0.writeInteger(offset)
                            $0.writeInteger(UInt32(32768))
                        }
                        let chunk = try reply.field()
                        guard (1...32768).contains(chunk.count) else { throw SFTPError.malformedReply }
                        try file.write(contentsOf: chunk)
                        offset += UInt64(chunk.count)
                    }
                } catch SFTPError.remote(code: 1, message: _) {}
                try await sftp.request(4) { $0.putField(handle) }
            }
            try file.close()
            try Task.checkCancellation()
            guard rename(temporary.path, destination.path) == 0 else {
                throw POSIXError(.init(rawValue: errno) ?? .EIO)
            }
        } catch {
            try? file.close()
            throw error
        }
    }

    public func upload(from source: URL, to path: String) async throws {
        let file = try FileHandle(forReadingFrom: source)
        defer { try? file.close() }
        let temporary = (path as NSString).deletingLastPathComponent as NSString
        let staging = temporary.appendingPathComponent(".thyra-\(UUID().uuidString)")
        try await withSFTP { sftp in
            let handle = try await sftp.handle(3) {
                $0.path(staging)
                $0.writeInteger(UInt32(2 | 8 | 32))
                $0.writeInteger(UInt32(4))
                $0.writeInteger(UInt32(0o600))
            }
            do {
                var offset: UInt64 = 0
                while let bytes = try file.read(upToCount: 32768), !bytes.isEmpty {
                    try await sftp.request(6) {
                        $0.putField(handle)
                        $0.writeInteger(offset)
                        $0.putField(bytes)
                    }
                    offset += UInt64(bytes.count)
                }
                try await sftp.request(4) { $0.putField(handle) }
                if sftp.posixRename {
                    try await sftp.request(200) {
                        $0.path("posix-rename@openssh.com")
                        $0.path(staging)
                        $0.path(path)
                    }
                } else {
                    try await sftp.request(18) {
                        $0.path(staging)
                        $0.path(path)
                    }
                }
            } catch {
                _ = try? await sftp.request(13) { $0.path(staging) }
                throw error
            }
        }
    }
}

extension SSHConnection {
    public var sftp: SSHFileTransfer { SSHFileTransfer(connection: self) }
}
