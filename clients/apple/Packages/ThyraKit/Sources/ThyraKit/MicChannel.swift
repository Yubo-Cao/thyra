import Foundation

/// A take belongs to one socket generation. Never replay its packets after reconnect.
struct MicChannel: Sendable {
    enum Op: UInt8 { case start = 1, audio, stop, close }
    typealias Events = AsyncThrowingStream<String, any Error>
    let events: Events
    let send: @Sendable (Op, Data) async throws -> Void
    let close: @Sendable () -> Void

    static func packet(_ id: UInt32, _ op: Op, _ audio: Data = Data()) -> Data {
        var result = Data([0, op.rawValue])
        withUnsafeBytes(of: id.bigEndian) { result.append(contentsOf: $0) }
        result.append(audio)
        return result
    }

    static func standalone(_ socket: URLSessionWebSocketTask) -> Self {
        socket.maximumMessageSize = 512 * 1024
        socket.resume()
        let (events, sink) = Events.makeStream()
        let receiver = Task {
            do {
                while !Task.isCancelled {
                    guard case .string(let message) = try await socket.receive() else {
                        throw VoiceError("Invalid microphone response.")
                    }
                    sink.yield(message)
                }
            } catch { sink.finish(throwing: error) }
        }
        return Self(events: events, send: { op, pcm in
            switch op {
            case .audio: try await socket.send(.data(pcm))
            case .stop:
                let message = try JSONEncoder().encode(ThyraRPC.RemoteMicClientMessage(type: "stop"))
                try await socket.send(.string(String(decoding: message, as: UTF8.self)))
            default: break
            }
        }, close: {
            sink.finish()
            receiver.cancel()
            socket.cancel(with: .normalClosure, reason: nil)
        })
    }
}

extension ThyraConnection {
    struct MicTake {
        let id: UInt32
        let sink: MicChannel.Events.Continuation

        func receivePacket(_ packet: Data) {
            guard packet.count >= 6 else { return }
            let channel = packet.dropFirst(2).prefix(4).reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
            guard channel == id else { return }
            if packet[packet.startIndex + 1] == MicChannel.Op.close.rawValue {
                sink.finish(throwing: Failure.disconnected)
            } else if packet.count > 6, let message = String(data: packet.dropFirst(6), encoding: .utf8) {
                sink.yield(message)
            }
        }

        func receive(_ control: ThyraRPC.RemoteMicControl) {
            guard control.channel == Int(id) else { return }
            if let code = control.code {
                let reason = switch code {
                case 4100: "Another session is using the host microphone."
                case 4102: "The host microphone stopped receiving audio."
                case 4103: "The Thyra server is restarting."
                default: control.reason ?? "The host microphone disconnected."
                }
                sink.finish(throwing: VoiceError(reason))
            } else if let message = control.message {
                sink.yield(message)
            }
        }
    }

    func micChannel(_ terminal: String, dictate: Bool, in scope: Context) async throws -> MicChannel {
        let params = ThyraRPC.TerminalRemoteMicParams(terminal_id: terminal, mode: dictate ? .dictate : .agent)
        let result = try await call(.terminalRemoteMic, params, as: ThyraRPC.TerminalRemoteMicResult.self, in: scope)
        try Task.checkCancellation()
        guard try context() == scope, let id = UInt32(exactly: result.channel) else { throw Failure.disconnected }
        let (events, sink) = MicChannel.Events.makeStream()
        micTake?.sink.finish(throwing: VoiceError("Another window is using the microphone."))
        micTake = MicTake(id: id, sink: sink)
        return MicChannel(events: events, send: { [self] op, data in
            try await sendMic(id, op, data, in: scope)
        }, close: { [self] in Task { await endMic(id, in: scope) } })
    }

    private func endMic(_ id: UInt32, in scope: Context) async {
        guard matchesEpoch(scope), micTake?.id == id else { return }
        micTake?.sink.finish()
        micTake = nil
        try? await writeMic(MicChannel.packet(id, .close))
    }

    private func sendMic(_ id: UInt32, _ op: MicChannel.Op, _ data: Data, in scope: Context) async throws {
        try Task.checkCancellation()
        guard matchesEpoch(scope), micTake?.id == id else { throw Failure.disconnected }
        try await writeMic(MicChannel.packet(id, op, data))
    }
}
