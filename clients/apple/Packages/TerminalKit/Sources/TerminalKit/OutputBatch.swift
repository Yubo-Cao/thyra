import Foundation

/// One ordered parser writer, independent of the main actor. Small reads share a frame;
/// a full batch is parsed immediately, bounding both backlog and the engine's lock hold.
actor OutputBatch {
    private let capacity: Int
    private let feed: @Sendable (ArraySlice<UInt8>) -> Void
    private let requestFrame: @Sendable () -> Void
    private var bytes: [UInt8] = []
    private var frameRequested = false

    init(capacity: Int = 8192, feed: @escaping @Sendable (ArraySlice<UInt8>) -> Void,
         requestFrame: @escaping @Sendable () -> Void) {
        precondition(capacity > 0)
        self.capacity = capacity
        self.feed = feed
        self.requestFrame = requestFrame
        bytes.reserveCapacity(capacity)
    }

    func append(_ data: Data) {
        var offset = data.startIndex
        while offset < data.endIndex, !Task.isCancelled {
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
    }

    func flush() {
        guard !bytes.isEmpty else { return }
        feed(bytes[...])
        bytes.removeAll(keepingCapacity: true)
    }
}
