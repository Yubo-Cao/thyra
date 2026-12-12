@testable import ThyraKit
import Foundation
import Network

/// A real RFC 6455 server on 127.0.0.1. Network.framework handles the upgrade
/// and framing, while the request handler observes the actual upgrade headers.
struct LoopbackWebSocket {
    enum Failure: Error { case listenerClosed, peerClosed, timedOut }

    private let listener: NWListener
    private let ports: AsyncThrowingStream<NWEndpoint.Port, any Error>
    private let peers: AsyncStream<NWConnection>
    private let queue = DispatchQueue(label: "ThyraKitTests.LoopbackWebSocket")

    init(checkHeaders: @escaping @Sendable ([(name: String, value: String)]) -> Bool) throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let websocket = NWProtocolWebSocket.Options()
        websocket.setClientRequestHandler(queue) { _, headers in
            .init(status: checkHeaders(headers) ? .accept : .reject, subprotocol: nil)
        }
        parameters.defaultProtocolStack.applicationProtocols.insert(websocket, at: 0)
        let listener = try NWListener(using: parameters)
        let (ports, portUpdates) = AsyncThrowingStream<NWEndpoint.Port, any Error>.makeStream()
        let (peers, peerUpdates) = AsyncStream<NWConnection>.makeStream()
        listener.stateUpdateHandler = { [weak listener] state in
            switch state {
            case .ready:
                if let port = listener?.port { portUpdates.yield(port) }
                portUpdates.finish()
            case .failed(let error):
                portUpdates.finish(throwing: error)
                peerUpdates.finish()
            case .cancelled:
                portUpdates.finish()
                peerUpdates.finish()
            default: break
            }
        }
        listener.newConnectionHandler = { peerUpdates.yield($0) }
        self.listener = listener
        self.ports = ports
        self.peers = peers
    }

    func start() async throws -> NWEndpoint.Port {
        listener.start(queue: queue)
        var iterator = ports.makeAsyncIterator()
        guard let port = try await iterator.next() else { throw Failure.listenerClosed }
        return port
    }

    func accept() async throws -> Peer {
        var iterator = peers.makeAsyncIterator()
        guard let connection = await iterator.next() else { throw Failure.listenerClosed }
        connection.start(queue: queue)
        return Peer(connection: connection)
    }

    func stop() { listener.cancel() }

    struct Peer {
        let connection: NWConnection

        func send(_ object: some Encodable) async throws {
            let data = try JSONEncoder().encode(object)
            let metadata = NWProtocolWebSocket.Metadata(opcode: .text)
            let context = NWConnection.ContentContext(identifier: "message", metadata: [metadata])
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                connection.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { error in
                    if let error { continuation.resume(throwing: error) }
                    else { continuation.resume() }
                })
            }
        }

        func receive<T: Decodable>(_ type: T.Type) async throws -> T {
            try JSONDecoder().decode(type, from: await bytes())
        }

        func bytes() async throws -> Data {
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { continuation in
                    connection.receiveMessage { content, _, _, error in
                        if let error { continuation.resume(throwing: error) }
                        else if let content { continuation.resume(returning: content) }
                        else { continuation.resume(throwing: Failure.peerClosed) }
                    }
                }
            } onCancel: {
                connection.cancel()
            }
        }

        func close() { connection.cancel() }
    }
}

extension LoopbackWebSocket.Peer {
    func reply(_ request: ThyraRPC.RpcRequest, result: some Encodable) async throws {
        try await send(ThyraRPC.RpcSuccess(connection_id: request.connection_id, connection_generation: request.connection_generation,
                                           id: request.id, result: convert(result)))
    }
}
