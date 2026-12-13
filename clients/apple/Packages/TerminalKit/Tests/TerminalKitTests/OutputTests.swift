import Foundation
import SessionKit
import Synchronization
import Testing
@testable import TerminalKit

@Test func coalescesUntilFrameAndBoundsParserTransactions() async {
    let chunks = Mutex<[[UInt8]]>([])
    let frames = Mutex(0)
    let batch = OutputBatch(capacity: 4, feed: { data in chunks.withLock { $0.append(Array(data)) } },
                            requestFrame: { frames.withLock { $0 += 1 } })
    await batch.append(Data())
    await batch.append(Data([0, 1]))
    await batch.append(Data([2]))
    #expect(frames.withLock { $0 } == 1)
    #expect(chunks.withLock { $0.isEmpty })
    await batch.append(Data([3, 4, 5, 6, 7, 8]))
    #expect(chunks.withLock { $0 } == [[0, 1, 2, 3], [4, 5, 6, 7]])
    await batch.displayFrame()
    await batch.append(Data([9, 10]))
    await batch.flush()
    await batch.displayFrame()
    #expect(frames.withLock { $0 } == 2)
    #expect(chunks.withLock { $0 } == [[0, 1, 2, 3], [4, 5, 6, 7], [8], [9, 10]])
}

@Test func aSingleLargeWriteYieldsBetweenFrameBudgets() async {
    let frames = Mutex(0)
    let bytes = Mutex<[UInt8]>([])
    let batch = OutputBatch(capacity: 4, frameBudget: 8, feed: { chunk in bytes.withLock { $0 += chunk } },
                            requestFrame: {}, nextFrame: { frames.withLock { $0 += 1 } })
    let input = Data(0..<25)
    await batch.append(input)
    await batch.displayFrame()
    #expect(frames.withLock { $0 } == 3)
    #expect(bytes.withLock { $0 } == Array(input))
}

#if DEBUG
@Test func previewReplaysRawBytesAndClosesOnce() async throws {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: file) }
    let bytes = Data([27, 91, 50, 74, 0xff])
    try bytes.write(to: file)
    let echo = try EchoSession(replaying: file)
    let size = TerminalSize(columns: 31, rows: 9)
    await echo.start(size: size)
    await echo.start(size: .default)
    #expect(await echo.size == size)
    await echo.send(Data([13]))
    await echo.send(Data([127]))
    await echo.send(key: .init(key: "c", modifiers: .control))
    await echo.resize(.default)
    #expect(await echo.size == .default)
    await echo.close()
    await echo.send(Data([42]))
    await echo.close()
    var events: [SessionEvent] = []
    for await event in echo.events { events.append(event) }
    #expect(events == [.title("Echo"), .output(bytes), .output(Data([13, 10])), .output(Data([8, 32, 8])),
                       .output(Data([3])), .exited(code: 0, reason: nil)])
}
#endif

@Test func scrollBurstsPreserveReversalsAndStopMergingAtDispatch() {
    let drag = ScrollBurst(6)
    #expect(drag.append(4))
    #expect(!drag.append(-1))
    #expect(!drag.append(991))
    #expect(drag.take() == 10)
    #expect(!drag.append(2))
    let reverse = ScrollBurst(-1)
    #expect(reverse.append(-999))
    #expect(!reverse.append(-1))
    #expect(reverse.take() == -1000)
}
