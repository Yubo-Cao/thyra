import os
#if canImport(UIKit)
import SessionKit
import UIKit

@MainActor
final class SessionConnection {
    /// Monotonic generation gate shared with queued batches without retaining `self`.
    @MainActor final class ScrollGate {
        var generation: UInt64 = 0
    }

    /// Merge only unsent travel in the same direction. Reversals must
    /// reach the app in order, including at a scroll boundary.
    @MainActor final class ScrollBatch {
        var lines: Int
        let target: TerminalScrollTarget
        private let gate: ScrollGate
        private let generation: UInt64
        private(set) var taken = false

        init(_ lines: Int, target: TerminalScrollTarget, gate: ScrollGate) {
            self.lines = lines
            self.target = target
            self.gate = gate
            self.generation = gate.generation
        }

        func take() -> Int {
            taken = true
            guard generation == gate.generation else { return 0 }
            return lines
        }
    }

    private let scrollGate = ScrollGate()
    private var pendingScroll: ScrollBatch?
    enum Input: Sendable {
        case paste(@Sendable () async -> Void)
        case bytes(Data, seq: Int?), key(TerminalKey, seq: Int?)
        case resize(TerminalSize), scroll(ScrollBatch)
    }

    private let writer: Task<Void, Never>
    private let reader: Task<Void, Never>
    private let input: AsyncStream<Input>.Continuation
    private let clock: FrameClock
    private let session: any TerminalSession
    private var stopped = false

    init(session: any TerminalSession, size: TerminalSize, engine: any TerminalEngine, startSession: Bool = true,
         fitPane: (@MainActor @Sendable (PaneExtent) -> Bool)? = nil,
         onEvent: @escaping @MainActor @Sendable (SessionEvent) -> Void) {
        self.session = session
        let clock = FrameClock()
        self.clock = clock
        let batch = OutputBatch(feed: { bytes in
            let interval = performance.beginInterval("SwiftTerm feed", id: performance.makeSignpostID())
            engine.feed(byteArray: bytes)
            performance.endInterval("SwiftTerm feed", interval)
        }, requestFrame: { [weak clock] in
            Task { @MainActor in clock?.schedule() }
        }, nextFrame: { [weak clock] in await clock?.nextFrame() })
        clock.tick = { Task { await batch.displayFrame() } }

        let stream = session.events
        reader = Task.detached(priority: .userInitiated) {
            var extent = PaneExtent()
            var reset = false
            var knownGrid = false
            for await event in stream {
                guard !Task.isCancelled else { return }
                switch event {
                case .output(let data):
                    if let fitPane, extent.update(data, reset: reset, knownGrid: knownGrid) {
                        await batch.flush()
                        knownGrid = await fitPane(extent)
                    }
                    if reset {
                        let interval = performance.beginInterval("SwiftTerm repaint", id: performance.makeSignpostID())
                        if let writer = engine as? PaneWriter { writer.repaint(data) }
                        else { engine.resetScreen(repainting: data) }
                        performance.endInterval("SwiftTerm repaint", interval)
                        reset = false
                    } else {
                        await batch.append(data)
                    }
                case .reset:
                    reset = true
                    await batch.flush()
                    await onEvent(event)
                default:
                    // In particular, inputEcho must see every preceding write on the grid.
                    await batch.flush()
                    await onEvent(event)
                }
            }
            if !Task.isCancelled { await batch.flush() }
        }

        let (commands, input) = AsyncStream<Input>.makeStream()
        self.input = input
        writer = Task.detached(priority: .userInitiated) {
            do {
                try Task.checkCancellation()
                if startSession { try await session.start(size: size) }
                for await command in commands {
                    guard !Task.isCancelled else { break }
                    switch command {
                    case .paste(let perform): await perform()
                    case .bytes(let data, let seq): await session.send(data, seq: seq)
                    case .key(let key, let seq): await session.send(key: key, seq: seq)
                    case .resize(let size): await session.resize(size)
                    case .scroll(let batch):
                        let lines = await batch.take()
                        if lines != 0 { await session.scroll(lines: lines, target: batch.target) }
                    }
                }
            } catch {
                if !Task.isCancelled { await onEvent(.exited(code: nil, reason: error.localizedDescription)) }
            }
        }
    }

    func scroll(_ lines: Int, target: TerminalScrollTarget) {
        guard !stopped, lines != 0 else { return }
        if let batch = pendingScroll, !batch.taken, batch.target == target,
           batch.lines.signum() == lines.signum() {
            batch.lines += lines
            return
        }
        let batch = ScrollBatch(lines, target: target, gate: scrollGate)
        pendingScroll = batch
        input.yield(.scroll(batch))
    }

    func cancelScroll() {
        scrollGate.generation &+= 1
        pendingScroll?.lines = 0
        pendingScroll = nil
    }

    func send(_ command: Input) {
        pendingScroll = nil
        if !stopped { input.yield(command) }
    }

    func stop() {
        guard !stopped else { return }
        stopped = true
        clock.invalidate()
        reader.cancel()
        writer.cancel()
        input.finish()
        Task { [session] in await session.close() }
    }
}

/// A one-shot CADisplayLink. The target never retains a view or its connection.
@MainActor
final class FrameClock: NSObject {
    var tick: () -> Void = {}
    /// When the frame being prepared reaches the display. Motion sampled at the
    /// time of the callback would shake with every delay on the main thread.
    private(set) var time = 0.0
    private var due = false
    private var link: CADisplayLink?
    private var producer: CheckedContinuation<Void, Never>?
    private var fallback: Task<Void, Never>?
    private var stopped = false
    func schedule() {
        guard !stopped else { return }
        due = true
        if let link { link.isPaused = false; return }
        let link = CADisplayLink(target: self, selector: #selector(frame(_:)))
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
        self.link = link
        link.add(to: .main, forMode: .common)
    }
    // There is a single ordered event reader. Offscreen scenes can stop receiving
    // display ticks, so allow that reader to keep draining at a reduced rate.
    func nextFrame() async {
        guard !stopped else { return }
        await withCheckedContinuation { continuation in
            producer = continuation
            schedule()
            fallback = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(100))
                if !Task.isCancelled { self?.run(at: CACurrentMediaTime()) }
            }
        }
    }

    private func releaseProducer() {
        fallback?.cancel()
        fallback = nil
        let waiting = producer
        producer = nil
        waiting?.resume()
    }

    @objc private func frame(_ link: CADisplayLink) { run(at: link.targetTimestamp) }

    private func run(at time: Double) {
        self.time = time
        due = false
        tick()
        // Pausing between two frames of one motion could lower the display's rate.
        if !due { link?.isPaused = true }
        releaseProducer()
    }
    func invalidate() {
        stopped = true
        releaseProducer()
        link?.invalidate()
        link = nil
    }
}
#endif

private let performance = OSSignposter(subsystem: "fun.yubo.thyra", category: .pointsOfInterest)
