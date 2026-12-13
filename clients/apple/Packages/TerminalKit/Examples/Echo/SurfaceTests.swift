import SessionKit
import SwiftTerm
import UIKit
import XCTest
@testable import TerminalKit

private final class SlashKey: UIKey {
    override var keyCode: UIKeyboardHIDUsage { .keyboardSlash }
    override var characters: String { "\u{1f}" }
    override var charactersIgnoringModifiers: String { "/" }
    override var modifierFlags: UIKeyModifierFlags { .control }
}

private final class SlashPress: UIPress {
    private let pressedKey: UIKey
    init(_ key: UIKey) { pressedKey = key; super.init() }
    override var key: UIKey? { pressedKey }
}

private actor ProbeSession: TerminalSession {
    nonisolated let id = UUID()
    nonisolated let descriptor: SessionDescriptor
    nonisolated let events: AsyncStream<SessionEvent>
    nonisolated let output: AsyncStream<SessionEvent>.Continuation
    nonisolated let prefersSemanticKeys: Bool
    private(set) var sizes: [TerminalSize] = []
    private(set) var bytes = Data()
    private(set) var keys: [TerminalKey] = []
    private(set) var scrolls: [Int] = []
    init(semantic: Bool, kind: SessionDescriptor.Kind = .local) {
        descriptor = SessionDescriptor(kind: kind, title: "Test")
        prefersSemanticKeys = semantic
        (events, output) = AsyncStream.makeStream()
    }
    func start(size: TerminalSize) { sizes.append(size) }
    func resize(_ size: TerminalSize) { sizes.append(size) }
    func send(_ data: Data) { bytes.append(data) }
    func send(key: TerminalKey) { keys.append(key) }
    func scroll(lines: Int) { scrolls.append(lines) }
    func close() { output.finish() }
}

@MainActor
final class SurfaceTests: XCTestCase {
    private func until(_ condition: () async -> Bool, file: StaticString = #filePath, line: UInt = #line) async throws {
        let deadline = ContinuousClock.now + .seconds(10)
        while !(await condition()) {
            guard ContinuousClock.now < deadline else { XCTFail("Timed out", file: file, line: line); return }
            try await Task.sleep(for: .milliseconds(10))
        }
    }

