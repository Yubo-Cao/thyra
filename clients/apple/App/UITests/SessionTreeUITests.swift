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

    /// Workspaces, folders and sessions are organized by dragging their rows.
    func testDragging() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--fake-sessions", "--navigation-test", "--session-tree", "--folders", "--home",
                               "--settings-json", studio]
        app.launch()
        func capture(_ name: String) {
            let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            shot.name = (pad ? "iPad-" : "iPhone-") + "drag-" + name
            shot.lifetime = .keepAlways
            add(shot)
        }
        func row(_ id: String) -> XCUIElement { app.buttons[id].firstMatch }
        /// `x` and `y` are where on the target the finger lets go.
        func drag(_ from: String, to target: String, x: CGFloat = 0.5, y: CGFloat = 0.5) {
            XCTAssertTrue(row(from).waitForExistence(timeout: 5), "\(from)\n\(app.debugDescription)")
            for _ in 0..<4 where !row(from).isHittable { app.swipeUp(velocity: .slow) }
            XCTAssertTrue(row(target).exists, "\(target)\n\(app.debugDescription)")
            row(from).coordinate(withNormalizedOffset: .init(dx: 0.3, dy: 0.5)).press(
                forDuration: 0.6, thenDragTo: row(target).coordinate(withNormalizedOffset: .init(dx: x, dy: y)),
                withVelocity: 300, thenHoldForDuration: 0.6)
        }
        func value(_ id: String, _ expected: String) {
            let match = NSPredicate(format: "value == %@", expected)
            let done = XCTWaiter().wait(for: [expectation(for: match, evaluatedWith: row(id))], timeout: 5)
            if done != .completed { capture("failed") }
            XCTAssertEqual(done, .completed, "\(id): \(row(id).value ?? "")")
        }
        let side = "folder.Personal/Side projects"
        XCTAssertTrue(row("folder.Personal").waitForExistence(timeout: 8), app.debugDescription)
        value("folder.Personal", "Expanded, 3 workspaces")
        // Fold the sessions away, so that every row is on screen.
        for title in ["thyra", "site"] {
            let tabs = row("Tabs in " + title)
            if tabs.value as? String == "Expanded" { tabs.tap() }
        }
        capture("before")

        // Onto a folder: filed there.
        drag("home.w3", to: "folder.Personal", y: 0.7)
        value("folder.Personal", "Expanded, 4 workspaces")
        capture("filed")

        // By an edge: beside that row, in its folder.
        if pad { drag("home.w2", to: "home.w0", x: 0.06) } else { drag("home.w2", to: "home.w0", y: 0.1) }
        value(side, "Expanded, 3 workspaces")
        let first = row("home.w2").frame, second = row("home.w0").frame
        XCTAssertTrue(pad ? first.minX < second.minX : first.minY < second.minY)
        capture("reordered")

        // A session onto another workspace: it moves there.
        row("Tabs in site").tap()
        XCTAssertTrue(row("pane.p7").waitForExistence(timeout: 5))
        drag("pane.p7", to: "home.w2")
        XCTAssertTrue(app.staticTexts["config"].firstMatch.exists || row("home.w2").exists)
        if (row("Tabs in config").value as? String) == "Collapsed" { row("Tabs in config").tap() }
        let moved = NSPredicate { _, _ in
            let pane = row("pane.p7")
            return pane.exists && row("home.w2").exists && pane.frame.minY > row("home.w2").frame.minY
                && row("pane.p8").exists && pane.frame.minX == row("pane.p8").frame.minX
                && (self.pad || pane.frame.maxY <= row("home.w0").frame.minY)
        }
        XCTAssertEqual(XCTWaiter().wait(for: [expectation(for: moved, evaluatedWith: nil)], timeout: 6), .completed,
                       app.debugDescription)
        capture("session-moved")
        // Its old workspace has one tab left, which starts folded.
        if (row("Tabs in site").value as? String) == "Collapsed" { row("Tabs in site").tap() }
        XCTAssertTrue(row("pane.p4").waitForExistence(timeout: 5))
        XCTAssertGreaterThan(row("pane.p4").frame.minY, row("home.w1").frame.minY)

        // Onto a workspace: nested in it.
        row("Tabs in site").tap()
        drag("home.w3", to: "home.w1")
        XCTAssertTrue(row("nested.w1").waitForExistence(timeout: 6), app.debugDescription)
        value(side, "Expanded, 4 workspaces")
        if !pad { XCTAssertGreaterThan(row("home.w3").frame.minX, row("home.w1").frame.minX) }
        capture("nested")
        row("nested.w1").tap()
        XCTAssertTrue(row("home.w3").waitForNonExistence(timeout: 5))
        capture("nested-hidden")
        row("nested.w1").tap()
        XCTAssertTrue(row("home.w3").waitForExistence(timeout: 5))

        // A whole folder, out to the top level, with what is nested in it.
        drag(side, to: "server.Studio")
        XCTAssertTrue(row("folder.Side projects").waitForExistence(timeout: 5), app.debugDescription)
        value("folder.Side projects", "Expanded, 4 workspaces")
        XCTAssertTrue(row("nested.w1").exists)
        capture("folder-out")

        // Out of its parent again, from the menu.
        row("home.w3").press(forDuration: 1.2)
        XCTAssertTrue(app.buttons["Move into Workspace"].waitForExistence(timeout: 5))
        app.buttons["Move Out of site"].tap()
        XCTAssertTrue(row("nested.w1").waitForNonExistence(timeout: 5))
        // What is folded outlives the test.
        row("Tabs in thyra").tap()
    }
}
