import XCTest

/// Home, the overview and the iPad sidebar list one row per terminal with its
/// tab's name right above its own, or over the sessions of a split tab.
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

            // Multi-tab workspaces start expanded. A split tab has a heading;
            // a tab with one terminal is named in that terminal's row.
            XCTAssertEqual(row("tab.t0").label, "main")
            XCTAssertEqual(row("pane.p0").label, "THYRA \u{79fb}\u{52a8}\u{7aef}\u{534f}\u{8bae}\u{517c}\u{5bb9}, claude, main")
            XCTAssertTrue((row("pane.p0").value as? String)?.hasPrefix("Working") == true)
            XCTAssertEqual(row("pane.p1").label, "thyra, main")
            XCTAssertEqual(row("pane.p2").label, "Rebuild the web sidebar, codex, web")
            XCTAssertTrue((row("pane.p2").value as? String)?.hasPrefix(
                "Waiting for Slurm, slurm:caltech/10533035,10533036") == true)
            // The tab's name takes a line, and space sets the next tab apart.
            XCTAssertGreaterThan(row("pane.p2").frame.height, row("pane.p1").frame.height)
            XCTAssertEqual(row("pane.p2").frame.minY - row("pane.p1").frame.maxY, 8, accuracy: 1)
            XCTAssertEqual(row("pane.p0").frame.minY, row("tab.t0").frame.maxY, accuracy: 1)
            XCTAssertFalse(app.buttons["agents.Studio"].exists)
            XCTAssertEqual(ids.count, 0, app.debugDescription)
            capture("home")
            XCTAssertEqual(row("pane.p3").label, "server, Tab 3")
            XCTAssertFalse(app.buttons["tab.t1"].exists)
            XCTAssertFalse(app.buttons["tab.t2"].exists)
            XCTAssertTrue((row("pane.p4").value as? String)?.hasPrefix("Needs input") == true)
            XCTAssertEqual(row("pane.p5").label, "Terminal, main")
            XCTAssertEqual(row("pane.p6").label, "theme, codex, main")
            XCTAssertEqual(ids.count, 0, app.debugDescription)

            let notes = row("Tabs in notes")
            // Clear of the home indicator, which swallows a tap on the last row.
            if !notes.isHittable || notes.frame.maxY > app.frame.maxY - 60 { app.swipeUp(velocity: .slow) }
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
                XCTAssertEqual(row("pane.p8").label, "config, claude")
                XCTAssertFalse(app.buttons["tab.t5"].exists)
                XCTAssertTrue(row("pane.p7").isSelected)
                XCTAssertEqual(ids.count, 0, app.debugDescription)
                capture("sidebar")
                row("pane.p2").tap()
                XCTAssertTrue(app.buttons["sidebar.close"].waitForNonExistence(timeout: 6))
                XCTAssertTrue(app.staticTexts["Rebuild the web sidebar"].firstMatch.waitForExistence(timeout: 6))
            } else {
                app.buttons["workspace.overview"].tap()
                XCTAssertTrue(row("overview.w1").exists)
                capture("overview")
            }
        }
    }

    /// Folders nest in the list, fold with what they hold, and stay folded.
    func testFolders() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--fake-sessions", "--navigation-test", "--session-tree", "--folders", "--home",
                               "--settings-json", studio]
        app.launch()
        func capture(_ name: String) {
            let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            shot.name = (pad ? "iPad-" : "iPhone-") + name
            shot.lifetime = .keepAlways
            add(shot)
        }
        let personal = app.buttons["folder.Personal"], side = app.buttons["folder.Personal/Side projects"]
        XCTAssertTrue(personal.waitForExistence(timeout: 8), app.debugDescription)
        if (personal.value as? String)?.hasPrefix("Collapsed") == true { personal.tap() }
        XCTAssertTrue(side.waitForExistence(timeout: 5))
        XCTAssertEqual(personal.value as? String, "Expanded, 3 workspaces")
        XCTAssertGreaterThan(side.frame.minY, personal.frame.minY)
        capture("folders")

        side.press(forDuration: 1.2)
        XCTAssertTrue(app.buttons["Rename Folder"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Move to Folder"].exists)
        capture("folder-menu")
        app.buttons["Rename Folder"].tap()
        XCTAssertTrue(app.alerts["Rename Folder"].waitForExistence(timeout: 5))
        app.alerts.buttons["Cancel"].tap()

        personal.tap()
        XCTAssertTrue(side.waitForNonExistence(timeout: 5))
        XCTAssertFalse(app.buttons["home.w0"].exists)
        XCTAssertTrue(app.buttons["home.w3"].waitForExistence(timeout: 5))
        capture("folders-collapsed")
        personal.tap()
        XCTAssertTrue(side.waitForExistence(timeout: 5))
    }
}
