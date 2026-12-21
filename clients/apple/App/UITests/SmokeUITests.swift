import XCTest

@MainActor
final class SmokeUITests: XCTestCase {
    override func setUp() async throws {
        continueAfterFailure = false
        await MainActor.run { XCUIDevice.shared.orientation = .portrait }
    }

    private func launch(_ settings: String = "{}", testWindowStyle: Bool = false) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--fake-sessions", "--settings-json", settings]
        if testWindowStyle { app.launchArguments.append("--test-window-style") }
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

    private var builtInMic: String {
        UIDevice.current.userInterfaceIdiom == .phone ? "iPhone microphone" : "iPad microphone"
    }

    private func openMicrophoneSettings(_ app: XCUIApplication) {
        let settings = app.buttons["settings"]
        XCTAssertTrue(settings.waitForExistence(timeout: 8))
        settings.tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 4))
        let picker = app.buttons["settings.microphone"]
        if !picker.exists || !picker.isHittable { app.swipeUp() }
        XCTAssertTrue(picker.waitForExistence(timeout: 4))
        picker.tap()
        XCTAssertTrue(app.navigationBars["Microphone"].waitForExistence(timeout: 4))
    }

    func testMicrophoneSettings() {
        let app = launch(#"{"servers":[]}"#)
        openMicrophoneSettings(app)
        XCTAssertTrue(app.buttons["Automatic"].isSelected)
        app.buttons[builtInMic].tap()
        XCTAssertTrue(app.buttons[builtInMic].isSelected)
        app.navigationBars["Microphone"].buttons.firstMatch.tap()
        app.buttons["settings.microphone"].tap()
        XCTAssertTrue(app.buttons[builtInMic].isSelected)
    }

    func testMissingMicrophoneSettings() {
        let app = launch(#"{"servers":[],"microphone":{"uid":"missing","name":"Studio USB"}}"#)
        openMicrophoneSettings(app)
        let saved = app.buttons["Studio USB (Unavailable)"]
        XCTAssertTrue(saved.isSelected)
        XCTAssertFalse(saved.isEnabled)
        app.buttons["Automatic"].tap()
        XCTAssertTrue(saved.waitForNonExistence(timeout: 3))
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
        let app = launch(testWindowStyle: true)
        device.orientation = pad ? .landscapeLeft : .portrait
        let local = app.buttons["open.local"]
        XCTAssertTrue(local.waitForExistence(timeout: 8))
        local.tap()
        XCTAssertTrue(
            app.textFields.matching(NSPredicate(format: "identifier BEGINSWITH %@", "terminal.")).firstMatch
                .waitForExistence(timeout: 5))
        for (name, style) in [("light", XCUIDevice.Appearance.light), ("dark", .dark)] {
            if pad { device.appearance = style }
            if style == .dark { app.buttons["appearance.toggle"].tap() }
            XCTAssertTrue(app.textFields["terminal." + name].waitForExistence(timeout: 8))
            XCTAssertTrue(app.staticTexts["Connected"].exists)
            let image = try await settledScreenshot(dark: style == .dark)
            let shot = XCTAttachment(screenshot: image)
            shot.name = "\(pad ? "iPad" : "iPhone")-\(name)"
            shot.lifetime = .keepAlways
            add(shot)
        }
    }

    func testPadFollowsSystemAppearance() throws {
        guard UIDevice.current.userInterfaceIdiom == .pad else { throw XCTSkip("iPad only") }
        let device = XCUIDevice.shared
        let previous = device.appearance
        defer { device.appearance = previous }
        device.appearance = .light
        let app = XCUIApplication()
        app.launchArguments = ["--fake-sessions", "--observe-system-style", "--settings-json", #"{"servers":[]}"#]
        app.launch()
        func scene(_ style: String) -> XCUIElement {
            app.descendants(matching: .any).matching(identifier: "scene." + style).firstMatch
        }
        XCTAssertTrue(scene("light").waitForExistence(timeout: 8))
        app.buttons["open.local"].tap()
        XCTAssertTrue(app.textFields["terminal.light"].waitForExistence(timeout: 8))
        device.appearance = .dark
        #if targetEnvironment(simulator)
        // Some runtimes acknowledge the change only in SpringBoard. Check
        // a fresh scene before reporting that limitation. A dark scene with
        // a light terminal must always fail.
        if !scene("dark").waitForExistence(timeout: 4) && scene("light").exists {
            app.launch()
            if !scene("dark").waitForExistence(timeout: 4) && scene("light").exists {
                throw XCTSkip("Simulator did not deliver XCUIDevice dark appearance to the app scene")
            }
            app.buttons["open.local"].tap()
        }
        #endif
        XCTAssertTrue(scene("dark").waitForExistence(timeout: 8))
        XCTAssertTrue(app.textFields["terminal.dark"].waitForExistence(timeout: 8))
    }

    func testLocalShellWindowActions() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad)
        let app = launch(#"{"servers":[]}"#)
        let local = app.buttons["open.local"]
        XCTAssertTrue(local.waitForExistence(timeout: 8))
        local.tap()
        XCTAssertTrue(app.navigationBars["Local Shell"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Connections"].firstMatch.exists)
        app.buttons["Session Actions"].tap()
        XCTAssertTrue(app.buttons["Move to New Window"].firstMatch.waitForExistence(timeout: 5))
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
        let app = XCUIApplication()
        app.launchArguments = ["-debug.checkForUpdates", "NO", "--settings-json", #"{"appearance":{"cursorBlinks":false},"servers":[]}"#]
        app.launchArguments.append("--test-window-style")
        app.launch()
        let local = app.buttons["open.local"]
        XCTAssertTrue(local.waitForExistence(timeout: 8))
        local.tap()
        XCTAssertTrue(app.staticTexts["Connected"].waitForExistence(timeout: 8))
        _ = try await settledScreenshot(dark: false)
        app.buttons["appearance.toggle"].tap()
        _ = try await settledScreenshot(dark: true)
    }

    private func openWorkspace(_ app: XCUIApplication) {
        let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'home.'")).firstMatch
        XCTAssertTrue(row.wait(for: \.isHittable, toEqual: true, timeout: 15))
        row.tap()
        XCTAssertTrue(app.buttons["workspace.overview"].wait(for: \.isHittable, toEqual: true, timeout: 12))
    }

    /// Opening or switching to a pane only watches it. Fit it to this
    /// screen before asserting that this device sizes its grid.
    private func fitToScreen(_ app: XCUIApplication) {
        let fit = app.buttons["pane.takeControl"]
        if fit.waitForExistence(timeout: 8) { fit.tap() }
    }

    private func showKeyboard(_ app: XCUIApplication) {
        let terminal = app.descendants(matching: .any).matching(identifier: "terminal.surface").firstMatch
        XCTAssertTrue(terminal.waitForExistence(timeout: 8))
        // The host login banner can contain a tappable help URL near the top.
        terminal.coordinate(withNormalizedOffset: CGVector(dx: 0.22, dy: 0.78)).tap()
        if app.buttons["Continue"].exists { app.buttons["Continue"].tap() }
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 6))
        XCTAssertTrue(app.buttons["terminal.accessoryControl"].waitForExistence(timeout: 5))
    }

    private func tapReturn(_ app: XCUIApplication) {
        // iOS 27 exposes Return as a button with a localized label.
        let button = app.keyboards.buttons["Return"]
        if button.exists { button.tap() } else { app.keyboards.keys["return"].tap() }
    }

    private func waitForRow(_ text: String, in app: XCUIApplication) {
        let row = app.descendants(matching: .any).matching(
            NSPredicate(format: "identifier == 'terminal.surface' AND value CONTAINS %@", text)).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 8), app.debugDescription)
    }

    func testPhoneLocalControlKeys() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone)
        let app = XCUIApplication()
        app.launchArguments = ["-debug.checkForUpdates", "NO", "--settings-json", #"{"appearance":{"cursorBlinks":false},"servers":[]}"#]
        app.launch()
        XCTAssertTrue(app.buttons["open.local"].waitForExistence(timeout: 8))
        app.buttons["open.local"].tap()
        showKeyboard(app)
        app.typeText("mkdir -p proof; cd proof")
        tapReturn(app)
        waitForRow("~/proof", in: app)
        app.typeText("discard")
        waitForRow("discard", in: app)
        app.buttons["terminal.accessoryControl"].tap()
        app.keyboards.keys["c"].tap()
        app.typeText("again")
        waitForRow("again", in: app)
        app.typeKey("c", modifierFlags: .control)
        app.buttons["terminal.accessoryControl"].tap()
        app.keyboards.keys["d"].tap()
        XCTAssertTrue(app.buttons["Reconnect"].waitForExistence(timeout: 5))
    }

    func testPhoneShiftAndSymbolMenu() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone)
        let app = XCUIApplication()
        app.launchArguments = ["--software-keyboard", "--settings-json", #"{"appearance":{"cursorBlinks":false},"servers":[]}"#]
        app.launch()
        let local = app.buttons["open.local"]
        XCTAssertTrue(local.waitForExistence(timeout: 8))
        local.tap()
        showKeyboard(app)

        let shift = app.buttons["terminal.accessoryShift"]
        shift.tap()
        XCTAssertTrue(shift.isSelected)
        XCTAssertEqual(shift.value as? String, "Next key")
        app.buttons["terminal.accessoryMore"].tap()
        let slash = app.buttons["/"].firstMatch
        XCTAssertTrue(slash.waitForExistence(timeout: 5))
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        slash.tap()
        XCTAssertTrue(slash.waitForNonExistence(timeout: 5))
        XCTAssertFalse(shift.isSelected)
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        waitForRow("?", in: app)
        shift.tap()
        app.keyboards.keys["b"].tap()
        waitForRow("?B", in: app)
        XCTAssertFalse(shift.isSelected)
        // Commit plain text even when the simulator uses a composing keyboard.
        app.typeText("a")
        waitForRow("?Ba", in: app)
    }

    func testPaneComposerAndMarkdown() throws {
        guard let port = ProcessInfo.processInfo.environment["THYRAKIT_ISOLATED_PORT"].flatMap(UInt16.init)
        else { throw XCTSkip("Requires a disposable loopback Thyra and herdr") }
        let app = XCUIApplication()
        let settings = #"{"promptComposer":"manual","servers":[{"name":"Studio","origin":"http://127.0.0.1:\#(port)"}]}"#
        app.launchArguments = ["--software-keyboard", "-debug.checkForUpdates", "NO", "--settings-json", settings]
        app.launch()
        openWorkspace(app)
        fitToScreen(app)
        XCTAssertTrue(app.staticTexts["Controlled here"].waitForExistence(timeout: 10))
        let actions = app.buttons["Session Actions"]
        actions.tap()
        app.buttons["Open Composer"].tap()
        let input = app.descendants(matching: .any).matching(identifier: "composer.input").firstMatch
        XCTAssertTrue(input.wait(for: \.isHittable, toEqual: true, timeout: 6))
        if app.buttons["Continue"].exists { app.buttons["Continue"].tap() }
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 6))
        input.typeText("Summarize the latest changes")
        XCTAssertLessThanOrEqual(input.frame.maxY, keyboard.frame.minY)
        XCTAssertTrue(app.buttons["composer.send"].isHittable)
        XCTAssertTrue(app.buttons["workspace.overview"].isHittable)
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "Terminal-composer"
        shot.lifetime = .keepAlways
        add(shot)
        app.buttons["composer.togglePreview"].tap()
        XCTAssertTrue(app.scrollViews["composer.preview"].waitForExistence(timeout: 5))
        actions.tap()
        app.buttons["Read Output as Markdown"].tap()
        XCTAssertTrue(app.navigationBars["Terminal Output"].waitForExistence(timeout: 5))
        app.navigationBars["Terminal Output"].buttons["Close"].tap()
        XCTAssertTrue(input.wait(for: \.isHittable, toEqual: true, timeout: 6))
        XCTAssertEqual(input.value as? String, "Summarize the latest changes")
    }

    func testWorkspaceOverviewPreservesKeyboard() throws {
        guard let port = ProcessInfo.processInfo.environment["THYRAKIT_ISOLATED_PORT"].flatMap(UInt16.init)
        else { throw XCTSkip("Requires a disposable loopback Thyra and herdr") }
        let app = XCUIApplication()
        let settings = #"{"appearance":{"cursorBlinks":false},"servers":[{"name":"Isolated","origin":"http://127.0.0.1:\#(port)"}]}"#
        app.launchArguments = ["--software-keyboard", "-debug.checkForUpdates", "NO", "--settings-json", settings]
        app.launch()
        openWorkspace(app)
        fitToScreen(app)
        XCTAssertTrue(app.staticTexts["Controlled here"].waitForExistence(timeout: 8))
        showKeyboard(app)
        app.buttons["workspace.overview"].tap()
        let cards = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'overview.'"))
        XCTAssertTrue(cards.firstMatch.waitForExistence(timeout: 4))
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        cards.element(boundBy: cards.count > 1 ? 1 : 0).tap()
        XCTAssertTrue(cards.firstMatch.waitForNonExistence(timeout: 4))
        fitToScreen(app)
        XCTAssertTrue(app.staticTexts["Controlled here"].waitForExistence(timeout: 8))
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        app.typeKey("o", modifierFlags: [.command, .shift])
        XCTAssertTrue(cards.firstMatch.waitForExistence(timeout: 4))
        // Use the header outside the grid. A screen-relative coordinate
        // can land on the New Workspace card when the keyboard is up.
        let heading = app.staticTexts["workspace.heading"]
        heading.tap()
        XCTAssertTrue(cards.firstMatch.waitForNonExistence(timeout: 4))
        app.buttons["workspace.overview"].tap()
        XCTAssertTrue(cards.firstMatch.waitForExistence(timeout: 4))
        let header = heading.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        header.press(forDuration: 0.05, thenDragTo: header.withOffset(CGVector(dx: 0, dy: 180)))
        XCTAssertTrue(cards.firstMatch.waitForNonExistence(timeout: 4))
        app.buttons["workspace.overview"].tap()
        XCTAssertTrue(cards.firstMatch.waitForExistence(timeout: 4))
        // The overview shortcut toggles both ways while the terminal keeps focus.
        // WindowGridTests also dispatches the unmodified Escape command.
        app.typeKey("o", modifierFlags: [.command, .shift])
        XCTAssertTrue(cards.firstMatch.waitForNonExistence(timeout: 4))
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        if UIDevice.current.userInterfaceIdiom == .pad {
            let sidebar = app.buttons["sidebar.close"]
            app.typeKey("s", modifierFlags: [.control, .command])
            XCTAssertTrue(sidebar.waitForExistence(timeout: 5))
            // Use the real accessory key with the software keyboard.
            // WindowGridTests dispatches hardware Escape via UIResponder.
            app.buttons["Escape"].tap()
            XCTAssertTrue(sidebar.waitForNonExistence(timeout: 5))
            XCTAssertTrue(app.keyboards.firstMatch.exists)
        }
    }

    // A disposable POSIX shell. Keep the cursor over the result so VoiceOver's
    // current line exposes exactly what the remote PTY received, including CR.
    func testPhoneMouseModeRawBytes() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone)
        guard let port = ProcessInfo.processInfo.environment["THYRAKIT_ISOLATED_PORT"].flatMap(UInt16.init)
        else { throw XCTSkip("Requires a disposable loopback Thyra and herdr") }
        let app = XCUIApplication()
        let settings = #"{"appearance":{"cursorBlinks":false},"servers":[{"name":"Isolated","origin":"http://127.0.0.1:\#(port)"}]}"#
        app.launchArguments = ["-debug.checkForUpdates", "NO", "--settings-json", settings]
        app.launch()
        openWorkspace(app)
        fitToScreen(app)
        XCTAssertTrue(app.staticTexts["Controlled here"].waitForExistence(timeout: 8))
        showKeyboard(app)
        app.typeText(#"stty raw -echo; printf '\033[?25l\033[?1002h\033[?1006h\r\nRAW%s' READY; x=$(dd bs=1 count=6 2>/dev/null|od -An -tx1|tr -s ' '); stty sane; printf '\033[?1002l\033[?1006l\033[?25h\r\n%s' "$x"; read answer"# + "\n")
        waitForRow("RAWREADY", in: app)
        app.buttons["terminal.dismissKeyboard"].tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        showKeyboard(app)
        app.typeText("ok")
        tapReturn(app)
        app.buttons["terminal.accessoryControl"].tap()
        app.keyboards.keys["c"].tap()
        app.typeKey("d", modifierFlags: .control)
        app.typeKey("c", modifierFlags: .control)
        waitForRow("6f 6b 0d 03 04 03", in: app)
        app.typeText("\n")
    }

    private func microphonePane(useKeyboard: Bool = true) throws -> (XCUIApplication, XCUIElement) {
        guard let port = ProcessInfo.processInfo.environment["THYRAKIT_MIC_PORT"].flatMap(UInt16.init)
        else { throw XCTSkip("Requires a disposable loopback pane with a microphone sink and recording permission") }
        let app = XCUIApplication()
        let settings = #"{"appearance":{"cursorBlinks":false},"servers":[{"name":"Isolated","origin":"http://127.0.0.1:\#(port)"}]}"#
        app.launchArguments = ["--silent-test-mic", "-debug.checkForUpdates", "NO", "--settings-json", settings]
        app.launch()
        openWorkspace(app)
        fitToScreen(app)
        XCTAssertTrue(app.staticTexts["Controlled here"].waitForExistence(timeout: 8))
        let accessory = useKeyboard && UIDevice.current.userInterfaceIdiom == .phone
        if accessory { showKeyboard(app) }
        let mic = accessory ? app.buttons["terminal.accessoryMicrophone"] : app.buttons["Host Microphone"].firstMatch
        XCTAssertTrue(mic.waitForExistence(timeout: 6))
        return (app, mic)
    }

    func testMicrophoneButtonPicker() throws {
        let (app, mic) = try microphonePane(useKeyboard: false)
        let picker = app.buttons["Choose microphone"]
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        picker.press(forDuration: 0.8)
        XCTAssertTrue(app.navigationBars["Microphone"].waitForExistence(timeout: 5))
        app.buttons[builtInMic].tap()
        app.navigationBars["Microphone"].buttons["Done"].tap()
        XCTAssertTrue(app.navigationBars["Microphone"].waitForNonExistence(timeout: 5))
        XCTAssertEqual(mic.value as? String, "Off")
        picker.tap()
        XCTAssertTrue(app.buttons[builtInMic].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons[builtInMic].isSelected)
        app.navigationBars["Microphone"].buttons["Done"].tap()
    }

    func testRepeatedMicrophoneHolds() throws {
        let (app, mic) = try microphonePane()
        let level = app.descendants(matching: .any)["Microphone level"]
        for index in 0..<4 {
            if index == 0 {
                mic.tap()
                XCTAssertTrue(level.waitForExistence(timeout: 8))
                mic.tap()
            } else {
                mic.press(forDuration: 1)
            }
            let off = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == 'Off'"), object: mic)
            wait(for: [off], timeout: 6)
            XCTAssertFalse(app.alerts.firstMatch.exists)
        }
    }

    func testMicrophoneKeepsGridAndKeyboard() throws {
        let (app, mic) = try microphonePane()
        let phone = UIDevice.current.userInterfaceIdiom == .phone
        let terminal = app.descendants(matching: .any).matching(identifier: "terminal.surface").firstMatch
        let size = terminal.frame.size
        mic.tap()
        let level = app.descendants(matching: .any)["Microphone level"]
        XCTAssertTrue(level.waitForExistence(timeout: 10))
        XCTAssertEqual(size, terminal.frame.size)
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "Recording"
        shot.lifetime = .keepAlways
        add(shot)
        mic.tap()
        XCTAssertTrue(level.waitForNonExistence(timeout: 5))
        XCTAssertTrue(mic.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertEqual(size, terminal.frame.size)
        if phone { XCTAssertTrue(app.keyboards.firstMatch.exists) }
    }

    func testViewModeAndTakeControl() throws {
        guard let port = ProcessInfo.processInfo.environment["THYRAKIT_ISOLATED_PORT"].flatMap(UInt16.init)
        else { throw XCTSkip("Requires a disposable loopback Thyra and herdr") }
        let app = XCUIApplication()
        let settings = #"{"appearance":{"cursorBlinks":false},"servers":[{"name":"Isolated","origin":"http://127.0.0.1:\#(port)"}],"defaultPaneMode":"view"}"#
        app.launchArguments = ["-debug.checkForUpdates", "NO", "--settings-json", settings]
        app.launch()
        openWorkspace(app)
        let take = app.buttons["pane.takeControl"]
        XCTAssertTrue(take.waitForExistence(timeout: 8))
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "View Mode"
        shot.lifetime = .keepAlways
        add(shot)
        take.tap()
        XCTAssertTrue(app.staticTexts["Controlled here"].waitForExistence(timeout: 8))
        app.buttons["Session Actions"].tap()
        app.descendants(matching: .any)["View Mode"].firstMatch.tap()
        XCTAssertTrue(take.waitForExistence(timeout: 8))
    }

    func testPaneMicrophone() async throws {
        guard let port = ProcessInfo.processInfo.environment["THYRAKIT_ISOLATED_PORT"].flatMap(UInt16.init)
        else { throw XCTSkip("Requires a disposable loopback Thyra and herdr") }
        let app = XCUIApplication()
        let settings = #"{"appearance":{"cursorBlinks":false},"servers":[{"name":"Isolated","origin":"http://127.0.0.1:\#(port)"}]}"#
        app.launchArguments = ["-debug.checkForUpdates", "NO", "--settings-json", settings]
        app.launch()
        openWorkspace(app)
        XCTAssertTrue(app.buttons["Host Microphone"].waitForExistence(timeout: 8))
        let phone = UIDevice.current.userInterfaceIdiom == .phone
        if phone {
            fitToScreen(app)
            XCTAssertTrue(app.staticTexts["Controlled here"].waitForExistence(timeout: 8))
            showKeyboard(app)
            let mic = app.buttons["terminal.accessoryMicrophone"]
            XCTAssertTrue(mic.waitForExistence(timeout: 5))
            XCTAssertTrue(mic.isHittable)
            XCTAssertEqual(app.buttons.matching(identifier: "Escape").count, 1)
            XCTAssertFalse(app.buttons["Esc"].exists)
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
        app.launchArguments = ["-debug.checkForUpdates", "NO", "--settings-json", #"{"appearance":{"cursorBlinks":false},"servers":[]}"#]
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
        XCTAssertEqual(app.buttons.matching(identifier: "Escape").count, 1)
        XCTAssertFalse(app.buttons["Esc"].exists)
        XCTAssertFalse(app.buttons["terminal.accessoryMicrophone"].exists)
        device.orientation = .landscapeLeft
        XCTAssertTrue(app.navigationBars["Local Shell"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(dismiss.isHittable)
        dismiss.tap()
        XCTAssertTrue(dismiss.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.navigationBars["Local Shell"].waitForExistence(timeout: 5))
    }
}
