import XCTest

@MainActor final class InboxUITests: XCTestCase {
    private func launch() -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--fake-sessions", "--navigation-test", "--session-tree", "--home", "--settings-json",
            #"{"servers":[{"name":"Studio","origin":"https://example.invalid"}]}"#]
        app.launch()
        let inbox = app.buttons["inbox"]
        XCTAssertTrue(inbox.waitForExistence(timeout: 10))
        inbox.tap()
        XCTAssertTrue(app.buttons["inbox.form"].firstMatch.waitForExistence(timeout: 5))
        keep(app, name: "list")
        return app
    }

    private func keep(_ app: XCUIApplication, name: String = #function) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "Inbox-" + name
        shot.lifetime = .keepAlways
        add(shot)
    }

    func testFormIsAnswered() {
        let app = launch()
        app.buttons["inbox.form"].firstMatch.tap()
        let send = app.buttons["card.send"]
        XCTAssertTrue(app.staticTexts["Which model?"].waitForExistence(timeout: 5))
        app.buttons["Large, 9 hours"].firstMatch.tap()
        app.buttons["Extra"].firstMatch.tap()
        keep(app)
        for _ in 0..<4 where !send.isHittable { app.swipeUp() }
        XCTAssertTrue(send.isEnabled)
        send.tap()
        for _ in 0..<4 where !app.staticTexts["Large"].exists { app.swipeDown() }
        XCTAssertTrue(app.staticTexts["Large"].waitForExistence(timeout: 5))
        XCTAssertFalse(send.exists)
        keep(app)
    }

    func testPageAnswers() {
        let app = launch()
        app.buttons["inbox.page"].firstMatch.tap()
        let use = app.webViews.buttons["Use 0.4"]
        XCTAssertTrue(use.waitForExistence(timeout: 10))
        keep(app)
        use.tap()
        XCTAssertTrue(app.descendants(matching: .any)["card.answered"].firstMatch.waitForExistence(timeout: 5))
    }

    func testFileOpensAtOnce() {
        let app = launch()
        app.buttons["inbox.file"].firstMatch.tap()
        XCTAssertTrue(app.webViews.staticTexts["Atlas"].waitForExistence(timeout: 10))
        keep(app)
    }

    /// Bark opens this link when its notification is tapped.
    func testLinkOpensCard() throws {
        let app = launch()
        app.open(try XCTUnwrap(URL(string: "thyra://card/00000000-0000-4000-8000-000000000001")))
        XCTAssertTrue(app.staticTexts["Delete the old checkpoints?"].waitForExistence(timeout: 15))
        keep(app)
        app.buttons["Keep"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Your Answer"].waitForExistence(timeout: 5))
    }
}
