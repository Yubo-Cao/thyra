import XCTest

/// Opt in with a disposable loopback bridge whose first workspace has tabs
/// named tab2, tab3 and tab4, each running a shell.
@MainActor
final class PreloadUITests: XCTestCase {
    /// Leaving a terminal with its keyboard up must not size the next one for
    /// a keyboard that is gone, and a listed terminal paints as it opens.
    func testLiveOpeningAfterTheKeyboard() throws {
        let env = ProcessInfo.processInfo.environment
        guard let port = env["THYRAKIT_PRELOAD_PORT"].flatMap(UInt16.init), port != 8787, port != 8788 else {
            throw XCTSkip("Requires an isolated loopback bridge")
        }
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--software-keyboard", "-debug.checkForUpdates", "NO", "--settings-json",
            #"{"servers":[{"name":"Isolated","origin":"http://127.0.0.1:\#(port)"}],"appearance":{"cursorBlinks":false}}"#]
        app.launch()
        // Nothing is read behind the notification prompt of a first launch.
        let alert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
        if alert.waitForExistence(timeout: 5) { alert.buttons.element(boundBy: 1).tap() }
        func capture(_ name: String) {
            let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            shot.name = name
            shot.lifetime = .keepAlways
            add(shot)
        }
        for tab in ["tab2", "tab3", "tab4"] {
            let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'pane.' AND label CONTAINS %@", tab)).firstMatch
            XCTAssertTrue(row.waitForExistence(timeout: 12), app.debugDescription)
            // The preload waits for the list to rest.
            Thread.sleep(forTimeInterval: env["THYRAKIT_PRELOAD_WAIT"].flatMap(Double.init) ?? 2.5)
            row.tap()
            let surface = app.descendants(matching: .any)["terminal.surface"].firstMatch
            XCTAssertTrue(surface.waitForExistence(timeout: 6))
            capture(tab + "-opening")
            Thread.sleep(forTimeInterval: 1.5)
            capture(tab + "-open")
            if tab == "tab2" {
                surface.tap()
                XCTAssertTrue(app.buttons["terminal.accessoryControl"].waitForExistence(timeout: 6))
            } else {
                // Leaving from the prompt editor announces the keyboard once more.
                app.buttons["Session Actions"].firstMatch.tap()
                app.buttons["Open Composer"].firstMatch.tap()
                let field = app.textViews["composer.input"].firstMatch
                XCTAssertTrue(field.waitForExistence(timeout: 6))
                field.tap()
                XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 6))
            }
            Thread.sleep(forTimeInterval: 1.5)
            capture(tab + "-keyboard")
            app.buttons["Connections"].firstMatch.tap()
        }
    }
}
