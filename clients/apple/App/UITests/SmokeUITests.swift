import XCTest

@MainActor
final class SmokeUITests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    private func launch(_ settings: String = "{}") -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--fake-sessions", "--settings-json", settings]
        app.launch()
        return app
    }

    func testSeededSidebarAndSettings() {
        let app = launch()
        XCTAssertTrue(app.staticTexts["kitu"].waitForExistence(timeout: 8))
        XCTAssertFalse(app.staticTexts["dev"].exists)
        app.buttons["settings"].tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 4))
        XCTAssertTrue(app.staticTexts["~/Documents"].exists)
    }

    func testCustomSettingsAndSessionPicker() {
        let app = launch(#"{"servers":[],"hosts":[{"name":"Build Mac","user":"dev","host":"test.invalid"}]}"#)
        XCTAssertTrue(
            app.buttons.containing(.staticText, identifier: "Build Mac").firstMatch.waitForExistence(timeout: 6))
        XCTAssertFalse(app.staticTexts["kitu"].exists)
        app.buttons.containing(.staticText, identifier: "Build Mac").firstMatch.tap()
        let input = app.textFields.matching(NSPredicate(format: "identifier BEGINSWITH %@", "terminal.")).firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        input.tap()
        input.typeKey("p", modifierFlags: [.command, .shift])
        XCTAssertTrue(app.navigationBars["Command Palette"].waitForExistence(timeout: 5))
    }

    func testTerminalInBothAppearances() async throws {
        let pad = UIDevice.current.userInterfaceIdiom == .pad
        let device = XCUIDevice.shared
        let old = device.appearance
        defer {
            device.appearance = old
            device.orientation = .portrait
        }
        device.appearance = .light
        let app = launch()
        device.orientation = pad ? .landscapeLeft : .portrait
        let local = app.buttons["open.local"]
        XCTAssertTrue(local.waitForExistence(timeout: 8))
        local.tap()
        XCTAssertTrue(
            app.textFields.matching(NSPredicate(format: "identifier BEGINSWITH %@", "terminal.")).firstMatch
                .waitForExistence(timeout: 5))
        for (name, style) in [("light", XCUIDevice.Appearance.light), ("dark", .dark)] {
            device.appearance = style
            XCTAssertTrue(app.textFields["terminal." + name].waitForExistence(timeout: 8))
            XCTAssertTrue(app.staticTexts["Connected"].exists)
            let image = try await settledScreenshot(dark: style == .dark)
            let shot = XCTAttachment(screenshot: image)
            shot.name = "\(pad ? "iPad" : "iPhone")-\(name)"
            shot.lifetime = .keepAlways
            add(shot)
        }
    }

    /// The appearance trait changes before the system crossfade finishes.
    /// Sample the empty center of the terminal so attachments show its actual background.
    private func settledScreenshot(dark: Bool) async throws -> XCUIScreenshot {
        let deadline = ContinuousClock.now + .seconds(8)
        repeat {
            let screenshot = XCUIScreen.main.screenshot()
            let cg = try XCTUnwrap(screenshot.image.cgImage)
            let center = CGRect(x: cg.width / 2, y: cg.height / 2, width: 1, height: 1)
            let pixel = try XCTUnwrap(cg.cropping(to: center))
            let context = try XCTUnwrap(
                CGContext(
                    data: nil, width: 1, height: 1, bitsPerComponent: 8,
                    bytesPerRow: 4, space: CGColorSpaceCreateDeviceRGB(),
                    bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
            context.draw(pixel, in: CGRect(x: 0, y: 0, width: 1, height: 1))
            let channels = try XCTUnwrap(context.data).assumingMemoryBound(to: UInt8.self)
            let brightness = (Int(channels[0]) + Int(channels[1]) + Int(channels[2])) / 3
            if dark ? brightness < 45 : brightness > 225 { return screenshot }
            try await Task.sleep(for: .milliseconds(150))
        } while .now < deadline
        XCTFail("Terminal background did not settle into the requested appearance")
        return XCUIScreen.main.screenshot()
    }

    func testPhoneTerminalFollowsWindowAppearance() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone)
        let device = XCUIDevice.shared
        let old = device.appearance
        defer { device.appearance = old }
        device.appearance = .light
        let app = XCUIApplication()
        app.launchArguments = ["-debug.checkForUpdates", "NO", "--settings-json", #"{"servers":[]}"#]
        app.launch()
        let local = app.buttons["open.local"]
        XCTAssertTrue(local.waitForExistence(timeout: 8))
        local.tap()
        XCTAssertTrue(app.staticTexts["Connected"].waitForExistence(timeout: 8))
        _ = try await settledScreenshot(dark: false)
        device.appearance = .dark
        _ = try await settledScreenshot(dark: true)
    }

    func testPaneMicrophone() async throws {
        guard let port = ProcessInfo.processInfo.environment["THYRAKIT_ISOLATED_PORT"].flatMap(UInt16.init)
        else { throw XCTSkip("Requires a disposable loopback Thyra and herdr") }
        let app = XCUIApplication()
        let settings = #"{"servers":[{"name":"Isolated","origin":"http://127.0.0.1:\#(port)"}]}"#
        app.launchArguments = ["-debug.checkForUpdates", "NO", "--settings-json", settings]
        app.launch()
        let pane = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'pane.'")).firstMatch
        XCTAssertTrue(pane.waitForExistence(timeout: 15))
        pane.tap()
        XCTAssertTrue(app.buttons["Host Microphone"].waitForExistence(timeout: 8))
        let phone = UIDevice.current.userInterfaceIdiom == .phone
        if phone {
            let terminal = app.descendants(matching: .any).matching(identifier: "terminal.surface").firstMatch
            XCTAssertTrue(terminal.waitForExistence(timeout: 8))
            terminal.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.15)).tap()
            if app.buttons["Continue"].exists { app.buttons["Continue"].tap() }
            let mic = app.buttons["terminal.accessoryMicrophone"]
            XCTAssertTrue(mic.waitForExistence(timeout: 5))
            XCTAssertTrue(mic.isHittable)
            XCTAssertEqual(app.buttons.matching(identifier: "Esc").count, 1)
            XCTAssertFalse(app.buttons["Escape"].exists)
        }
        try await Task.sleep(for: .seconds(1))
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = phone ? "iPhone-pane" : "iPad-pane"
        shot.lifetime = .keepAlways
        add(shot)
    }

    func testPhoneHasOneKeyboardAccessory() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone)
        let device = XCUIDevice.shared
        defer { device.orientation = .portrait }
        let app = XCUIApplication()
        app.launchArguments = ["-debug.checkForUpdates", "NO", "--settings-json", #"{"servers":[]}"#]
        app.launch()
        let local = app.buttons["open.local"]
        XCTAssertTrue(local.waitForExistence(timeout: 8))
        local.tap()
        let terminal = app.descendants(matching: .any).matching(identifier: "terminal.surface").firstMatch
        XCTAssertTrue(terminal.waitForExistence(timeout: 8))
        terminal.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.15)).tap()
        if app.buttons["Continue"].exists { app.buttons["Continue"].tap() }
        let dismiss = app.buttons["terminal.dismissKeyboard"]
        XCTAssertTrue(dismiss.waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons.matching(identifier: "Esc").count, 1)
        XCTAssertFalse(app.buttons["Escape"].exists)
        XCTAssertFalse(app.buttons["terminal.accessoryMicrophone"].exists)
        device.orientation = .landscapeLeft
        XCTAssertTrue(app.navigationBars.firstMatch.waitForNonExistence(timeout: 5))
        XCTAssertTrue(dismiss.isHittable)
        dismiss.tap()
        XCTAssertTrue(dismiss.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.navigationBars.firstMatch.waitForExistence(timeout: 5))
    }
}
