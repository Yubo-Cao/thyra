import XCTest

/// Home, the overview and the iPad sidebar list each workspace's tabs as
/// headings with one named row per terminal, as herdr-app does.
@MainActor
final class SessionTreeUITests: XCTestCase {
    private let studio = #"{"servers":[{"name":"Studio","origin":"https://example.invalid"}]}"#
    private var pad: Bool { UIDevice.current.userInterfaceIdiom == .pad }

    func testSessionTree() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        for style in ["light", "dark"] {
            let app = XCUIApplication()
            app.launchArguments = ["--fake-sessions", "--navigation-test", "--session-tree", "--home",
                                   "--test-window-style", "--settings-json", studio]
            if style == "dark" { app.launchArguments.append("--dark-window") }
            app.launch()
            func capture(_ name: String) {
                let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
                shot.name = (pad ? "iPad-" : "iPhone-") + style + "-" + name
                shot.lifetime = .keepAlways
                add(shot)
            }
            func row(_ id: String) -> XCUIElement {
                let element = app.buttons[id].firstMatch
                for _ in 0..<4 where !element.waitForExistence(timeout: 1.5) { app.swipeUp(velocity: .slow) }
                XCTAssertTrue(element.waitForExistence(timeout: 5), "\(id)\n\(app.debugDescription)")
                return element
            }
            let ids = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'p_'"))

            // Multi-tab workspaces start expanded: tab headings, then sessions.
            XCTAssertEqual(row("tab.t0").label, "main")
            XCTAssertEqual(row("pane.p0").label, "THYRA \u{79fb}\u{52a8}\u{7aef}\u{534f}\u{8bae}\u{517c}\u{5bb9}, claude, main")
            XCTAssertTrue((row("pane.p0").value as? String)?.hasPrefix("Working") == true)
            XCTAssertEqual(row("pane.p1").label, "thyra, main")
            XCTAssertTrue((row("pane.p2").value as? String)?.hasPrefix("Background") == true)
            XCTAssertFalse(app.buttons["agents.Studio"].exists)
            XCTAssertEqual(ids.count, 0, app.debugDescription)
            capture("home")
            XCTAssertEqual(row("tab.t2").label, "Tab 3")
            XCTAssertEqual(row("pane.p3").label, "server, Tab 3")
            XCTAssertTrue((row("pane.p4").value as? String)?.hasPrefix("Needs input") == true)
            XCTAssertEqual(row("pane.p5").label, "Terminal, main")
            XCTAssertEqual(row("pane.p6").label, "theme, codex, main")
            XCTAssertEqual(ids.count, 0, app.debugDescription)

            let notes = row("Tabs in notes")
            if !notes.isHittable { app.swipeUp(velocity: .slow) }
            notes.tap()
            XCTAssertEqual(row("pane.p10").label, "notes, pi, notes")
            XCTAssertEqual(row("pane.p10").value as? String, "quantum-flux")
            capture("home-scrolled")

            // A session row opens that session, not its tab's focused one.
            row("pane.p7").tap()
            XCTAssertTrue(app.staticTexts["bun run dev"].firstMatch.waitForExistence(timeout: 8))
            if pad {
                app.buttons["terminal.sidebar"].tap()
                XCTAssertTrue(app.buttons["sidebar.close"].waitForExistence(timeout: 6))
                XCTAssertTrue(row("workspace.w0").exists)
                XCTAssertEqual(row("tab.t5").label, "Tab 1")
                XCTAssertEqual(row("pane.p8").label, "config, claude, Tab 1")
                XCTAssertTrue(row("pane.p7").isSelected)
                XCTAssertEqual(ids.count, 0, app.debugDescription)
                capture("sidebar")
                row("tab.t1").tap()
                XCTAssertTrue(app.buttons["sidebar.close"].waitForNonExistence(timeout: 6))
                XCTAssertTrue(app.staticTexts["Rebuild the web sidebar"].firstMatch.waitForExistence(timeout: 6))
            } else {
                app.buttons["workspace.overview"].tap()
                XCTAssertTrue(row("overview.w1").exists)
                capture("overview")
            }
        }
    }
}
