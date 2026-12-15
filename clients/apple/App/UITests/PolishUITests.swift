import XCTest

@MainActor
final class PolishUITests: XCTestCase {
    func testNavigation() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--fake-sessions", "--navigation-test", "--settings-json",
            #"{"servers":[{"name":"Studio","origin":"https://example.invalid"}]}"#]
        app.launch()
        let surface = app.descendants(matching: .any).matching(identifier: "terminal.surface").firstMatch
        let overview = app.buttons["workspace.overview"]
        XCTAssertTrue(overview.waitForExistence(timeout: 10))
        func drag(_ x: CGFloat, _ y: CGFloat, _ dx: CGFloat, _ dy: CGFloat) {
            let start = surface.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y))
            let end = start.withOffset(CGVector(dx: dx * surface.frame.width, dy: dy * surface.frame.height))
            start.press(forDuration: 0.08, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.12)
        }
        func shot(_ name: String) {
            let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            shot.name = (UIDevice.current.userInterfaceIdiom == .pad ? "iPad-" : "iPhone-") + name
            shot.lifetime = .keepAlways
            add(shot)
        }
        XCTAssertTrue(surface.waitForExistence(timeout: 5))
        drag(0.8, 0.6, -0.58, 0)
        XCTAssertTrue(app.staticTexts["Borealis"].firstMatch.waitForExistence(timeout: 6))
        let card = app.buttons["overview.w1"]
        drag(0.7, 0.36, 0, -0.3)
        XCTAssertTrue(card.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(card.isSelected)
        shot("Overview")
        card.tap()
        XCTAssertTrue(card.waitForNonExistence(timeout: 4))
        if UIDevice.current.userInterfaceIdiom == .pad {
            app.buttons["terminal.sidebar"].tap()
            let cedar = app.buttons["pane.p2"]
            XCTAssertTrue(cedar.waitForExistence(timeout: 5))
            cedar.tap()
            XCTAssertTrue(cedar.waitForNonExistence(timeout: 5))
            XCTAssertTrue(app.staticTexts["Cedar"].firstMatch.waitForExistence(timeout: 5))
            // Exercise the other entry point and the scrim. Keyboard
            // shortcuts need the real grid responder in SmokeUITests.
            app.buttons["Session Actions"].tap()
            app.buttons["Show Sidebar"].tap()
            XCTAssertTrue(cedar.waitForExistence(timeout: 5))
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.82, dy: 0.35)).tap()
            XCTAssertTrue(cedar.waitForNonExistence(timeout: 5))
        }
        app.buttons["terminal.files"].tap()
        XCTAssertTrue(app.staticTexts["README.md"].waitForExistence(timeout: 5))
        shot("Files")
        app.staticTexts["README.md"].tap()
        XCTAssertTrue(app.staticTexts["Atlas"].firstMatch.waitForExistence(timeout: 5))
        shot("Markdown")
        app.navigationBars.buttons.firstMatch.tap()
        app.staticTexts["Sources"].tap()
        app.staticTexts["App.swift"].tap()
        XCTAssertTrue(app.staticTexts["swift"].firstMatch.waitForExistence(timeout: 4))
        shot("Source")
        app.buttons["inspector.done"].tap()
        XCTAssertTrue(overview.wait(for: \.isHittable, toEqual: true, timeout: 5))
        overview.tap()
        XCTAssertTrue(card.waitForExistence(timeout: 5))
        app.buttons["workspace.newSession"].tap()
        XCTAssertTrue(app.navigationBars["New Session"].waitForExistence(timeout: 5))
        let option = app.buttons["Cursor"].firstMatch
        if !option.isHittable { app.swipeUp() }
        XCTAssertTrue(option.waitForExistence(timeout: 5))
        shot("NewSession")
        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(overview.waitForExistence(timeout: 4))
        drag(0.3, 0.34, 0, -0.25)
        XCTAssertTrue(overview.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["launch.claude"].exists)
        let cursor = app.buttons["launch.cursor"]
        XCTAssertTrue(cursor.isHittable)
        shot("Home")
        cursor.tap()
        XCTAssertTrue(app.navigationBars["New Session"].waitForExistence(timeout: 5))
        if !option.isHittable { app.swipeUp() }
        XCTAssertTrue(option.wait(for: \.isSelected, toEqual: true, timeout: 5))
    }

    func testZoomFrames() {
        continueAfterFailure = false
        let device = XCUIDevice.shared
        let previous = device.appearance
        defer { device.appearance = previous }
        let platform = UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
        for (style, appearance) in [("light", XCUIDevice.Appearance.light), ("dark", .dark)] {
            device.appearance = appearance
            let app = XCUIApplication()
            app.launchArguments = ["--fake-sessions", "--navigation-test", "--navigation-frames", "--settings-json",
                #"{"servers":[{"name":"Studio","origin":"https://example.invalid"}]}"#]
            app.launchArguments.append("--test-window-style")
            if style == "dark" { app.launchArguments.append("--dark-window") }
            app.launch()
            let terminal = app.textFields["terminal." + style]
            XCTAssertTrue(terminal.waitForExistence(timeout: 12))
            func capture(_ name: String) {
                let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
                shot.name = "\(platform)-\(style)-\(name)"
                shot.lifetime = .keepAlways
                add(shot)
            }
            let step = app.buttons["navigation.step"]
            for (name, target) in [("overview", "overview.w0"), ("home", "home.w0")] {
                var frames: [CGRect] = []
                for percent in [0, 25, 50, 75, 100] {
                    step.tap()
                    if name == "home" && platform == "iPad" {
                        let face = app.descendants(matching: .any).matching(identifier: "navigation.face").firstMatch
                        XCTAssertTrue(face.waitForExistence(timeout: 3))
                        XCTAssertEqual(face.value as? String, "1.0")
                        frames.append(face.frame)
                    }
                    capture("\(name)-\(percent)")
                }
                step.tap()
                let entry = app.buttons[target]
                XCTAssertTrue(entry.wait(for: \.isHittable, toEqual: true, timeout: 6), app.debugDescription)
                if let pane = frames.first, let card = frames.last {
                    XCTAssertEqual(card.minX, entry.frame.minX, accuracy: 1)
                    XCTAssertEqual(card.minY, entry.frame.minY, accuracy: 1)
                    XCTAssertEqual(card.width, entry.frame.width, accuracy: 1)
                    XCTAssertLessThan(card.height, entry.frame.height)
                    for index in [2, 3] {
                        let progress = CGFloat(index) / 4
                        for key in [\CGRect.minX, \.minY, \.width, \.height] {
                            // The target follows the scaled destination, including its
                            // displacement from the center of the window.
                            let scale = 0.93 + 0.07 * progress
                            let pivot: CGFloat = key == \CGRect.minX ? app.frame.midX : key == \CGRect.minY ? app.frame.midY : 0
                            let live = pivot + (card[keyPath: key] - pivot) * scale
                            let expected = pane[keyPath: key] * (1 - progress) + live * progress
                            XCTAssertEqual(frames[index][keyPath: key], expected, accuracy: 1)
                        }
                    }
                }
                capture(name)
                entry.tap()
                XCTAssertTrue(entry.waitForNonExistence(timeout: 6))
                XCTAssertTrue(terminal.waitForExistence(timeout: 6))
            }
            app.terminate()
        }
    }
}
