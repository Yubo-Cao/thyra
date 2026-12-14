import SessionKit
import SwiftUI
import Testing
import ThyraKit
@testable import Thyra

@Test func windowClassesAndCardColumns() {
    for width: CGFloat in [320, 375, 402, 507] {
        let layout = WindowLayout(width: width, horizontal: .compact, vertical: .regular, phone: width < 500)
        #expect(!layout.cards && !layout.chromeExtras && !layout.canPinSidebar)
        if width == 375 || width == 402 { #expect(layout.columns(minimum: 152, spacing: 16) == 2) }
    }
    let max = WindowLayout(width: 956, horizontal: .regular, vertical: .compact, phone: true)
    #expect(!max.cards && !max.chromeExtras && max.singleFingerSwipe)
    for (width, home, overview) in [(694, 2, 2), (834, 2, 3), (1210, 4, 4), (1032, 3, 3), (1376, 4, 5),
                                    (1099, 3, 4), (1100, 3, 4)] {
        let layout = WindowLayout(width: CGFloat(width), horizontal: .regular, vertical: .regular)
        #expect(layout.cards && layout.chromeExtras)
        #expect(layout.canPinSidebar == (width >= 1100))
        #expect(layout.columns(minimum: 260) == home)
        #expect(layout.columns(minimum: 240) == overview)
    }
    #expect(CardMetrics.aspect(pane: .zero) == 1.12)
    #expect(CardMetrics.aspect(pane: CGSize(width: 400, height: 800)) == 0.75)
    #expect(CardMetrics.aspect(pane: CGSize(width: 800, height: 400)) == 1.6)
    #expect(CardMetrics.aspect(pane: CGSize(width: 900, height: 800)) == 1.125)
}

@MainActor func layoutFixture() -> AppEnvironment {
    let file = URL.temporaryDirectory.appending(path: UUID().uuidString + "/settings.json")
    let settings = SettingsStore(file: file, seed: Data(#"{"servers":[{"name":"Studio","origin":"https://test.invalid"}]}"#.utf8))
    return AppEnvironment(settings: settings, fake: true)
}

@MainActor @Test func sidebarAndSessionTabPreferences() throws {
    let model = layoutFixture()
    let settings = model.settings.value
    #expect(!settings.showSessionTabs)
    var saved = settings
    saved.showSessionTabs = true
    let data = try JSONEncoder().encode(saved)
    #expect(try JSONDecoder().decode(AppSettings.self, from: data).showSessionTabs)
    let chords = try AppCommand.all.map { command in
        try #require(Chord(command.chord, prefix: settings.prefix))
    }
    for (i, chord) in chords.enumerated() { #expect(!chords.prefix(i).contains(chord)) }
    #expect(AppCommand.bindings["sidebar"] == "cmd+ctrl+s")
    #expect(model.isShortcut(.init(key: "s", modifiers: [.command, .control])))
    model.layout = WindowLayout(width: 1210, horizontal: .regular, vertical: .regular)
    model.perform("sidebar")
    #expect(!model.sidebarShown)
    model.open(.localShell)
    let id = try #require(model.selected)
    model.perform("sidebar")
    #expect(model.sidebarOverlay && model.inputSuspended)
    model.cancelSuspension()
    #expect(!model.sidebarShown && !model.inputSuspended)
    model.perform("sidebar")
    model.select(id)
    #expect(!model.sidebarShown)
    model.perform("sidebar")
    model.perform("overview")
    #expect(!model.sidebarShown && model.overview && model.inputSuspended)
    model.cancelSuspension()
    model.perform("sidebar")
    model.sidebarPinned = true
    model.select(id)
    #expect(model.docked && !model.inputSuspended)
    model.layout.width = 900
    #expect(!model.sidebarShown)
    model.perform("sidebar")
    model.perform("home")
    #expect(!model.showTerminal && !model.sidebarShown)
    model.layout.horizontal = .compact
    model.select(id)
    model.perform("sidebar")
    #expect(!model.showTerminal && !model.sidebarShown)
}

@MainActor @Test func previewsStayMountedIndependentlyAndForgetBothRoutes() async throws {
    let model = layoutFixture()
    model.open(.localShell)
    let tab = try #require(model.current)
    let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = UIWindow(windowScene: scene)
    let controller = UIViewController()
    window.rootViewController = controller
    controller.view.backgroundColor = .systemBackground
    window.isHidden = false
    defer { window.isHidden = true }
    tab.controller = controller
    controller.view.layoutIfNeeded()
    try await Task.sleep(for: .milliseconds(120))
    let cache = model.previews
    cache.remember(tab)
    let home = try #require(cache.snapshot(tab.id, route: .home))
    let overview = try #require(cache.snapshot(tab.id, route: .overview))
    let a = PreviewSlot(), b = PreviewSlot()
    a.mount(home)
    b.mount(overview)
    #expect(home !== overview && a.content === home && b.content === overview)
    #expect(cache.costLimit == 12 * Int(window.bounds.width * window.bounds.height * pow(window.traitCollection.displayScale, 2) * 4))
    model.close(tab.id)
    #expect(cache.snapshot(tab.id, route: .home) == nil)
    #expect(cache.snapshot(tab.id, route: .overview) == nil)
}

@MainActor @Test func hostedWindowsMeasurePlaceholderAndHome() async throws {
    let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = UIWindow(windowScene: scene)
    let parent = UIViewController()
    window.rootViewController = parent
    window.isHidden = false
    defer { window.isHidden = true }
    for width: CGFloat in [320, 507, 694, 834, 1032, 1376] {
        let model = layoutFixture()
        let server = try #require(model.settings.value.servers.first)
        model.installSamples(on: server, arguments: ["--home"])
        model.sceneActive = true
        let layout = WindowLayout(width: width, horizontal: width < 600 ? .compact : .regular, vertical: .regular)
        model.layout = layout
        let root = TerminalLayers(model: model).environment(\.windowLayout, layout)
            .environment(\.horizontalSizeClass, layout.horizontal)
        let host = UIHostingController(rootView: root)
        host.safeAreaRegions = []
        parent.addChild(host)
        host.view.frame = CGRect(x: 0, y: 0, width: width, height: 900)
        parent.view.addSubview(host.view)
        host.didMove(toParent: parent)
        host.view.layoutIfNeeded()
        try await Task.sleep(for: .milliseconds(120))
        let placeholder = try #require(model.navigation.placeholder)
        #expect(abs(placeholder.bounds.width - width) <= 0.5)
        #expect(!model.tabs.contains { $0.presented })
        let image = UIGraphicsImageRenderer(bounds: host.view.bounds).image { _ in
            host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true)
        }
        if let data = image.jpegData(compressionQuality: 0.9) {
            Attachment.record(data, named: "home-\(Int(width)).jpg")
        }
        host.willMove(toParent: nil)
        host.view.removeFromSuperview()
        host.removeFromParent()
    }
}
