import XCTest

@MainActor
final class ComposerUITests: XCTestCase {
    private let app = XCUIApplication()
    private var field: XCUIElement { app.textViews["composer.input"].firstMatch }
    private var probe: XCUIElement { app.buttons["composer.probe"].firstMatch }
    private var surface: XCUIElement { app.descendants(matching: .any).matching(identifier: "terminal.surface").firstMatch }
    private var values: [String] { (probe.value as? String ?? "").components(separatedBy: "|") }

    override func setUp() async throws {
        continueAfterFailure = false
        await MainActor.run { XCUIDevice.shared.orientation = .portrait }
    }

    private var live = false

    private func launch(_ mode: String, port: UInt16? = nil, extra: String = "", keyboard: Bool = false, suggestion: String? = nil) {
        let origin = port.map { "http://127.0.0.1:\($0)" } ?? "https://example.invalid"
        app.launchArguments = (keyboard ? ["--typing-keyboard"] : []) + ["--software-keyboard", "--composer-probe", "-debug.checkForUpdates", "NO", "--settings-json",
            #"{\#(extra)"promptComposer":"\#(mode)","appearance":{"cursorBlinks":false},"servers":[{"name":"Studio","origin":"\#(origin)"}]}"#]
        if let suggestion { app.launchArguments += ["-test.suggestion", suggestion] }
        live = port != nil
        if live {
            app.launchArguments.append("--composer-live-probe")
            if mode == "off" { app.launchArguments.append("--composer-test-image") }
        } else {
            app.launchArguments += ["--fake-sessions", "--navigation-test", "--inspector-test", "--composer-test", "--fail-prompt"]
        }
        app.launch()
        if port != nil {
            let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'home.'")).firstMatch
            XCTAssertTrue(row.wait(for: \.isHittable, toEqual: true, timeout: 15))
            row.tap()
        }
        XCTAssertTrue(probe.waitForExistence(timeout: 15))
        XCTAssertTrue(surface.waitForExistence(timeout: 8))
    }

    private func waitValue(_ substring: String) {
        let predicate = NSPredicate(format: "value CONTAINS %@", substring)
        let test = XCTNSPredicateExpectation(predicate: predicate, object: probe)
        XCTAssertEqual(XCTWaiter.wait(for: [test], timeout: 8), .completed, "\(substring) in \(values)")
    }

    private func focusGrid() {
        let top = surface.coordinate(withNormalizedOffset: .zero)
        // Inline transcripts can start with a tappable path such as /review.
        // Prefer the padding or rule next to the input, even at row zero.
        var offset: CGFloat = 12
        if field.exists {
            let frame = field.frame
            let above = frame.minY - surface.frame.minY
            offset = above >= 19 ? above - 9 : frame.maxY - surface.frame.minY + 9
        }
        top.withOffset(CGVector(dx: surface.frame.width * 0.75, dy: offset)).tap()
        if app.buttons["Continue"].exists { app.buttons["Continue"].tap() }
        waitValue("|grid|")
        XCTAssertTrue(field.waitForNonExistence(timeout: 4))
    }

    private func align(_ name: String? = nil) {
        XCTAssertTrue(field.wait(for: \.isHittable, toEqual: true, timeout: 12), "\(values)")
        let snapshot = values
        let size = snapshot[0].split(separator: "x").compactMap { Int($0) }
        let canvas = snapshot[1].split(separator: ",").compactMap { Double($0) }
        guard size.count == 2, size.min() ?? 0 > 0, canvas.count == 4 else { return XCTFail("\(snapshot)") }
        // FakeSession.paint uses a one-based ANSI cursor address of rows - 4.
        // Live panes report the marker found in rendered text, before detection.
        var row = max(3, size[1] - 4) - 1
        var inset = 0
        if live {
            let marker = snapshot[6].dropFirst(4).split(separator: ",").compactMap { Int($0) }
            guard marker.count == 2, marker[0] >= 0 else { return XCTFail("\(snapshot)") }
            row = marker[0]
            inset = marker[1]
        }
        let dx = canvas[2] / Double(size[0]) * Double(inset)
        let height = canvas[3] / Double(size[1])
        let expected = [canvas[0] + dx, canvas[1] + height * Double(row), canvas[2] - 2 * dx, height]
        let frame = field.frame
        for (actual, requested) in zip([frame.minX, frame.minY, frame.width, frame.height], expected) {
            XCTAssertEqual(actual, CGFloat(requested), accuracy: 1, "\(values)")
        }
        if let name {
            attachScreen(name)
            print("COMPOSER_RECT \(name) \(snapshot[0]) \(expected.map { String($0) }.joined(separator: ",")) \(frame) screen=\(app.frame)")
        }
    }

    private func focusField() {
        field.tap()
        if app.buttons["Continue"].exists { app.buttons["Continue"].tap() }
        waitValue("|field|")
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 6))
    }

    private func compose() {
        let button = app.buttons["composer.open"].firstMatch
        XCTAssertTrue(button.wait(for: \.isHittable, toEqual: true, timeout: 6))
        button.tap()
        waitValue("|field|")
    }

    func testOverlayGridAndSend() {
        launch("off")
        XCTAssertFalse(field.exists)
        let down = surface.frame
        let downSize = values[0]
        focusGrid()
        XCTAssertTrue(app.buttons["terminal.accessoryControl"].waitForExistence(timeout: 6))
        let off = surface.frame
        let size = values[0]
        app.terminate()
        launch("automatic")
        align()
        XCTAssertEqual(surface.frame, down)
        XCTAssertEqual(values[0], downSize)
        focusField()
        align()
        let original = field.frame
        func unchanged() {
            XCTAssertEqual(surface.frame, off)
            XCTAssertEqual(values[0], size)
        }
        unchanged()
        app.typeText("one\ntwo\nthree")
        XCTAssertGreaterThan(field.frame.height, original.height)
        XCTAssertEqual(field.frame.maxY, original.maxY, accuracy: 1)
        unchanged()
        app.buttons["composer.togglePreview"].tap()
        XCTAssertTrue(app.scrollViews["composer.preview"].waitForExistence(timeout: 4))
        unchanged()
        app.buttons["composer.togglePreview"].tap()
        focusGrid()
        unchanged()
        compose()
        XCTAssertEqual(field.value as? String, "one\ntwo\nthree")
        unchanged()
        app.buttons["composer.send"].tap()
        XCTAssertTrue(app.buttons["Retry"].waitForExistence(timeout: 5))
        unchanged()
        app.buttons["Retry"].tap()
        waitValue("|field|1|")
        unchanged()
        probe.tap()
        waitValue("|1|voice fixture")
        XCTAssertFalse(field.exists)
        unchanged()
    }

    /// With a hardware keyboard, a composer that shows takes the typing
    /// without a tap, unless the setting is off.
    func testShownComposerTakesTyping() {
        for takes in [true, false] {
            launch("automatic", extra: #""composerTakesTyping":\#(takes),"#, keyboard: true)
            XCTAssertTrue(field.waitForExistence(timeout: 8), "\(values)")
            waitValue(takes ? "|field|" : "|idle|")
            if takes {
                app.typeText("typed")
                XCTAssertEqual(field.value as? String, "typed")
                // Tapping the terminal still gives it the keyboard.
                focusGrid()
            }
            attachScreen(takes ? "composer-takes" : "composer-idle")
            app.terminate()
        }
    }

    /// Claude's suggestion shows in the empty composer and goes into the draft,
    /// not into Claude's own box, which would hide the composer.
    func testSuggestionBecomesTheDraft() {
        let text = "run the tests"
        launch("automatic", keyboard: true, suggestion: text)
        waitValue("|field|0||" + text)
        attachScreen("composer-suggestion")
        app.typeText("\t")
        XCTAssertEqual(field.value as? String, text)
        waitValue("|field|0|||")
        app.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: text.count))
        waitValue("|field|0||" + text)
        attachScreen("composer-suggestion-again")
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.5)).tap()
        XCTAssertEqual(field.value as? String, text)
        waitValue("|field|0||")
    }

    func testImagePasteTargets() {
        launch("automatic")
        align()
        focusField()
        let image = "'/tmp/Atlas preview.png'"
        let paste = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Paste'")).firstMatch
        field.press(forDuration: 0.9)
        XCTAssertTrue(paste.wait(for: \.isHittable, toEqual: true, timeout: 6))
        paste.tap()
        func checkPaste(_ expected: String) {
            let inserted = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value CONTAINS %@", expected), object: field)
            XCTAssertEqual(XCTWaiter.wait(for: [inserted], timeout: 6), .completed)
        }
        checkPaste(image)
        app.typeKey("v", modifierFlags: .command)
        checkPaste(image + " " + image)
        focusGrid()
        app.typeKey("v", modifierFlags: .command)
        waitValue("|grid|0|" + image)
        surface.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.16)).press(forDuration: 0.9)
        XCTAssertTrue(paste.wait(for: \.isHittable, toEqual: true, timeout: 5))
        paste.tap()
        waitValue("|grid|0|" + image + image)
    }

    // Opt in separately because this test submits a no-op message. The host
    // harness stops only the disposable bridge at DISCONNECT, and restarts it
    // at RECOVER. The real TUI stays alive in its private Herdr throughout.
    func testLiveDelivery() throws {
        let env = ProcessInfo.processInfo.environment
        guard env["THYRAKIT_COMPOSER_DELIVERY"] == "1",
              let port = env["THYRAKIT_COMPOSER_PORT"].flatMap(UInt16.init), port != 8787, port != 8788 else {
            throw XCTSkip("Requires the isolated delivery harness")
        }
        launch("automatic", port: port)
        let take = app.buttons["pane.takeControl"]
        XCTAssertTrue(take.waitForExistence(timeout: 12))
        align()
        take.tap()
        XCTAssertTrue(take.waitForNonExistence(timeout: 8))
        focusField()
        probe.tap()
        waitValue("|grid|")
        XCTAssertTrue(field.waitForNonExistence(timeout: 6))
        print("COMPOSER_VOICE")
        let open = app.buttons["composer.open"].firstMatch
        XCTAssertTrue(open.waitForNonExistence(timeout: 8))
        app.typeKey("u", modifierFlags: .control)
        compose()
        app.typeText("/")
        XCTAssertEqual(field.value as? String, "/")
        app.typeText(XCUIKeyboardKey.delete.rawValue)
        XCTAssertEqual(field.value as? String ?? "", "")
        app.typeKey(.upArrow, modifierFlags: [])
        waitValue("|grid|")
        // History may recall a multi-line prompt. Return to the empty entry.
        app.typeKey(.downArrow, modifierFlags: [])
        app.typeKey("u", modifierFlags: .control)
        if !open.waitForExistence(timeout: 2) {
            // Cursor navigates the recalled text one line at a time.
            app.typeKey("k", modifierFlags: .control)
            app.typeText(XCUIKeyboardKey.delete.rawValue)
            app.typeKey("u", modifierFlags: .control)
        }
        XCTAssertTrue(open.waitForExistence(timeout: 6))
        app.typeText("/")
        XCTAssertTrue(open.waitForNonExistence(timeout: 6))
        print("COMPOSER_PICKER")
        app.typeKey(.escape, modifierFlags: [])
        app.typeKey("u", modifierFlags: .control)
        compose()
        app.typeText("Reply only OK.\nNo tools or work.")
        print("COMPOSER_DISCONNECT")
        let offline = NSPredicate(format: "identifier == 'terminal.linkQuality' AND (label CONTAINS 'Offline' OR label CONTAINS 'Reconnecting')")
        XCTAssertTrue(app.descendants(matching: .any).matching(offline).firstMatch.waitForExistence(timeout: 15))
        app.buttons["composer.send"].tap()
        XCTAssertTrue(app.staticTexts["Queued"].firstMatch.waitForExistence(timeout: 6))
        let retry = app.buttons["Retry"].firstMatch
        XCTAssertTrue(retry.waitForExistence(timeout: 25))
        print("COMPOSER_RECOVER")
        if retry.exists { retry.tap() }
        XCTAssertTrue(app.scrollViews["composer.outbox"].firstMatch.waitForNonExistence(timeout: 35))
        align()
        print("COMPOSER_SENT")
    }

    func testLiveGridImagePaste() throws {
        let env = ProcessInfo.processInfo.environment
        guard let port = env["THYRAKIT_GRID_PASTE_PORT"].flatMap(UInt16.init), port != 8787, port != 8788 else {
            throw XCTSkip("Requires a disposable echo pane on a loopback bridge")
        }
        launch("off", port: port)
        focusGrid()
        waitValue("images=0")
        surface.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.16)).press(forDuration: 0.9)
        let paste = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Paste'")).firstMatch
        XCTAssertTrue(paste.wait(for: \.isHittable, toEqual: true, timeout: 5))
        paste.tap()
        waitValue("images=1")
        app.typeKey("v", modifierFlags: .command)
        waitValue("images=2")
        XCTAssertFalse(field.exists)
        attachScreen("grid-images")
    }

    func testLiveApproval() throws {
        let env = ProcessInfo.processInfo.environment
        guard let port = env["THYRAKIT_APPROVAL_PORT"].flatMap(UInt16.init), port != 8787, port != 8788 else {
            throw XCTSkip("Requires a disposable pane waiting for approval")
        }
        launch("automatic", port: port)
        waitValue("menu=true")
        XCTAssertFalse(field.exists)
        XCTAssertFalse(app.buttons["composer.open"].exists)
        attachScreen("approval-\(port)")
        // The first line can be an actionable path (e.g. /init).
        // Focus the grid away from the links and the approval choices.
        surface.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.35)).tap()
        waitValue("|grid|")
        XCTAssertFalse(field.exists)
    }

    private func attachScreen(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    func testLiveAgent() throws {
        let env = ProcessInfo.processInfo.environment
        guard let port = env["THYRAKIT_COMPOSER_PORT"].flatMap(UInt16.init), port != 8787, port != 8788 else {
            throw XCTSkip("Requires a disposable agent in an isolated loopback pane")
        }
        launch("automatic", port: port)
        defer { XCUIDevice.shared.orientation = .portrait }
        for orientation in [UIDeviceOrientation.portrait, .landscapeLeft] {
            XCUIDevice.shared.orientation = orientation
            let name = orientation == .portrait ? "portrait" : "landscape"
            align(name + "-down")
            focusField()
            // A simulator may initially present just the hardware accessory.
            // Exercise the field and clear the draft before measuring the box.
            app.typeText("a\nb")
            XCTAssertEqual(field.value as? String, "a\nb")
            app.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 3))
            XCTAssertEqual(field.value as? String ?? "", "")
            let keyboard = app.keyboards.firstMatch.frame
            XCTAssertGreaterThan(keyboard.intersection(app.frame).height, 100, "Software keyboard is offscreen")
            print("COMPOSER_KEYBOARD \(name) \(keyboard)")
            align(name + "-up")
            focusGrid()
            compose()
            align()
            app.buttons["composer.dismiss"].tap()
            XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 8))
        }
    }
}
