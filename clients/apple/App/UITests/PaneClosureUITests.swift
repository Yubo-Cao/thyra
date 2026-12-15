import XCTest

@MainActor
final class PaneClosureUITests: XCTestCase {
    private let app = XCUIApplication()
    private let serverID = UUID()

    private func launch(_ arguments: String...) {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        app.launchArguments = ["--fake-sessions", "--navigation-test", "--settings-json",
            #"{"servers":[{"id":"\#(serverID)","name":"Studio","origin":"https://example.invalid"}]}"#] + arguments
        app.launch()
    }

    private func element(_ id: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: id).firstMatch
    }

    private func button(_ id: String, line: UInt = #line) -> XCUIElement {
        let button = app.buttons[id].firstMatch
        if button.exists && button.isHittable { return button }
        XCTAssertTrue(button.wait(for: \.isHittable, toEqual: true, timeout: 10), app.debugDescription, line: line)
        return button
    }

    private func exit() {
        let field = app.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.tap()
        if app.buttons["Continue"].exists { app.buttons["Continue"].tap() }
        field.typeText("exit\n")
    }

    private func shot(_ name: String) {
        let image = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        image.name = "close-" + name
        image.lifetime = .keepAlways
        add(image)
    }

    func testLastTabSelectsNothingUntilTap() {
        launch("--pane-exit-test", "--other-tabs")
        exit()
        let survivor = button("pane.p3")
        XCTAssertTrue(app.buttons["pane.p1"].waitForNonExistence(timeout: 4), app.debugDescription)
        XCTAssertFalse(app.buttons["Reconnect"].exists)
        XCTAssertFalse(app.keyboards.firstMatch.exists)
        survivor.tap()
        XCTAssertTrue(app.staticTexts["Compile"].firstMatch.waitForExistence(timeout: 6))
    }

