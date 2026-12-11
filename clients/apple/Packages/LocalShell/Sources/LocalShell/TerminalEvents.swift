import Foundation
import SessionKit
import Synchronization

/// AsyncStream's standard continuation buffers indefinitely. Use its pull initializer so a
/// suspended terminal view applies backpressure to foreground jobs without losing VT bytes.
final class TerminalEvents: Sendable {
  private struct State: Sendable {
    var queue: ArraySlice<SessionEvent> = []
    var byteCount = 0
    var consumer: CheckedContinuation<SessionEvent?, Never>?
    var producers: [UUID: CheckedContinuation<Void, Never>] = [:]
    var finished = false
  }
  private let state = Mutex(State())
  private let highWater = 256 * 1024
  var stream: AsyncStream<SessionEvent> {
    AsyncStream(unfolding: { await self.next() }, onCancel: { self.finish(discard: true) })
  }
  func yield(_ event: SessionEvent) {
    state.withLock { s in
      guard !s.finished else { return }
      if let waiter = s.consumer {
        s.consumer = nil
        waiter.resume(returning: event)
      } else {
        s.queue.append(event)
        if case .output(let data) = event { s.byteCount += max(64, data.count) }
      }
    }
  }
  func ready() async throws {
    try Task.checkCancellation()
    let waits = try state.withLock { s in
      if s.finished { throw BrokenPipe() }
      return s.byteCount >= highWater
    }
    if waits {
      let id = UUID()
      await withTaskCancellationHandler {
        await withCheckedContinuation { (waiter: CheckedContinuation<Void, Never>) in
          state.withLock { s in
            if s.byteCount < highWater || s.finished || Task.isCancelled {
              waiter.resume()
            } else {
              s.producers[id] = waiter
            }
          }
        }
      } onCancel: {
        self.state.withLock { $0.producers.removeValue(forKey: id)?.resume() }
      }
      try Task.checkCancellation()
    }
  }
  private func next() async -> SessionEvent? {
    await withCheckedContinuation { waiter in
      state.withLock { s in
        if let event = s.queue.popFirst() {
          if case .output(let data) = event { s.byteCount -= max(64, data.count) }
          if s.queue.isEmpty {
            s.queue = []
          } else if s.queue.startIndex >= 256 && s.queue.startIndex >= s.queue.count {
            s.queue = ArraySlice(s.queue)
          }
          if s.byteCount < highWater / 2 { wake(&s) }
          waiter.resume(returning: event)
        } else if s.finished || Task.isCancelled {
          waiter.resume(returning: nil)
        } else {
          s.consumer = waiter
        }
      }
    }
  }
  func finish(discard: Bool = false) {
    state.withLock { s in
      s.finished = true
      if discard {
        s.queue = []
        s.byteCount = 0
      }
      s.consumer?.resume(returning: nil)
      s.consumer = nil
      wake(&s)
    }
  }
  private func wake(_ s: inout State) {
    for producer in s.producers.values { producer.resume() }
    s.producers.removeAll()
  }
}
