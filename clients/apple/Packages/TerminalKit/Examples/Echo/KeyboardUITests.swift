import XCTest

@MainActor
final class KeyboardUITests: XCTestCase {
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