    func testScrollPreservesGridAndPassesOnlyOverflowToHistory() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let session = ProbeSession(semantic: true, kind: .thyra)
        let host = TerminalViewController(session: session)
        host.remotePaneSize = TerminalSize(columns: 60, rows: 150)
        host.paneOverlayHeight = 40
        window.rootViewController = host
        window.makeKeyAndVisible()
        window.layoutIfNeeded()
        defer { host.detach(); window.isHidden = true }
        try await until { await !session.sizes.isEmpty }
        let viewport = try XCTUnwrap(host.viewport)
        let grid = try XCTUnwrap(viewport.subviews.flatMap(\.subviews).compactMap { $0 as? TerminalGridView }.first)
        let size = viewport.localSize
        let backing = grid.bounds
        viewport.contentOffset = CGPoint(x: 0, y: 12)
        XCTAssertEqual(viewport.panVertically(60), 8, accuracy: 0.5)
        XCTAssertEqual(viewport.contentOffset.y, -40, accuracy: 0.5)
        let bottom = viewport.contentSize.height - viewport.bounds.height
        viewport.contentOffset.y = bottom - 5
        XCTAssertEqual(viewport.panVertically(-17), -12, accuracy: 0.5)
        XCTAssertEqual(viewport.contentOffset.y, bottom, accuracy: 0.5)
        let origin = grid.convert(CGPoint.zero, to: window).y
        viewport.presentScroll(0.375)
        let delta = grid.convert(CGPoint.zero, to: window).y - origin
        XCTAssertEqual(delta, viewport.rowHeight * 0.375, accuracy: 0.5)
        XCTAssertEqual(delta * viewport.traitCollection.displayScale, (delta * viewport.traitCollection.displayScale).rounded(), accuracy: 0.01)
        host.cancelScroll()
        XCTAssertEqual(grid.convert(CGPoint.zero, to: window).y, origin, accuracy: 0.01)
        XCTAssertEqual(grid.bounds, backing)
        XCTAssertEqual(viewport.localSize, size)
        // Consecutive samples merge until the writer takes the command.
        host.scrollHistory(2)
        host.scrollHistory(3)
        host.scrollHistory(-1)
        try await until { await session.scrolls == [4] }
        host.scrollHistory(9)
        host.cancelScroll()
        host.scrollHistory(-2)
        try await until { await session.scrolls == [4, -2] }
    }

    func testSharedPaneKeepsRightEdgeAndCursorAfterZoom() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let session = ProbeSession(semantic: true, kind: .thyra)
        let host = TerminalViewController(session: session)
        window.rootViewController = host
        window.makeKeyAndVisible()
        window.layoutIfNeeded()
        defer { host.detach(); window.isHidden = true }
        try await until { await !session.sizes.isEmpty }
        let viewport = try XCTUnwrap(host.view.subviews.compactMap { $0 as? PaneViewport }.first)
        let grid = try XCTUnwrap(viewport.subviews.flatMap(\.subviews).compactMap { $0 as? TerminalGridView }.first)
        XCTAssertEqual(grid.font.fontName, TerminalFonts.maple)
        XCTAssertEqual(grid.fallbackFonts.map(\.fontName), [TerminalFonts.symbols, "PingFangSC-Regular", "AppleColorEmoji"])
        let csi = "\u{1b}["
        let frame = "\(csi)0m\(csi)H\(csi)2J\(csi)?7lrow\(csi)51;1H\(csi)216Gedge\(csi)?7h\(csi)51;219H\(csi)?25h"
        session.output.yield(.reset)
        session.output.yield(.output(Data(frame.utf8)))
        try await until { grid.accessibilityValue?.hasSuffix("edge") == true }
        XCTAssertEqual(grid.terminalDimensions.cols, 219)
        XCTAssertEqual(grid.terminalDimensions.rows, 51)
        XCTAssertGreaterThan(viewport.contentSize.width, viewport.bounds.width)
        XCTAssertEqual(viewport.bounds.maxX, viewport.contentSize.width, accuracy: 1)
        XCTAssertEqual(grid.font.pointSize, 14)
        let initial = await session.sizes[0]
        XCTAssertLessThan(initial.columns, 219)
        viewport.contentOffset = .zero
        session.output.yield(.reset)
        session.output.yield(.output(Data(frame.utf8)))
        var drained = false
        host.onEvent = { if $0 == .status("drained") { drained = true } }
        session.output.yield(.status("drained"))
        try await until { drained }
        XCTAssertEqual(viewport.contentOffset.x, 0)
        let unchanged = await session.sizes
        XCTAssertEqual(unchanged, [initial])
        host.appearance.fontSize = 20
        window.layoutIfNeeded()
        viewport.layoutIfNeeded()
        XCTAssertEqual(grid.terminalDimensions.cols, 219)
        XCTAssertEqual(grid.terminalDimensions.rows, 51)
        XCTAssertTrue(grid.accessibilityValue?.hasSuffix("edge") == true)
        try await until { await session.sizes.last?.columns == viewport.localSize.columns }
        XCTAssertLessThan(viewport.localSize.columns, initial.columns)
        host.appearance.fontSize = 48
        viewport.layoutIfNeeded()
        XCTAssertLessThanOrEqual(grid.bounds.width * grid.traitCollection.displayScale, 8192)
        XCTAssertTrue(grid.accessibilityValue?.hasSuffix("edge") == true)
        host.appearance.fontSize = 14
        viewport.layoutIfNeeded()
        XCTAssertTrue(grid.accessibilityValue?.hasSuffix("edge") == true)
        window.layoutIfNeeded()
        try await until { await session.sizes.last == initial }
        host.appearance.fontSize = 9
        window.layoutIfNeeded()
        let smallGrid = viewport.localSize
        XCTAssertEqual(grid.font.pointSize, grid.traitCollection.userInterfaceIdiom == .phone ? 12 : 13)
        host.isFollowingPane = false
        XCTAssertEqual(grid.font.pointSize, 9)
        XCTAssertEqual(viewport.localSize, smallGrid)
        XCTAssertGreaterThan(smallGrid.columns, initial.columns)
        session.output.yield(.output(Data("\(csi)0m\(csi)?7l\(csi)51;1H\(csi)0m\(csi)2Kdelta\(csi)?7h\(csi)51;5H\(csi)?25h".utf8)))
        try await until { grid.accessibilityValue == "delta" }
        XCTAssertLessThanOrEqual(viewport.contentOffset.x, 5 * grid.font.pointSize)
    }

    func testTerminalStaysInteractiveDuringOutputFlood() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let session = ProbeSession(semantic: false)
        let host = TerminalViewController(session: session)
        window.rootViewController = host
        window.makeKeyAndVisible()
        window.layoutIfNeeded()
        defer { host.detach(); window.isHidden = true }
        try await until { await !session.sizes.isEmpty }
        let grid = try XCTUnwrap(host.view.subviews.compactMap { $0 as? TerminalGridView }.first)
        let reads = 800
        let chunk = Data(repeating: 65, count: 65_536)
        let started = ContinuousClock.now
        for _ in 0..<reads { session.output.yield(.output(chunk)) }
        session.output.yield(.output(Data("\r\nfinished".utf8)))
        var complete = false
        host.onEvent = { if $0 == .status("drained") { complete = true } }
        session.output.yield(.status("drained"))
        host.send(.init(key: "c", modifiers: .control))
        try await until { await session.bytes == Data([3]) }
        XCTAssertFalse(complete)
        // Check that UI work is serviced throughout the flood. Simulator wall time
        // depends on its host; panel refresh rate is a device measurement.
        var heartbeats = 0
        while !complete, started.duration(to: .now) < .seconds(300) {
            try await Task.sleep(for: .milliseconds(20))
            heartbeats += 1
        }
        XCTAssertTrue(complete)
        XCTAssertGreaterThan(heartbeats, 1)
        XCTAssertEqual(grid.accessibilityValue, "finished")
        print("Parsed \(reads * chunk.count) bytes in \(started.duration(to: .now)); \(heartbeats) UI heartbeats")
    }

    func testLiveSurface() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let session = ProbeSession(semantic: false)
        let host = TerminalViewController(session: session)
        window.rootViewController = host
        window.makeKeyAndVisible()
        window.layoutIfNeeded()
        defer { host.detach(); window.isHidden = true }
        try await until { await !session.sizes.isEmpty }
        let grid = try XCTUnwrap(host.view.subviews.compactMap { $0 as? TerminalGridView }.first)
        let size = await session.sizes[0]
        XCTAssertEqual(size.columns, grid.terminalDimensions.cols)
        XCTAssertEqual(size.rows, grid.terminalDimensions.rows)
        XCTAssertGreaterThan(size.pixelWidth, 0)

        var received: [SessionEvent] = []
        host.onEvent = { received.append($0) }
        session.output.yield(.output(Data("\u{1b}[?1h\u{1b}=\u{1b}[?2004h\u{1b}[?1002h\u{1b}[?1006hready".utf8)))
        try await until { grid.accessibilityValue == "ready" }
        host.send(.init(key: "ArrowUp"))
        host.send(.init(key: "1", code: "Numpad1"))
        host.paste("pasted")
        let pasted = Data("\u{1b}OA\u{1b}Oq\u{1b}[200~pasted\u{1b}[201~".utf8)
        try await until { await session.bytes == pasted }
        grid.sendMouseEvent(button: 0, release: false, col: 1, row: 2)
        try await until { await session.bytes.suffix(9) == Data("\u{1b}[<0;2;3M".utf8) }
        grid.setSelectionRange(start: .init(col: 0, row: 0), end: .init(col: 5, row: 0))
        XCTAssertEqual(host.copySelection(), "ready")
        grid.copy(nil)
        XCTAssertEqual(UIPasteboard.general.string, "ready")
        let before = await session.bytes
        _ = grid.becomeFirstResponder()
        grid.setMarkedText("ni", selectedRange: NSRange(location: 2, length: 0))
        XCTAssertEqual(grid.markedTextRange.flatMap { grid.text(in: $0) }, "ni")
        try await until { grid.subviews.compactMap { $0 as? UILabel }.contains { $0.text == "ni" && !$0.isHidden } }
        let during = await session.bytes
        XCTAssertEqual(during, before)
        grid.insertText("\u{4f60}")
        try await until { await session.bytes == before + Data("\u{4f60}".utf8) }
        XCTAssertNil(grid.markedTextRange)

        session.output.yield(.output(Data("\u{1b}]52;c;aGVsbG8=\u{7}\u{1b}]2;build log\u{7}".utf8)))
        try await until { host.title == "build log" && UIPasteboard.general.string == "hello" }
        session.output.yield(.output(Data(String(repeating: "history\r\n", count: size.rows + 20).utf8)))
        session.output.yield(.reset)
        session.output.yield(.output(Data("clean".utf8)))
        try await until { grid.accessibilityValue == "clean" }
        XCTAssertFalse(String(decoding: grid.getBufferAsData(), as: UTF8.self).contains("history"))
        XCTAssertNil(host.copySelection())

        var opened: URL?
        host.onOpenURL = { opened = $0 }
        session.output.yield(.output(Data("\r\n\u{1b}]8;;https://example.com/manual\u{1b}\\Manual\u{1b}]8;;\u{1b}\\\r\nhttps://example.com/source".utf8)))
        try await until { grid.accessibilityValue == "https://example.com/source" }
        let cellHeight = grid.getOptimalFrameSize().height / CGFloat(grid.terminalDimensions.rows)
        for (row, path) in [(1, "manual"), (2, "source")] {
            let link = try XCTUnwrap(grid.linkRequest(at: CGPoint(x: 3, y: cellHeight * (CGFloat(row) + 0.5))))
            host.requestOpenLink(source: grid, request: link)
            XCTAssertEqual(opened?.absoluteString, "https://example.com/" + path)
        }

        var font = host.appearance
        font.fontSize = 18
        host.appearance = font
        try await until { await session.sizes.last?.columns ?? size.columns < size.columns }
        session.output.yield(.status("Offline"))
        session.output.yield(.bell)
        session.output.yield(.exited(code: 1, reason: "Closed"))
        try await until { received.contains(.exited(code: 1, reason: "Closed")) }
        let badge = try XCTUnwrap(host.view.subviews.compactMap { $0 as? UIStackView }.first)
        XCTAssertFalse(badge.isHidden)
        XCTAssertTrue(badge.arrangedSubviews.compactMap { $0 as? UILabel }.first?.text?.contains("[exited]") == true)
        badge.arrangedSubviews.compactMap { $0 as? UIButton }.first?.sendActions(for: .touchUpInside)
        XCTAssertEqual(received.last, TerminalViewController.reconnectRequested)
        let remote = ProbeSession(semantic: true)
        host.replaceSession(remote)
        try await until { await !remote.sizes.isEmpty }
        let stroke = TerminalKey(key: "/", code: "Slash", modifiers: .control)
        let remoteGrid = try XCTUnwrap(host.view.subviews.compactMap { $0 as? TerminalGridView }.first)
        _ = remoteGrid.becomeFirstResponder()
        let press = SlashPress(SlashKey())
        remoteGrid.pressesBegan([press], with: nil)
        try await until { await remote.keys.count >= 2 }
        remoteGrid.pressesEnded([press], with: nil)
        host.scrollHistory(3)
        try await until { await remote.scrolls == [3] }
        let remoteKeys = await remote.keys
        XCTAssertTrue(remoteKeys.allSatisfy { $0 == stroke })
        try await Task.sleep(for: .milliseconds(120))
        let afterRelease = await remote.keys
        XCTAssertEqual(afterRelease, remoteKeys)
    }
}
