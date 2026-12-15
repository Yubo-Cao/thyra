import XCTest

@MainActor
final class InspectorUITests: XCTestCase {
    private let app = XCUIApplication()
    private var style = "light"
    private var device: String { UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone" }

    private func launch(dark: Bool = false, viewer: Bool = false) {
        continueAfterFailure = false
        style = dark ? "dark" : "light"
        XCUIDevice.shared.orientation = .portrait
        app.launchArguments = ["--fake-sessions", "--navigation-test", "--inspector-test", "--test-window-style",
            "--settings-json", #"{"appearance":{"cursorBlinks":false},"servers":[{"name":"Studio","origin":"https://example.invalid"}]}"#]
        if viewer {
            app.launchArguments.append("--viewer")
            app.launchEnvironment["THYRAKIT_RESOLVE_PORT"] = ProcessInfo.processInfo.environment["THYRAKIT_RESOLVE_PORT"]
        }
        app.launchArguments.append("--software-keyboard")
        if dark { app.launchArguments.append("--dark-window") }
        app.launch()
        XCTAssertTrue(app.buttons["terminal.insertImage"].waitForExistence(timeout: 15))
    }

    private func shot(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = "Files-\(device)-\(style)-\(name)"
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func press(_ id: String) {
        let button = app.buttons[id].firstMatch
        XCTAssertTrue(button.wait(for: \.isHittable, toEqual: true, timeout: 8), "Missing \(id)\n" + app.debugDescription)
        button.tap()
    }
    private func action(_ title: String) { press("inspector.actions"); press(title) }
    private func tapGrid(x: CGFloat, y: CGFloat = 9) {
        let grid = app.descendants(matching: .any).matching(identifier: "terminal.surface").firstMatch
        XCTAssertTrue(grid.waitForExistence(timeout: 8))
        grid.coordinate(withNormalizedOffset: .zero).withOffset(.init(dx: x, dy: y)).tap()
    }
    private func openCode() {
        tapGrid(x: 60)
        let code = app.descendants(matching: .any).matching(identifier: "inspector.code").firstMatch
        XCTAssertTrue(code.waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(app.staticTexts["Line 12, Col 5"].waitForExistence(timeout: 8), app.debugDescription)
        XCTAssertTrue(app.staticTexts["swift"].exists)
        XCTAssertEqual(code.value as? String, "Text(name) at column 5")
    }
    func testSnipPDF() {
        launch()
        tapGrid(x: 233)
        press("inspector.snip")
        func drag(_ identifier: String, from: CGVector, to: CGVector) {
            let area = app.descendants(matching: .any).matching(identifier: identifier).firstMatch
            XCTAssertTrue(area.waitForExistence(timeout: 10), app.debugDescription)
            area.coordinate(withNormalizedOffset: from).press(forDuration: 0.15, thenDragTo:
                area.coordinate(withNormalizedOffset: to))
        }
        drag("snip.selection", from: .init(dx: 0.10, dy: 0.25), to: .init(dx: 0.81, dy: 0.57))
        press("snip.annotate")
        drag("snip.canvas", from: .init(dx: 0.22, dy: 0.36), to: .init(dx: 0.63, dy: 0.68))
        XCTAssertTrue(app.buttons["snip.clear"].wait(for: \.isEnabled, toEqual: true, timeout: 5), app.debugDescription)
        press("snip.insert")
        press("inspector.done")
        XCTAssertTrue(app.staticTexts["pane.attach_image p0"].waitForExistence(timeout: 8), app.debugDescription)
        XCTAssertTrue(app.staticTexts["'/tmp/Atlas preview.png' (Module/Guide.pdf p.1)"].waitForExistence(timeout: 8),
                      app.debugDescription)
    }

    func testImagePaste() {
        launch()
        press("terminal.insertImage")
        press("Paste Image")
        assertImage()
    }
    func testAccessoryImage() {
        launch()
        tapGrid(x: 80, y: 125)
        if UIDevice.current.userInterfaceIdiom == .phone { press("terminal.accessoryMore") }
        press("terminal.accessoryImage")
        press("Paste Image")
        assertImage()
    }
    func testViewerLink() {
        launch(viewer: true)
        openCode()
        press("inspector.actions")
        XCTAssertTrue(app.buttons["Download"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Open in VS Code"].exists)
    }
    private func assertImage() {
        XCTAssertTrue(app.staticTexts["pane.attach_image p0"].waitForExistence(timeout: 6), app.debugDescription)
        XCTAssertTrue(app.staticTexts["'/tmp/Atlas preview.png'"].waitForExistence(timeout: 6))
    }
    func testEditLight() async throws { try await edit(false) }
    func testEditDark() async throws { try await edit(true) }
    private func edit(_ dark: Bool) async throws {
        launch(dark: dark)
        openCode()
        try await Task.sleep(for: .seconds(1))
        shot("Code")
        press("inspector.edit")
        app.typeText("a")
        XCTAssertTrue(app.staticTexts["Unsaved"].waitForExistence(timeout: 4), app.debugDescription)
        press("inspector.save")
        press("inspector.edit")
        app.typeText("b")
        press("inspector.save")
        XCTAssertTrue(app.buttons["Overwrite"].waitForExistence(timeout: 5), app.debugDescription)
        try await Task.sleep(for: .milliseconds(550))
        shot("Conflict")
        press("Keep Editing")
        press("inspector.done")
        press("Discard Changes")
        XCTAssertTrue(app.buttons["terminal.insertImage"].waitForExistence(timeout: 6))
    }
    // PDFKit can display the page before the document tiles finish drawing.
    private func waitForPDF() async throws {
        let deadline = ContinuousClock.now + .seconds(90)
        repeat {
            if let page = XCUIScreen.main.screenshot().image.cgImage, hasGuideStripe(page) { return }
            try await Task.sleep(for: .seconds(1))
        } while ContinuousClock.now < deadline
        XCTFail("PDFKit did not render the guide")
    }

    private func hasGuideStripe(_ image: CGImage) -> Bool {
        // The sample PDF has a full-width indigo rule above its title.
        let width = 160, height = 320
        var rgba = [UInt8](repeating: 0, count: width * height * 4)
        return rgba.withUnsafeMutableBytes { bytes in
            guard let drawing = CGContext(data: bytes.baseAddress, width: width, height: height, bitsPerComponent: 8,
                bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            drawing.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            for row in 0..<height {
                var run = 0
                for column in 0..<width {
                    let i = (row * width + column) * 4
                    let blue = Int(bytes[i + 2])
                    run = blue - Int(bytes[i]) > 45 && blue - Int(bytes[i + 1]) > 45 ? run + 1 : 0
                    if run >= 32 { return true }
                }
            }
            return false
        }
    }

    func testPreviewLight() async throws { try await preview(false) }
    func testPreviewDark() async throws { try await preview(true) }
    private func preview(_ dark: Bool) async throws {
        launch(dark: dark)
        tapGrid(x: 233)
        XCTAssertTrue(app.buttons["inspector.actions"].waitForExistence(timeout: 10))
        try await waitForPDF()
        shot("QuickLook")
        action("Share")
        let activity = app.descendants(matching: .any).matching(NSPredicate(format: "label IN %@",
            ["Copy", "AirDrop", "Save to Files", "Add to Reading List", "\u{62F7}\u{8D1D}", "\u{590D}\u{5236}",
             "\u{9694}\u{7A7A}\u{6295}\u{9001}", "\u{5B58}\u{50A8}\u{5230}\u{201C}\u{6587}\u{4EF6}\u{201D}"])).firstMatch
        XCTAssertTrue(activity.waitForExistence(timeout: 90), app.debugDescription)
        try await Task.sleep(for: .milliseconds(800))
        shot("Share")
        XCTAssertFalse(app.buttons["inspector.actions"].firstMatch.isHittable)
        app.terminate()
        launch(dark: dark)
        openCode()
        action("Download")
        let save = app.buttons.matching(NSPredicate(format: "label IN %@",
            ["Save", "\u{4FDD}\u{5B58}", "\u{5B58}\u{50A8}", "\u{50A8}\u{5B58}"])).firstMatch
        XCTAssertTrue(save.waitForExistence(timeout: 90), app.debugDescription)
        try await Task.sleep(for: .milliseconds(800))
        shot("Download")
        XCTAssertFalse(app.buttons["inspector.actions"].firstMatch.isHittable)
    }
    func testEditorBrowser() {
        launch()
        openCode()
        action("Open in VS Code")
        XCTAssertTrue(app.navigationBars["VS Code"].waitForExistence(timeout: 6), app.debugDescription)
    }
}
