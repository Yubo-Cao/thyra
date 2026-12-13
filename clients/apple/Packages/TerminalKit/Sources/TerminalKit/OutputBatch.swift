import Foundation
import Synchronization

/// Adjacent drag samples can arrive faster than the remote scroll RPC.
/// Coalesce only while still queued, without crossing a key or a reversal.
final class ScrollBurst: Sendable {
    private let lines: Mutex<Int>

    init(_ count: Int) { lines = Mutex(count) }

    func append(_ count: Int) -> Bool {
        lines.withLock { value in
            guard value != 0, value.signum() == count.signum(),
                  count.magnitude <= 1000, value.magnitude <= 1000 - count.magnitude else { return false }
            value += count
            return true
        }
    }

    func take() -> Int {
        lines.withLock { value in
            defer { value = 0 }
            return value
        }
    }
}

/// One ordered parser writer, independent of the main actor. Small reads share a frame;
/// a full batch is parsed immediately, bounding both backlog and the engine's lock hold.
actor OutputBatch {
    private let capacity: Int
    private let frameBudget: Int
    private let nextFrame: @Sendable () async -> Void
    private var parsedThisFrame = 0
    private let feed: @Sendable (ArraySlice<UInt8>) -> Void
    private let requestFrame: @Sendable () -> Void
    private var bytes: [UInt8] = []
    private var frameRequested = false

    init(capacity: Int = 8192, frameBudget: Int = 512 * 1024, feed: @escaping @Sendable (ArraySlice<UInt8>) -> Void,
         requestFrame: @escaping @Sendable () -> Void, nextFrame: @escaping @Sendable () async -> Void = {}) {
        precondition(capacity > 0 && frameBudget >= capacity)
        self.capacity = capacity
        self.frameBudget = frameBudget
        self.nextFrame = nextFrame
        self.feed = feed
        self.requestFrame = requestFrame
        bytes.reserveCapacity(capacity)
    }

    func append(_ data: Data) async {
        var offset = data.startIndex
        while offset < data.endIndex, !Task.isCancelled {
            // Give UIKit a presentation opportunity even when every read fills a
            // batch. Merely bounding each lock hold still lets a fast producer
            // outrun the render loop for the entire duration of a large write.
            if parsedThisFrame >= frameBudget {
                await nextFrame()
                if Task.isCancelled { return }
                parsedThisFrame = 0
            }
            let end = min(data.endIndex, offset + capacity - bytes.count)
            bytes.append(contentsOf: data[offset..<end])
            offset = end
            if bytes.count == capacity { flush() }
        }
        if !bytes.isEmpty, !frameRequested {
            frameRequested = true
            requestFrame()
        }
    }

    func displayFrame() {
        frameRequested = false
        flush()
        parsedThisFrame = 0
    }

    func flush() {
        guard !bytes.isEmpty else { return }
        parsedThisFrame += bytes.count
        feed(bytes[...])
        bytes.removeAll(keepingCapacity: true)
    }
}
