#if DEBUG
import Foundation
import SessionKit

/// In-process preview backend. Pass captured VT bytes, including escape sequences, verbatim.
public actor EchoSession: TerminalSession {
    public nonisolated let id = UUID()
    public nonisolated let descriptor: SessionDescriptor
    public nonisolated var prefersSemanticKeys: Bool { descriptor.kind == .thyra }
    public nonisolated let events: AsyncStream<SessionEvent>
    private let output: AsyncStream<SessionEvent>.Continuation
    private let recording: Data
    public private(set) var size: TerminalSize?
    private var closed = false

    public init(recording: Data = Data("Echo terminal\r\n$ ".utf8)) {
        self.init(recording: recording, kind: .local)
    }

    public init(recording: Data, kind: SessionDescriptor.Kind) {
        descriptor = SessionDescriptor(kind: kind, title: "Echo")
        self.recording = recording
        (events, output) = AsyncStream.makeStream()
    }

    public init(replaying url: URL) throws {
        self.init(recording: try Data(contentsOf: url))
    }

    public func start(size: TerminalSize) {
        guard self.size == nil, !closed else { return }
        self.size = size
        output.yield(.title(descriptor.title))
        output.yield(.output(recording))
    }

    public func resize(_ size: TerminalSize) { self.size = size }

    public func send(_ data: Data) {
        guard size != nil, !closed else { return }
        switch data.count == 1 ? data.first : nil {
        case 13: output.yield(.output(Data("\r\n".utf8)))
        case 127, 8: output.yield(.output(Data("\u{8} \u{8}".utf8)))
        default: output.yield(.output(data))
        }
    }

    public func scroll(lines: Int, target: TerminalScrollTarget) {
        guard !closed, descriptor.kind == .thyra, lines != 0 else { return }
        let direction = lines > 0 ? "up" : "down"
        let source = target == .history ? "history" : "wheel"
        output.yield(.output(Data("\u{1b}[H\u{1b}[2K\(source) \(direction)".utf8)))
    }

    public func close() {
        guard !closed else { return }
        closed = true
        output.yield(.exited(code: 0, reason: nil))
        output.finish()
    }
}
#endif
