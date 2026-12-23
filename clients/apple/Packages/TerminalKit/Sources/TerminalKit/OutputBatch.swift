import Foundation
import Synchronization

/// One ordered parser writer, independent of the main actor. Small reads share a frame;
/// a full batch is parsed immediately, bounding both backlog and the engine's lock hold.
/// A batch holds a full screen's repaint, so that no one can read half of it.
actor OutputBatch {
    private let capacity: Int
    private let frameBudget: Int
    private let nextFrame: @Sendable () async -> Void
    private var parsedThisFrame = 0
    private let feed: @Sendable (ArraySlice<UInt8>) -> Void
    private let requestFrame: @Sendable () -> Void
    private var bytes: [UInt8] = []
    private var frameRequested = false

    init(capacity: Int = 64 * 1024, frameBudget: Int = 512 * 1024, feed: @escaping @Sendable (ArraySlice<UInt8>) -> Void,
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
        var split = false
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
            if bytes.count == capacity {
                flush()
                split = offset < data.endIndex
            }
        }
        // One read is one repaint. Its rest must not wait for the next frame
        // with half of it on the screen: new rows above, old ones below.
        if split { flush() }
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
