#if os(macOS)
    import Foundation
    import NIOCore
    import NIOPosix
    @testable import SSHKit

    /// A receiver that deliberately waits for a TCP FIN before sending a multi-packet reply.
    private final class AfterEOF: ChannelInboundHandler {
        typealias InboundIn = ByteBuffer
        typealias OutboundOut = ByteBuffer
        var body = ByteBuffer()
        func channelRead(context: ChannelHandlerContext, data: NIOAny) {
            var bytes = unwrapInboundIn(data)
            body.writeBuffer(&bytes)
        }
        func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
            if case .inputClosed = event as? ChannelEvent {
                let channel = context.channel
                context.writeAndFlush(wrapOutboundOut(body)).whenComplete { _ in channel.close(promise: nil) }
            }
        }
    }

    private final class CollectReply: ChannelInboundHandler {
        typealias InboundIn = ByteBuffer
        let result: EventLoopPromise<Data>
        var bytes = Data()
        init(_ result: EventLoopPromise<Data>) { self.result = result }
        func channelRead(context: ChannelHandlerContext, data: NIOAny) {
            bytes.append(contentsOf: unwrapInboundIn(data).readableBytesView)
        }
        func channelInactive(context: ChannelHandlerContext) { result.succeed(bytes) }
        func errorCaught(context: ChannelHandlerContext, error: Error) {
            result.fail(error)
            context.close(promise: nil)
        }
    }

    func eofEchoServer() async throws -> any Channel {
        try await ServerBootstrap(group: MultiThreadedEventLoopGroup.singleton)
            .childChannelOption(ChannelOptions.allowRemoteHalfClosure, value: true)
            .childChannelInitializer { child in
                child.eventLoop.makeCompletedFuture {
                    try child.pipeline.syncOperations.addHandler(AfterEOF())
                }
            }.bind(host: "127.0.0.1", port: 0).get()
    }

    func halfClose(port: Int, data: Data) async throws -> Data {
        let loop = MultiThreadedEventLoopGroup.singleton.next()
        let result = loop.makePromise(of: Data.self)
        let client = try await ClientBootstrap(group: loop).channelInitializer { child in
            loop.makeCompletedFuture { try child.pipeline.syncOperations.addHandler(CollectReply(result)) }
        }.connect(host: "127.0.0.1", port: port).get()
        defer { client.close(promise: nil) }
        let deadline = loop.scheduleTask(in: .seconds(8)) { result.fail(SSHError.timeout("Forward after EOF")) }
        defer { deadline.cancel() }
        try await client.writeAndFlush(ByteBuffer(bytes: data))
        try await client.close(mode: .output)
        return try await result.futureResult.get()
    }
#endif