    func testReducedMotionReturnsHome() {
        launch("--pane-exit-test", "--reduce-motion", "--sole")
        exit()
        _ = button("launch.claude")
        XCTAssertTrue(app.buttons["home.w0"].waitForNonExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Reconnect"].exists)
    }

    func testWorkspaceGoneAndSoleWorkspace() {
        for extra in ["--other-workspaces", "--sole"] {
            launch("--pane-exit-test", extra)
            exit()
            _ = button("launch.claude")
            XCTAssertTrue(app.buttons["home.w0"].waitForNonExistence(timeout: 5))
            XCTAssertFalse(app.buttons["Reconnect"].exists)
            XCTAssertEqual(app.buttons["home.w1"].exists, extra != "--sole")
        }
    }

    func testBackgroundExitAndWorkspaceTaps() {
        launch("--pane-exit-test", "--background-exit")
        let trigger = button("close.background")
        trigger.tap()
        let changed = expectation(for: NSPredicate(format: "value == %@", "2"), evaluatedWith: trigger)
        wait(for: [changed], timeout: 6)
        button("workspace.overview").tap()
        XCTAssertFalse(button("overview.w0").label.isEmpty)
        XCTAssertFalse(app.buttons["overview.w2"].exists)
        let header = button("overview.w1")
        XCTAssertTrue(header.label.contains("Done") && header.label.contains("codex"), header.label)
        _ = button("pane.p3")
        header.tap()
        XCTAssertTrue(app.buttons["pane.p3"].waitForNonExistence(timeout: 4))
        XCTAssertTrue(header.label.contains("Tests") && header.label.contains("Done"), header.label)
        header.tap()
        button("pane.p3").tap()
        XCTAssertTrue(app.staticTexts["Compile"].firstMatch.waitForExistence(timeout: 6))
        button("workspace.overview").tap()
        button("overview.w1").tap()
        XCTAssertTrue(app.staticTexts["Compile"].firstMatch.waitForExistence(timeout: 6))
        button("Connections").tap()
        _ = button("pane.p1")
        button("home.w1").tap()
        XCTAssertTrue(app.buttons["pane.p1"].waitForNonExistence(timeout: 4))
        if UIDevice.current.userInterfaceIdiom == .pad {
            let card = button("home.w1")
            XCTAssertTrue(card.label.contains("Build") && card.label.contains("Done"), card.label)
        }
        launch("--pane-exit-test", "--home")
        _ = button("home.w1")
        XCTAssertFalse(app.buttons["pane.p1"].exists)
        button("home.w1").tap()
        _ = button("pane.p1")
        button("home.w0").tap()
        XCTAssertTrue(app.staticTexts["Atlas"].firstMatch.waitForExistence(timeout: 6))
    }

    func testTouchFinishesDissolveAndSelectsSession() {
        launch("--pane-exit-test", "--other-tabs", "--closure-frames")
        exit()
        button("close.advance").tap()
        let pane = app.buttons["pane.p3"].firstMatch
        XCTAssertTrue(pane.waitForExistence(timeout: 8))
        app.coordinate(withNormalizedOffset: .zero).withOffset(.init(dx: pane.frame.midX, dy: pane.frame.midY)).tap()
        XCTAssertTrue(app.buttons["close.advance"].waitForNonExistence(timeout: 4))
        XCTAssertTrue(app.staticTexts["Compile"].firstMatch.waitForExistence(timeout: 6))
    }

    func testShatterFrames() {
        for style in ["light", "dark"] {
            launch("--pane-exit-test", "--closure-frames", "--test-window-style", "--navigation-frames",
                   style == "dark" ? "--dark-window" : "--light-window")
            exit()
            let advance = button("close.advance")
            for percent in stride(from: 0, through: 100, by: 20) {
                if percent != 0 { advance.tap() }
                if percent == 100 { _ = button("launch.claude") }
                shot("shatter-\(style)-\(percent)")
            }
        }
    }

    private func beginZoom() {
        launch("--navigation-clock=manual")
        button("workspace.overview").tap()
        _ = button("navigation.advance")
    }

    func testTapAnotherCardMidFlight() {
        beginZoom()
        let advance = button("navigation.advance")
        let page = element("navigation.page")
        shot("interrupt-0")
        advance.tap()
        shot("interrupt-20")
        advance.tap()
        shot("interrupt-40")
        let before = page.frame
        let marker = element("navigation.card.w1")
        XCTAssertTrue(marker.exists)
        app.coordinate(withNormalizedOffset: .zero).withOffset(.init(dx: marker.frame.midX, dy: marker.frame.midY)).tap()
        XCTAssertEqual(page.frame.midX, before.midX, accuracy: 1)
        XCTAssertEqual(page.frame.midY, before.midY, accuracy: 1)
        advance.tap()
        shot("interrupt-60")
        advance.tap()
        shot("interrupt-80")
        button("navigation.finish").tap()
        XCTAssertTrue(app.staticTexts["Borealis"].firstMatch.waitForExistence(timeout: 5))
        shot("interrupt-100")
    }

    func testHardwareCancelShortcutReversesStage() {
        beginZoom()
        button("navigation.advance").tap()
        let page = element("navigation.page")
        XCTAssertEqual(page.value as? String, "overview 1.0 settling")
        // Unmodified Escape is covered by stageEscapeCancelsAnOpeningZoom.
        app.typeKey(".", modifierFlags: .command)
        XCTAssertEqual(page.value as? String, "overview 0.0 settling")
        button("navigation.finish").tap()
        _ = button("workspace.overview")
    }

    func testSwipeToLastWorkspacePreparesItsOverviewAnchor() {
        launch("--dense")
        let surface = element("terminal.surface")
        XCTAssertTrue(surface.waitForExistence(timeout: 10))
        let start = surface.coordinate(withNormalizedOffset: .init(dx: 0.15, dy: 0.6))
        start.press(forDuration: 0.08, thenDragTo: start.withOffset(.init(dx: 0.6 * surface.frame.width, dy: 0)),
                    withVelocity: .slow, thenHoldForDuration: 0.12)
        XCTAssertTrue(app.staticTexts["Iris"].firstMatch.waitForExistence(timeout: 6))
        button("workspace.overview").tap()
        XCTAssertTrue(button("overview.w8").isSelected)
    }

    func testEscapeReversesZoom() {
        // Exercise the actual grid, responder chain and Escape accessory.
        // A preview TextField cannot deliver terminal keys.
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        app.launchArguments = ["--navigation-clock=manual", "--software-keyboard", "--settings-json",
            #"{"appearance":{"cursorBlinks":false},"servers":[]}"#]
        app.launch()
        button("open.local").tap()
        let grid = element("terminal.surface")
        XCTAssertTrue(grid.waitForExistence(timeout: 10))
        grid.coordinate(withNormalizedOffset: .init(dx: 0.22, dy: 0.78)).tap()
        if app.buttons["Continue"].exists { app.buttons["Continue"].tap() }
        let escape = button("Escape")
        button("workspace.overview").tap()
        button("navigation.advance").tap()
        let page = element("navigation.page")
        let before = page.frame
        escape.tap()
        XCTAssertEqual(page.value as? String, "overview 0.0 settling")
        XCTAssertEqual(page.frame.midX, before.midX, accuracy: 1)
        button("navigation.finish").tap()
        _ = button("workspace.overview")
    }

    func testTwoFingerHandoff() {
        beginZoom()
        let page = element("navigation.page")
        button("navigation.advance").tap()
        button("navigation.advance").tap()
        let initial = page.frame
        // The DEBUG recognizer maps a real XCTest drag here to two contacts.
        let origin = app.coordinate(withNormalizedOffset: .init(dx: 0.82, dy: 0.57))
        let dx = -0.56 * app.frame.width
        origin.press(forDuration: 0.08, thenDragTo: origin.withOffset(.init(dx: dx, dy: 0)),
                     withVelocity: .slow, thenHoldForDuration: 0.1)
        XCTAssertTrue((page.value as? String)?.contains("sessions") == true)
        XCTAssertEqual(page.frame.height, initial.height, accuracy: 2)
        button("navigation.finish").tap()
        XCTAssertTrue(app.staticTexts["Borealis"].firstMatch.waitForExistence(timeout: 6))
    }
}
