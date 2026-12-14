import XCTest

@MainActor
final class LayoutUITests: XCTestCase {
    private let studio = #"{"servers":[{"name":"Studio","origin":"https://example.invalid"}]}"#
    private var pad: Bool { UIDevice.current.userInterfaceIdiom == .pad }

    func testFrameStability() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        let settings = #"{"servers":[{"name":"Studio","origin":"https://example.invalid"}],"hosts":[{"name":"Build Mac","host":"test.invalid","user":"dev"}]}"#
        app.launchArguments = ["--fake-sessions", "--navigation-test", "--home", "--measure-frame", "--settings-json", settings]
        app.launch()
        func frame(_ id: String) -> CGRect {
            let element = app.descendants(matching: .any).matching(identifier: id).firstMatch
            XCTAssertTrue(element.waitForExistence(timeout: 10), app.debugDescription)
            return element.frame
        }
        let expected = frame("terminal.placeholder")
        XCTAssertGreaterThan(expected.height, 100)
        func verify(_ id: String = "terminal.surface", line: UInt = #line) {
            let actual = frame(id)
            XCTAssertEqual(actual.minX, expected.minX, accuracy: 0.5, line: line)
            XCTAssertEqual(actual.minY, expected.minY, accuracy: 0.5, line: line)
            XCTAssertEqual(actual.width, expected.width, accuracy: 0.5, line: line)
            XCTAssertEqual(actual.height, expected.height, accuracy: 0.5, line: line)
        }
        app.buttons["home.w0"].tap()
        verify()
        if pad {
            app.buttons["terminal.sidebar"].tap()
            app.buttons["sidebar.close"].tap()
            verify()
        }
        app.buttons["workspace.overview"].tap()
        app.buttons["overview.w0"].tap()
        verify()
        app.buttons["Connections"].firstMatch.tap()
        verify("terminal.placeholder")
        app.buttons["home.w0"].tap()
        verify()
        if pad {
            app.buttons["Connections"].firstMatch.tap()
            verify("terminal.placeholder")
            let ssh = app.buttons.containing(.staticText, identifier: "Build Mac").firstMatch
            for (entry, title) in [(app.buttons["open.local"], "Local Shell"), (ssh, "Build Mac")] {
                if !entry.isHittable { app.swipeUp() }
                entry.tap()
                XCTAssertTrue(app.navigationBars[title].waitForExistence(timeout: 6))
                verify()
                app.buttons["Connections"].firstMatch.tap()
                verify("terminal.placeholder")
            }
        } else {
            let device = XCUIDevice.shared
            defer { device.orientation = .portrait }
            let overview = app.buttons["workspace.overview"]
            XCTAssertTrue(overview.exists)
            app.textFields.firstMatch.tap()
            if app.buttons["Continue"].exists { app.buttons["Continue"].tap() }
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 6))
            device.orientation = .landscapeLeft
            XCTAssertTrue(overview.waitForNonExistence(timeout: 6))
            XCTAssertTrue(app.keyboards.firstMatch.exists)
            device.orientation = .portrait
            XCTAssertTrue(overview.waitForExistence(timeout: 6))
        }
    }

    func testLayoutMatrix() {
        continueAfterFailure = false
        let device = XCUIDevice.shared
        let previous = device.appearance
        defer { device.appearance = previous; device.orientation = .portrait }
        let app = XCUIApplication()
        for (orientation, direction) in [("portrait", UIDeviceOrientation.portrait), ("landscape", .landscapeLeft)] {
            device.orientation = direction
            for (style, appearance) in [("light", XCUIDevice.Appearance.light), ("dark", .dark)] {
                device.appearance = appearance
                let prefix = "matrix-\(orientation)-\(style)-"
                func launch(_ arguments: String...) {
                    app.launchArguments = ["--fake-sessions", "--navigation-test", "--settings-json", studio] + arguments
                    // XCUIDevice can change SpringBoard without changing
                    // the window trait on either idiom.
                    app.launchArguments.append("--test-window-style")
                    if style == "dark" { app.launchArguments.append("--dark-window") }
                    app.launch()
                }
                func capture(_ name: String) {
                    let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
                    shot.name = prefix + name
                    shot.lifetime = .keepAlways
                    add(shot)
                }
                launch("--navigation-frames")
                let terminal = app.textFields["terminal." + style]
                XCTAssertTrue(terminal.waitForExistence(timeout: 12))
                capture("terminal")
                let step = app.buttons["navigation.step"]
                for (name, target) in [("overview", "overview.w0"), ("home", "home.w0")] {
                    for percent in [0, 25, 50, 75, 100] {
                        step.tap()
                        capture("\(name)-\(percent)")
                    }
                    step.tap()
                    let entry = app.buttons[target]
                    XCTAssertTrue(entry.wait(for: \.isHittable, toEqual: true, timeout: 8), app.debugDescription)
                    capture(name)
                    if name == "overview" {
                        entry.tap()
                        XCTAssertTrue(entry.waitForNonExistence(timeout: 6))
                    }
                }
                if pad {
                    app.buttons["home.w0"].tap()
                    app.buttons["terminal.sidebar"].tap()
                    XCTAssertTrue(app.buttons["sidebar.close"].waitForExistence(timeout: 6))
                    capture("sidebar")
                    if app.frame.width >= 1100 {
                        app.buttons["sidebar.pin"].tap()
                        XCTAssertTrue(app.buttons["terminal.sidebar"].wait(for: \.isHittable, toEqual: true, timeout: 5))
                        capture("docked")
                    }
                }
                launch("--home", "--dense", "--navigation-frames")
                XCTAssertTrue(app.buttons["home.w0"].waitForExistence(timeout: 10))
                capture("dense")
                step.tap()
                let search = app.searchFields.firstMatch
                XCTAssertTrue(search.waitForExistence(timeout: 6))
                if search.isHittable { search.tap() }
                capture("search")
                launch("--home", "--empty")
                XCTAssertTrue(app.buttons["server.Studio"].waitForExistence(timeout: 10))
                capture("empty")
                app.buttons["launch.cursor"].tap()
                XCTAssertTrue(app.navigationBars["New Session"].waitForExistence(timeout: 6))
                capture("launcher")
                app.buttons["Close"].firstMatch.tap()
                let local = app.buttons["open.local"]
                if !local.isHittable { app.swipeUp() }
                local.tap()
                XCTAssertTrue(terminal.waitForExistence(timeout: 8))
                capture("local")
                app.terminate()
            }
        }
    }
}
