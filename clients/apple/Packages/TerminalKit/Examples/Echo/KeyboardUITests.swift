import XCTest

@MainActor
final class KeyboardUITests: XCTestCase {
    func testPanAndPinchSharedPane() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-keyboard-test", "-shared-pane"]
        app.launch()
        let grid = app.descendants(matching: .any).matching(identifier: "terminal.surface").firstMatch
        XCTAssertTrue(grid.waitForExistence(timeout: 8))
        let wide = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value BEGINSWITH %@", "0123456789"), object: grid)
        XCTAssertEqual(XCTWaiter.wait(for: [wide], timeout: 8), .completed)
        let initial = grid.frame
        XCTAssertGreaterThan(initial.width, 1600)
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.75, dy: 0.3))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.3))
        start.press(forDuration: 0.05, thenDragTo: end)
        XCTAssertLessThan(grid.frame.minX, initial.minX - 60)
        app.pinch(withScale: 1.5, velocity: 1)
        XCTAssertGreaterThan(grid.frame.width, initial.width)
    }

    func testTypeInTerminal() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-keyboard-test"]
        app.launch()
        let terminal = app.descendants(matching: .any).matching(identifier: "terminal.surface").firstMatch
        XCTAssertTrue(terminal.waitForExistence(timeout: 8))
        if app.buttons["Continue"].exists { app.buttons["Continue"].tap() }
        terminal.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.15)).tap()
        if app.buttons["Continue"].exists { app.buttons["Continue"].tap() }
        // A digit commits immediately on both Latin and Pinyin keyboards.
        app.typeKey("4", modifierFlags: [])
        let echoed = NSPredicate(format: "value == %@", "$ 4")
        let arrived = XCTNSPredicateExpectation(predicate: echoed, object: terminal)
        let result = XCTWaiter.wait(for: [arrived], timeout: 8)
        XCTAssertEqual(result, .completed, "Terminal after typing: " + terminal.debugDescription)
    }
}
