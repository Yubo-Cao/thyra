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

    private func tapMic() {
        // XCTest can choose the top-left corner of the accessibility
        // frame, outside the circular glass control on iPad.
        mic.coordinate(withNormalizedOffset: .init(dx: 0.5, dy: 0.5)).tap()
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
        tapMic()
        XCTAssertTrue(app.staticTexts["Dictating to Review"].waitForExistence(timeout: 8), app.debugDescription)
        XCTAssertEqual(surface.frame, frame)
        XCTAssertEqual(app.keyboards.count, 0)
        shot("portrait-light-recording-review")
        tap(0.45, 0.3)
        XCTAssertTrue(active.wait(for: \.label, toEqual: "Build", timeout: 5), app.debugDescription)
        XCTAssertTrue(app.staticTexts["Dictating to Review"].exists)
        tapMic()
        XCTAssertTrue(app.staticTexts["Dictating to Review"].waitForNonExistence(timeout: 4))
        XCTAssertTrue(delivered("Review received"), app.debugDescription)
        tap(0.35, 0.75)
        XCTAssertTrue(active.wait(for: \.label, toEqual: "Review", timeout: 5))
        tap(0.4, 0.75)
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 8))
        // A newly created SE can present the system typing tutorial
        // after the keyboard has finished sliding in.
        let tutorial = app.buttons["Continue"]
        if tutorial.waitForExistence(timeout: 2) {
            tutorial.tap()
            XCTAssertTrue(tutorial.waitForNonExistence(timeout: 4))
        }
        // On iPad XCTest exposes the hardware-keyboard accessory alone
        // as a keyboard. The mic stays available without the software keys.
        let accessoryOnly = UIDevice.current.userInterfaceIdiom == .pad && keyboard.frame.height < 120
        if accessoryOnly {
            XCTAssertTrue(app.buttons["terminal.accessoryControl"].exists)
            XCTAssertTrue(mic.isHittable)
        } else {
            XCTAssertTrue(mic.waitForNonExistence(timeout: 4))
        }
        XCTAssertEqual(surface.frame, frame)
        shot(accessoryOnly ? "portrait-light-accessory" : "portrait-light-keyboard")
        app.buttons["Session Actions"].tap()
        app.buttons["Exit pane"].tap()
        XCTAssertTrue(active.waitForNonExistence(timeout: 6))
        XCTAssertTrue(app.staticTexts["Build"].exists)
        shot("portrait-light-survivor")
    }

    private func delivered(_ text: String) -> Bool {
        app.descendants(matching: .any).matching(
            NSPredicate(format: "identifier == 'pane.grid' AND value CONTAINS %@", text)
        ).firstMatch.waitForExistence(timeout: 6)
    }

    /// An isolated down split named Build / Review. The test microphone
    /// produces silence and the disposable sink returns "stage-test".
    func testLoopbackDictation() throws {
        guard let port = ProcessInfo.processInfo.environment["THYRAKIT_STAGE_PORT"].flatMap(UInt16.init),
              ![0, 8787, 8788].contains(port) else { throw XCTSkip("Requires an isolated split and mic sink") }
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        // This sink implements the streaming route. Keep a slow simulator
        // from opting into the separate file upload API.
        let settings = #"{"voiceInputMode":"liveStream","promptComposer":"off","appearance":{"cursorBlinks":false},"servers":[{"name":"Stage","origin":"http://127.0.0.1:\#(port)"}]}"#
        app.launchArguments = ["--silent-test-mic", "--software-keyboard", "-debug.checkForUpdates", "NO",
                               "--settings-json", settings]
        app.launch()
        let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'home.'")).firstMatch
        XCTAssertTrue(row.wait(for: \.isHittable, toEqual: true, timeout: 15))
        row.tap()
        XCTAssertTrue(active.waitForExistence(timeout: 15), app.debugDescription)
        // Opening a split only watches it. Fit it to this screen first.
        let fit = app.buttons["pane.takeControl"]
        if fit.waitForExistence(timeout: 12) { fit.tap() }
        XCTAssertTrue(app.staticTexts["Controlled here"].waitForExistence(timeout: 12))
        if active.label == "Review" { tap(0.4, 0.3) }
        XCTAssertTrue(active.wait(for: \.label, toEqual: "Build", timeout: 6))
        let frame = surface.frame
        tap(0.4, 0.75)
        XCTAssertTrue(active.wait(for: \.label, toEqual: "Review", timeout: 6))
        XCTAssertEqual(app.keyboards.count, 0)
        tapMic()
        XCTAssertTrue(app.staticTexts["Dictating to Review"].waitForExistence(timeout: 12), app.debugDescription)
        XCTAssertEqual(app.keyboards.count, 0)
        XCTAssertEqual(surface.frame, frame)
        tap(0.4, 0.3)
        XCTAssertTrue(active.wait(for: \.label, toEqual: "Build", timeout: 6))
        tapMic()
        XCTAssertTrue(delivered("stage-test"), app.debugDescription)
        let grids = app.descendants(matching: .any).matching(identifier: "pane.grid").allElementsBoundByIndex
        let recipient = try XCTUnwrap(grids.first { ($0.value as? String)?.contains("stage-test") == true })
        XCTAssertGreaterThan(recipient.frame.minY, frame.midY)
        XCTAssertEqual(app.keyboards.count, 0)
    }

    /// A one-finger drag moves SwiftTerm's own scrollback, as herdr-core
    /// panes keep their history locally. No navigation adapter: a real drag.
    func testLocalHistoryDrag() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let settings = #"{"appearance":{"fontSize":13,"cursorBlinks":false},"servers":[{"name":"Studio","origin":"https://example.invalid"}]}"#
        app.launchArguments = ["--fake-sessions", "--stage-test", "zoomed", "--local-history",
                               "--software-keyboard", "--test-window-style", "--settings-json", settings]
        app.launch()
        XCTAssertTrue(active.waitForExistence(timeout: 20), app.debugDescription)
        XCTAssertTrue(delivered("$ "), app.debugDescription)
        let start = surface.coordinate(withNormalizedOffset: .init(dx: 0.5, dy: 0.25))
        let end = start.withOffset(.init(dx: 0, dy: surface.frame.height * 0.5))
        start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.3)
        shot("local-history")
        // The cursor row now shows a seeded line, read from local history.
        XCTAssertTrue(delivered("history "), String(describing: element("pane.grid").value))
    }

    func testLongPressSelectsInMouseTrackingAgent() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let settings = #"{"promptComposer":"off","servers":[{"name":"Studio","origin":"https://example.invalid"}]}"#
        app.launchArguments = ["--fake-sessions", "--stage-test", "zoomed", "--local-history", "--app-scroll",
                               "--software-keyboard", "--test-window-style", "--settings-json", settings]
        app.launch()
        XCTAssertTrue(active.waitForExistence(timeout: 20))
        XCTAssertTrue(delivered("\u{276f}"))
        let grid = element("pane.grid")
        let start = grid.coordinate(withNormalizedOffset: .init(dx: 0.06, dy: 0.18))
        let end = grid.coordinate(withNormalizedOffset: .init(dx: 0.35, dy: 0.32))
        start.press(forDuration: 0.65, thenDragTo: end)
        let copy = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Copy'")).firstMatch
        XCTAssertTrue(copy.waitForExistence(timeout: 5))
    }

    /// The screen's rows are copied at once, then the agent gets the drag and
    /// its own Markdown replaces them, though the pane keeps repainting.
    func testAgentCopyReplacesTheDrawnOne() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        for style in ["light", "dark"] {
            let settings = #"{"promptComposer":"off","servers":[{"name":"Studio","origin":"https://example.invalid"}]}"#
            app.launchArguments = ["--fake-sessions", "--stage-test", "zoomed", "--local-history", "--app-scroll", "--agent-copy",
                                   "--software-keyboard", "--test-window-style", "--settings-json", settings]
            if style == "dark" { app.launchArguments.append("--dark-window") }
            app.launch()
            XCTAssertTrue(active.waitForExistence(timeout: 20))
            XCTAssertTrue(delivered("\u{276f}"))
            shot("mixed-" + style)
            let grid = element("pane.grid"), probe = element("app.copy")
            XCTAssertTrue(probe.waitForExistence(timeout: 5))
            func copied(_ format: String, _ value: String) -> Bool {
                let test = XCTNSPredicateExpectation(predicate: NSPredicate(format: format, value), object: probe)
                return XCTWaiter.wait(for: [test], timeout: 6) == .completed
            }
            let start = grid.coordinate(withNormalizedOffset: .init(dx: 0.02, dy: 0.18))
            let end = grid.coordinate(withNormalizedOffset: .init(dx: 0.6, dy: 0.32))
            if UIDevice.current.userInterfaceIdiom == .pad {
                start.click(forDuration: 0.1, thenDragTo: end)
            } else {
                start.press(forDuration: 0.65, thenDragTo: end)
                let copy = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Copy'")).firstMatch
                XCTAssertTrue(copy.waitForExistence(timeout: 5))
                shot("selection-" + style)
                copy.tap()
            }
            XCTAssertTrue(copied("value BEGINSWITH '1|' AND value CONTAINS %@", "**"), String(describing: probe.value))
            shot("copied-" + style)
        }
        // A link opens beside a selection and while the pane repaints.
        let grid = element("pane.grid")
        grid.coordinate(withNormalizedOffset: .init(dx: 0.02, dy: 0.4))
            .press(forDuration: 0.65, thenDragTo: grid.coordinate(withNormalizedOffset: .init(dx: 0.6, dy: 0.5)))
        let rows = grid.frame.height
        let browser = app.buttons["OpenInSafariButton"].firstMatch
        for step in 0..<10 {
            grid.coordinate(withNormalizedOffset: .init(dx: 0.2, dy: 0))
                .withOffset(.init(dx: 0, dy: rows * 0.55 + CGFloat(step) * 13)).tap()
            if browser.waitForExistence(timeout: 4) { break }
        }
        shot("link")
        XCTAssertTrue(browser.exists, app.debugDescription)
    }

    /// Rows an agent has shown come back without it, 200 ms away, in the same
    /// gesture and the next, and the bottom holds.
    func testSeenRowsReturnWithoutTheAgent() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let settings = #"{"promptComposer":"off","appearance":{"fontSize":13},"servers":[{"name":"Studio","origin":"https://example.invalid"}]}"#
        app.launchArguments = ["--fake-sessions", "--stage-test", "zoomed", "--local-history", "--app-scroll", "--agent-copy", "--float-label",
                               "--software-keyboard", "--test-window-style", "--settings-json", settings]
        app.launch()
        XCTAssertTrue(active.waitForExistence(timeout: 20))
        XCTAssertTrue(delivered("\u{276f}"))
        let rows = element("app.rows"), scrolls = element("app.scrolls")
        XCTAssertTrue(rows.waitForExistence(timeout: 5))
        func numbers(_ element: XCUIElement) -> [Int] { (element.value as? String ?? "").split(separator: "|").compactMap { Int($0) } }
        func settle() {
            let deadline = Date().addingTimeInterval(10)
            repeat { RunLoop.current.run(until: Date().addingTimeInterval(0.3)) } while numbers(scrolls)[2] != 0 && Date() < deadline
        }
        let high = surface.coordinate(withNormalizedOffset: .init(dx: 0.5, dy: 0.2))
        let low = surface.coordinate(withNormalizedOffset: .init(dx: 0.5, dy: 0.7))
        print("ROWS start", numbers(rows))
        for _ in 0..<3 { high.press(forDuration: 0.02, thenDragTo: low, withVelocity: .slow, thenHoldForDuration: 0.1) }
        settle()
        let top = numbers(scrolls)[1], before = numbers(rows)
        XCTAssertLessThan(top, 2980)
        XCTAssertGreaterThan(before[1], 20)
        // Short of the bottom, where part of a row may lead the agent's answer.
        for turn in 0..<2 {
            low.press(forDuration: 0.02, thenDragTo: high, withVelocity: .fast, thenHoldForDuration: 0.2)
            for frame in 0..<3 { shot("seen-rows-\(turn)-\(frame)") }
        }
        settle()
        print("ROWS back", top, numbers(scrolls), before, numbers(rows))
        XCTAssertLessThan(numbers(scrolls)[1], 3000)
        XCTAssertGreaterThan(numbers(scrolls)[1], top + 20)
        XCTAssertEqual(numbers(rows)[0], before[0], "blank rows over a seen part")
        // Into the bottom, hard: it stays there.
        for _ in 0..<3 { low.press(forDuration: 0.02, thenDragTo: high, withVelocity: .fast, thenHoldForDuration: 0) }
        settle()
        XCTAssertEqual(numbers(scrolls)[1], 3000)
        for _ in 0..<40 where numbers(scrolls)[1] > 1900 {
            high.press(forDuration: 0.01, thenDragTo: low, withVelocity: .fast, thenHoldForDuration: 0)
        }
        settle()
        print("ROWS after scrolling", 3000 - numbers(scrolls)[1], numbers(rows))
        shot("seen-rows-far")
        XCTAssertLessThan(numbers(rows)[2], 400)
        XCTAssertEqual(numbers(rows)[4], 0, "a floating label was remembered as text")
    }

    private func launchSlowPrompt(_ extra: [String] = []) {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let settings = #"{"promptComposer":"off","appearance":{"cursorBlinks":false},"servers":[{"name":"Studio","origin":"https://example.invalid"}]}"#
        app.launchArguments = ["--fake-sessions", "--stage-test", "zoomed", "--local-history", "--app-scroll",
                               "--slow-echo", "--software-keyboard", "--test-window-style", "--settings-json", settings] + extra
        app.launch()
        XCTAssertTrue(active.waitForExistence(timeout: 20))
        XCTAssertTrue(delivered("\u{276f}"))
        tap(0.5, 0.4)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 8))
    }

    func testClaudeMultilinePreview() {
        launchSlowPrompt(["--wrap-prompt"])
        app.typeText("yz")
        // The full word moves up as the preview wraps. The real grid still
        // has its block on that word until the first delayed repaint.
        XCTAssertTrue(delivered("xxx |block-preview=yz|above=\u{276f}\u{a0}xxx"), app.debugDescription)
        XCTAssertTrue(delivered("  yz "), app.debugDescription)
        app.buttons["terminal.accessoryShift"].tap()
        app.typeText("\nk")
        XCTAssertTrue(delivered("  yz |block-preview=k|above=  yz"), app.debugDescription)
        XCTAssertTrue(delivered("  k "), app.debugDescription)
        XCTAssertFalse((element("pane.grid").value as? String ?? "").contains("block-preview"))
    }

    func testClaudeBlockPreviewPrecedesRemoteEcho() {
        launchSlowPrompt()
        app.typeText("xyz")
        // The same accessibility snapshot includes the unmodified grid row and the actual overlay.
        let prompt = "\u{276f}\u{a0}"
        XCTAssertTrue(delivered(prompt + " |block-preview=xyz"), app.debugDescription)
        XCTAssertTrue(delivered(prompt + "x |block-preview=yz"), app.debugDescription)
        XCTAssertTrue(delivered(prompt + "xyz"))
        XCTAssertFalse((element("pane.grid").value as? String ?? "").contains("block-preview"))
    }

    /// A full-screen app (Claude Code) scrolls its own transcript band and
    /// redraws a round trip later. The cover leaves when the rows agree.
    func testFullScreenAppScrollFollowsFlicks() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let settings = #"{"appearance":{"fontSize":13,"cursorBlinks":false},"servers":[{"name":"Studio","origin":"https://example.invalid"}]}"#
        app.launchArguments = ["--fake-sessions", "--stage-test", "zoomed", "--local-history", "--app-scroll",
                               "--software-keyboard", "--test-window-style", "--settings-json", settings]
        app.launch()
        XCTAssertTrue(active.waitForExistence(timeout: 20), app.debugDescription)
        // The hidden cursor sits on the inverse cell in the prompt.
        XCTAssertTrue(delivered("\u{276f}"), app.debugDescription)
        let probe = element("app.scrolls")
        XCTAssertTrue(probe.waitForExistence(timeout: 5))
        func state() -> (shifts: Int, top: Int, covers: Int) {
            let parts = (probe.value as? String ?? "").split(separator: "|").compactMap { Int($0) }
            return parts.count == 3 ? (parts[0], parts[1], parts[2]) : (0, -1, -1)
        }
        XCTAssertEqual(state().top, 120)
        let start = surface.coordinate(withNormalizedOffset: .init(dx: 0.5, dy: 0.2))
        let end = start.withOffset(.init(dx: 0, dy: surface.frame.height * 0.35))
        start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.2)
        shot("app-scroll")
        // The app scrolled into older lines.
        let deadline = Date().addingTimeInterval(6)
        while state().shifts == 0 || state().covers != 0, Date() < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        }
        let final = state()
        XCTAssertLessThan(final.top, 120, String(describing: probe.value))
        XCTAssertGreaterThan(final.shifts, 0, String(describing: probe.value))
        // The live grid takes over at rest.
        XCTAssertEqual(final.covers, 0, String(describing: probe.value))
        XCTAssertTrue(delivered("\u{276f}"))
        // Catch the first flick with a second one toward newer lines.
        let flick = surface.coordinate(withNormalizedOffset: .init(dx: 0.5, dy: 0.6))
        let destination = flick.withOffset(.init(dx: 0, dy: -surface.frame.height * 0.2))
        for _ in 0..<2 {
            flick.press(forDuration: 0.02, thenDragTo: destination, withVelocity: .fast, thenHoldForDuration: 0)
        }
        for frame in 0..<4 { shot("app-scroll-coast-\(frame)") }
        let settled = Date().addingTimeInterval(8)
        while state().shifts <= final.shifts || state().covers != 0, Date() < settled {
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        }
        XCTAssertGreaterThan(state().shifts, final.shifts)
        XCTAssertGreaterThan(state().top, final.top)
        XCTAssertEqual(state().covers, 0)
        XCTAssertTrue(delivered("\u{276f}"))
    }

    func testThreePaneReflow() {
        XCUIDevice.shared.orientation = .portrait
        launch("three")
        let logs = element("pane.chip.p2")
        XCTAssertTrue(logs.waitForExistence(timeout: 5))
        let original = logs.frame.minY
        let middle = element("pane.chip.p1")
        XCTAssertTrue(middle.exists)
        let edge = middle.frame.minY
        middle.tap()
        XCTAssertTrue(active.wait(for: \.label, toEqual: "Review", timeout: 5))
        app.buttons["Session Actions"].tap()
        app.buttons["Exit pane"].tap()
        XCTAssertTrue(active.wait(for: \.label, toEqual: "Build", timeout: 5))
        XCTAssertFalse(middle.exists)
        XCTAssertTrue(logs.exists)
        XCTAssertLessThan(logs.frame.minY, original)
        XCTAssertEqual(logs.frame.minY, edge, accuracy: 2)
        tap(0.4, 0.65)
        XCTAssertTrue(active.wait(for: \.label, toEqual: "Logs", timeout: 5))
        XCTAssertEqual(app.keyboards.count, 0)
        shot("portrait-light-reflow")
    }

    func testChipHold() {
        XCUIDevice.shared.orientation = .portrait
        launch("down")
        let bottom = element("pane.chip.p1")
        XCTAssertTrue(bottom.waitForExistence(timeout: 5))
        bottom.press(forDuration: 1.1)
        XCTAssertTrue(active.wait(for: \.label, toEqual: "Review", timeout: 5), app.debugDescription)
        XCTAssertEqual(app.keyboards.count, 0)
        XCTAssertTrue(delivered("Review received"), app.debugDescription)
        XCTAssertEqual(mic.value as? String, "Off")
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
                        XCTAssertGreaterThanOrEqual(active.frame.minY, surface.frame.minY - 1)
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
                        tapMic()
                        XCTAssertTrue(app.staticTexts["Dictating to Build"].waitForExistence(timeout: 8), app.debugDescription)
                        shot(prefix + "recording")
                        tapMic()
                    }
                }
                app.terminate()
            }
        }
    }
}
