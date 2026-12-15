import Foundation
import Synchronization

/// Fence the background VT writer when one grid is lent to another pane.
/// Closing the gate waits out any in-flight feed, including a display tick
/// already queued before the switch. Never replay a delta onto another base.
final class PaneWriter: TerminalEngine {
    private struct State {
        var sink: (any TerminalEngine)?
        var waiting = true
    }
    private let state = Mutex(State())

    var hasRepaint: Bool { state.withLockIfAvailable { !$0.waiting } ?? false }

    func bind(_ sink: (any TerminalEngine)?) {
        state.withLock { $0 = State(sink: sink) }
    }

    func repaint(_ bytes: Data) {
        state.withLock {
            guard let sink = $0.sink else { return }
            sink.resetScreen(repainting: bytes)
            $0.waiting = false
        }
    }

    func feed(byteArray: ArraySlice<UInt8>) {
        state.withLock {
            if !$0.waiting { $0.sink?.feed(byteArray: byteArray) }
        }
    }
}

#if canImport(UIKit)
import SessionKit

/// A pane owns its one stream reader and ordered input lane. The window
/// owns the expensive SwiftTerm view, Metal resources and keyboard.
@MainActor public final class PaneBinding {
    let session: any TerminalSession
    let writer = PaneWriter()
    public var hasRepaint: Bool { writer.hasRepaint }
    weak var host: PaneTile?
    private(set) var connection: SessionConnection?
    private let event: (SessionEvent) -> Void
    private let repaint: () -> Void

    public init(session: any TerminalSession, onEvent: @escaping (SessionEvent) -> Void,
                requestRepaint: @escaping () -> Void) {
        self.session = session
        event = onEvent
        repaint = requestRepaint
    }

    func connect(size: TerminalSize, stageManaged: Bool = false) -> SessionConnection {
        if let connection {
            if !stageManaged { connection.send(.resize(size)) }
            repaint()
            return connection
        }
        let link = SessionConnection(session: session, size: size, engine: writer, startSession: !stageManaged, fitPane: { [weak self] extent in
            guard let viewport = self?.host?.viewport else { return false }
            viewport.fit(extent)
            return viewport.remoteSize != nil
        }) { [weak self] update in
            guard let self else { return }
            if let host { host.receive(update) }
            else { event(update) }
        }
        connection = link
        return link
    }

    isolated deinit { connection?.stop() }
}
#endif
