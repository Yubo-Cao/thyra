import XCTest

@MainActor
final class StageUITests: XCTestCase {
    private let app = XCUIApplication()
    private var surface: XCUIElement { element("terminal.surface") }
    private var active: XCUIElement { element("pane.active") }
    private var mic: XCUIElement { element("stage.microphone") }

    private func element(_ id: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: id).firstMatch
    }

    private func launch(_ style: String, dark: Bool = false) {
        continueAfterFailure = false
        let settings = #"{"appearance":{"fontSize":13,"cursorBlinks":false},"servers":[{"name":"Studio","origin":"https://example.invalid"}]}"#
        app.launchArguments = ["--fake-sessions", "--navigation-test", "--stage-test", style,
                               "--software-keyboard", "--test-window-style", "--settings-json", settings]
        if dark { app.launchArguments.append("--dark-window") }
        app.launch()
        XCTAssertTrue(active.waitForExistence(timeout: 20), app.debugDescription)
        XCTAssertTrue(mic.waitForExistence(timeout: 6))
        XCTAssertTrue(surface.exists)
    }

    private func shot(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = "stage-" + name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func tap(_ x: CGFloat, _ y: CGFloat) {
        surface.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y)).tap()
    }

    func testActivationVoiceAndReflow() {
        XCUIDevice.shared.orientation = .portrait
        launch("down")
        let bottom = element("pane.chip.p1")
        XCTAssertTrue(bottom.exists)
        XCTAssertGreaterThan(bottom.frame.minY, active.frame.maxY)
        let frame = surface.frame
        shot("portrait-light-down")
        tap(0.35, 0.75)
        XCTAssertTrue(active.wait(for: \.label, toEqual: "Review", timeout: 5), app.debugDescription)
        XCTAssertEqual(app.keyboards.count, 0)
        mic.tap()
        XCTAssertTrue(app.staticTexts["Dictating to Review"].waitForExistence(timeout: 5))
        XCTAssertEqual(surface.frame, frame)
        XCTAssertEqual(app.keyboards.count, 0)
        shot("portrait-light-recording")
        tap(0.45, 0.3)
        XCTAssertTrue(active.wait(for: \.label, toEqual: "Build", timeout: 5), app.debugDescription)
        XCTAssertTrue(app.staticTexts["Dictating to Review"].exists)
        mic.tap()
        XCTAssertTrue(app.staticTexts["Dictating to Review"].waitForNonExistence(timeout: 4))
        func delivered(_ text: String) -> Bool {
            app.descendants(matching: .any).matching(
                NSPredicate(format: "value CONTAINS %@", text)
            ).firstMatch.waitForExistence(timeout: 6)
        }
        XCTAssertTrue(delivered("Review received"), app.debugDescription)
        bottom.press(forDuration: 0.7)
        XCTAssertTrue(active.wait(for: \.label, toEqual: "Review", timeout: 5), app.debugDescription)
        XCTAssertEqual(app.keyboards.count, 0)
        XCTAssertTrue(delivered("Review received Review received"), app.debugDescription)
        XCTAssertEqual(mic.value as? String, "Off")
        tap(0.4, 0.75)
        if app.buttons["Continue"].exists { app.buttons["Continue"].tap() }
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 8))
        XCTAssertFalse(mic.exists)
        XCTAssertEqual(surface.frame, frame)
        shot("portrait-light-keyboard")
        app.buttons["Session Actions"].tap()
        app.buttons["Exit pane"].tap()
        XCTAssertTrue(active.waitForNonExistence(timeout: 6))
        XCTAssertTrue(app.staticTexts["Build"].exists)
        shot("portrait-light-survivor")
    }

    func testStageNavigation() {
        XCUIDevice.shared.orientation = .portrait
        launch("down", dark: true)
        tap(0.45, 0.74)
        XCTAssertTrue(active.wait(for: \.label, toEqual: "Review", timeout: 5), app.debugDescription)
        // Use NavigationGesture's existing XCTest contact-count adapter.
        func drag(_ x: CGFloat, _ y: CGFloat, _ dx: CGFloat, _ dy: CGFloat) {
            let start = surface.coordinate(withNormalizedOffset: .init(dx: x, dy: y))
            let end = start.withOffset(.init(dx: dx * surface.frame.width, dy: dy * surface.frame.height))
            start.press(forDuration: 0.08, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.12)
        }
        drag(0.7, 0.36, 0, -0.3)
        let card = app.buttons["overview.atlas"]
        XCTAssertTrue(card.waitForExistence(timeout: 6))
        shot("portrait-dark-overview")
        card.tap()
        XCTAssertTrue(active.waitForExistence(timeout: 6))
        XCTAssertTrue(active.wait(for: \.label, toEqual: "Review", timeout: 5), app.debugDescription)
        drag(0.8, 0.63, -0.58, 0)
        XCTAssertTrue(app.staticTexts["Server"].firstMatch.waitForExistence(timeout: 6))
        drag(0.25, 0.63, 0.58, 0)
        XCTAssertTrue(active.waitForExistence(timeout: 6))
        XCTAssertTrue(active.wait(for: \.label, toEqual: "Review", timeout: 5), app.debugDescription)
        drag(0.25, 0.35, 0, -0.26)
        XCTAssertTrue(app.buttons["home.atlas"].waitForExistence(timeout: 6))
    }

    func testLayoutMatrix() async throws {
        defer { XCUIDevice.shared.orientation = .portrait }
        for dark in [false, true] {
            for style in ["right", "three", "zoomed", "down"] {
                XCUIDevice.shared.orientation = .portrait
                launch(style, dark: dark)
                for landscape in [false, true] {
                    if landscape {
                        XCUIDevice.shared.orientation = .landscapeLeft
                        // XCTest reports the interface orientation as soon as
                        // rotation begins. Wait for the presentation frames.
                        try await Task.sleep(for: .milliseconds(850))
                        XCTAssertGreaterThan(surface.frame.width, surface.frame.height)
                    }
                    let other = element("pane.chip.p1")
                    if style == "zoomed" {
                        XCTAssertTrue(element("stage.zoomed").exists)
                        XCTAssertFalse(other.exists)
                    } else if style == "right" {
                        XCTAssertTrue(other.exists, app.debugDescription)
                        if UIDevice.current.userInterfaceIdiom == .phone && !landscape {
                            XCTAssertGreaterThan(other.frame.minY, active.frame.maxY)
                        } else {
                            XCTAssertGreaterThan(other.frame.minX, active.frame.maxX)
                        }
                    } else if style == "down" && !landscape {
                        XCTAssertGreaterThan(other.frame.minY, active.frame.maxY)
                    } else if style == "three" && !landscape {
                        XCTAssertTrue(element("pane.chip.p2").exists)
                    }
                    let prefix = (landscape ? "landscape-" : "portrait-") + (dark ? "dark-" : "light-")
                    shot(prefix + style)
                    if style == "down" {
                        mic.tap()
                        XCTAssertTrue(app.staticTexts["Dictating to Build"].waitForExistence(timeout: 4))
                        shot(prefix + "recording")
                        mic.tap()
                    }
                }
                app.terminate()
            }
        }
    }
}
