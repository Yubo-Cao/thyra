import SessionKit
import SwiftUI
import TerminalKit
import ThyraKit

@main
struct ThyraApp: App {
    @UIApplicationDelegateAdaptor(NotificationDelegate.self) private var notifications
    @State private var settings: SettingsStore
    @State private var portPool = PortPool()
    private let fake: Bool

    init() {
        // TerminalFontSet also waits for this one-time registration on first use.
        Task.detached(priority: .userInitiated) { TerminalFonts.register() }
        var file = URL.documentsDirectory.appending(path: "settings.json")
        var seed: Data?
        #if DEBUG
            let args = ProcessInfo.processInfo.arguments
            fake = args.contains("--fake-sessions") || NSClassFromString("XCTestCase") != nil
            if let i = args.firstIndex(of: "--settings-json"), args.indices.contains(i + 1) {
                let input = args[i + 1]
                if input.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("{") {
                    file = URL.temporaryDirectory.appending(path: UUID().uuidString).appending(path: "settings.json")
                    seed = Data(input.utf8)
                } else {
                    file = URL(fileURLWithPath: input)
                }
            }
        #else
            fake = false
        #endif
        _settings = State(initialValue: SettingsStore(file: file, seed: seed))
    }

    var body: some Scene {
        WindowGroup("Thyra", for: UUID.self) { $route in
            TerminalWindow(settings: settings, portPool: portPool, fake: fake, incoming: route)
                #if DEBUG
                .modifier(WindowAppearanceFixture())
                #endif
        }
        .handlesExternalEvents(matching: [TerminalWindow.transferType])
        .commands { TerminalCommands() }

        WindowGroup("Forwarded Port", id: "port", for: BrowserRoute.self) { $route in
            if let route, PortBrowser.accepts(route.url) {
                PortBrowser(page: ForwardedPage.resolve(route), detached: true)
            }
        }
    }
}

#if DEBUG
// Set a real window trait. The simulator can acknowledge an appearance
// change without propagating it to an existing scene.
private struct WindowAppearanceFixture: ViewModifier {
    private let args = ProcessInfo.processInfo.arguments
    @State private var dark = ProcessInfo.processInfo.arguments.contains("--dark-window")

    func body(content: Content) -> some View {
        if args.contains("--test-window-style") {
            content
                .overlay(alignment: .bottomTrailing) {
                    if !args.contains("--navigation-frames") {
                        Button { dark.toggle() } label: {
                            Color.clear.frame(width: 44, height: 44).contentShape(Rectangle())
                        }.buttonStyle(.plain).accessibilityIdentifier("appearance.toggle")
                    }
                }
                .preferredColorScheme(dark ? .dark : .light)
        } else { content }
    }
}
#endif

struct TerminalWindow: View {
    static let transferType = "fun.yubo.thyra.move-terminal"
    @Environment(\.colorScheme) private var scheme
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.scenePhase) private var phase
    @Environment(\.openWindow) private var openWindow
    @SceneStorage("terminal.archive.v1") private var saved: Data?
    @SceneStorage("terminal.detail") private var lastDetail = false
    @State private var model: AppEnvironment
    @State private var restored = false
    let incoming: UUID?

    init(settings: SettingsStore, portPool: PortPool, fake: Bool, incoming: UUID?) {
        _model = State(initialValue: AppEnvironment(settings: settings, fake: fake, portPool: portPool))
        self.incoming = incoming
        #if DEBUG
            if fake || ProcessInfo.processInfo.arguments.contains("--settings-json") {
                let scope = "test-" + settings.file.path
                _saved = SceneStorage(scope + ".archive")
                _lastDetail = SceneStorage(wrappedValue: false, scope + ".detail")
            }
        #endif
    }

    var body: some View {
        @Bindable var window = model
        Group {
            if UIDevice.current.userInterfaceIdiom == .phone || width == .compact {
                NavigationStack {
                    TerminalDetail(model: model, compact: true)
                }
            } else {
                NavigationSplitView {
                    Group {
                        if model.showTerminal { Sidebar(model: model) }
                        else { Color.clear }
                    }.navigationSplitViewColumnWidth(min: 260, ideal: 310, max: 410)
                } detail: {
                    TerminalDetail(model: model, compact: false)
                }
                .navigationSplitViewStyle(.balanced)
            }
        }
        .accessibilityHidden(model.overview || !model.showTerminal)
        .overlay {
            NavigationLayer(driver: model.navigation, route: .home, visible: !model.showTerminal) {
                NavigationStack { Sidebar(model: model, home: true) }
            }
            .ignoresSafeArea(.container)
            .allowsHitTesting(!model.showTerminal && !model.overview)
            .accessibilityHidden(model.showTerminal || model.overview)
        }
        .overlay {
            NavigationLayer(driver: model.navigation, route: .overview, visible: model.overview) {
                WorkspaceOverview(model: model)
            }
            .ignoresSafeArea(.container)
            .allowsHitTesting(model.overview)
            .accessibilityHidden(!model.overview)
        }
        .tint(.terminalAccent)
        #if DEBUG
        .overlay(alignment: .bottomTrailing) {
            if model.fake && ProcessInfo.processInfo.arguments.contains("--navigation-frames") {
                Button { model.navigation.advanceFrame() } label: {
                    Color.clear.frame(width: 44, height: 44).contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityIdentifier("navigation.step")
            }
        }
        #endif
        .modifier(UpdateCheckBanner(model: model))
        .modifier(NotificationHost(model: model))
        .focusedSceneValue(\.terminalWindow, model)
        .sheet(item: $window.panel) { panel in
            NavigationStack { PanelContent(model: model, panel: panel) }
                .tint(.terminalAccent)
                .modifier(PromptPresenter(credentials: model.credentials, enabled: true))
                .modifier(IssuePresenter(model: model, enabled: true))
        }
        .modifier(PromptPresenter(credentials: model.credentials, enabled: model.panel == nil))
        .modifier(IssuePresenter(model: model, enabled: model.panel == nil))
        .onAppear {
            model.navigation.model = model
            guard !restored else { return }
            if let saved, let state = try? JSONDecoder().decode(WindowArchive.self, from: saved) {
                model.restore(state)
                model.showTerminal = lastDetail && !model.tabs.isEmpty
            }
            if let incoming { WindowDirectory.shared.move(incoming, into: model) }
            #if DEBUG
                if model.fake, ProcessInfo.processInfo.arguments.contains("--navigation-test"),
                   let server = model.settings.value.servers.first {
                    let samples = ["Atlas", "Borealis", "Cedar"].enumerated().map { i, title in
                        var pane = ThyraWorkspaceModel.Pane(id: "p" + String(i), title: title,
                            agent: ["claude", "codex", "shell"][i], state: ["working", "done", "idle"][i])
                        pane.lastActivity = Date.now.addingTimeInterval(-Double([90, 1200, 7200][i]))
                        return ThyraWorkspaceModel.Workspace(id: "w" + String(i), title: title, tabs: [
                            .init(id: "t" + String(i), title: ["Review", "Tests", "Server"][i], panes: [pane])
                        ])
                    }
                    model.workspace(server).restoreSnapshot(samples)
                    let histories = [
                        ["$ cd ~/Projects/atlas", "$ git status --short", " M Sources/Map.swift", " M Tests/MapTests.swift",
                         "$ git diff --stat", " Sources/Map.swift     | 16 ++++++++++------", " Tests/MapTests.swift  | 12 ++++++++++++",
                         " 2 files changed, 22 insertions(+), 6 deletions(-)"],
                        ["$ cd ~/Projects/borealis", "$ swift test", "Building for debugging...", "Build complete! (1.83s)",
                         "Test Suite 'SearchTests' passed", "Test Suite 'IndexTests' passed", "Executed 24 tests, with 0 failures"],
                        ["$ cd ~/Projects/cedar", "$ bun run dev", "Starting development server", "Listening on localhost",
                         "GET /                 200", "GET /assets/main.js   200", "GET /api/trees        200"]
                    ]
                    for (index, item) in samples.enumerated().reversed() {
                        model.showPane(item.tabs[0].panes[0], on: server)
                        (model.current?.session.backend as? FakeSession)?.history = histories[index]
                    }
                }
                if model.fake, model.tabs.isEmpty, ProcessInfo.processInfo.arguments.contains("--preview-local") {
                    model.open(.localShell)
                }
            #endif
            restored = true
        }
        .onChange(of: TerminalTheme.resolve(model.settings.value.appearance.theme, dark: scheme == .dark), initial: true) {
            _, theme in model.updateTheme(theme)
        }
        .onChange(of: model.archive) {
            if restored { saved = try? JSONEncoder().encode(model.archive) }
        }
        .onChange(of: model.showTerminal) { lastDetail = model.showTerminal }
        .onChange(of: phase, initial: true) {
            // System permission prompts briefly interrupt a visible scene.
            // Only an actual background transition hands back its display.
            if phase != .active { model.navigation.abort() }
            if phase != .inactive { model.foreground(phase == .active) }
            if phase == .background { Task { await VoiceCapture.shared.endGrace() } }
        }
        .onChange(of: model.settings.value.servers) { model.reconcileServers() }
        .onChange(of: model.tabs.filter { !$0.ended }.count) { WindowDirectory.shared.refreshIdleTimer() }
        .onChange(of: model.settings.value.keepAwake) { WindowDirectory.shared.refreshIdleTimer() }
        .onContinueUserActivity(Self.transferType) { activity in
            if let raw = activity.userInfo?["tab"] as? String, let id = UUID(uuidString: raw) {
                WindowDirectory.shared.move(id, into: model)
            }
        }
    }
}

struct IssuePresenter: ViewModifier {
    let model: AppEnvironment
    let enabled: Bool
    func body(content: Content) -> some View {
        content.alert(
            "Thyra",
            isPresented: Binding(
                get: { enabled && (model.error ?? model.settings.issue) != nil },
                set: {
                    if !$0 {
                        model.error = nil
                        model.settings.issue = nil
                    }
                })
        ) {
            Button("OK") {
                model.error = nil
                model.settings.issue = nil
            }
        } message: {
            Text(model.error ?? model.settings.issue ?? "")
        }
    }
}

extension TerminalTheme {
    var hostTheme: ThyraRPC.HostTheme {
        func hex(_ rgb: UInt32) -> String { String(format: "#%06x", rgb) }
        return .init(appearance: isDark ? .dark : .light, foreground: hex(foreground), background: hex(background),
                     cursor: hex(cursor), palette: ansi.map(hex))
    }

    var paper: Color {
        Color(.sRGB, red: Double(background >> 16) / 255, green: Double((background >> 8) & 255) / 255,
              blue: Double(background & 255) / 255)
    }
}

extension Color {
    static let terminalAccent = Color("TerminalAccent")
    static let terminalPaper = Color("TerminalPaper")
}

struct PanelContent: View {
    let model: AppEnvironment
    let panel: Panel
    var body: some View {
        Group {
            switch panel {
            case .inspector(let route): FileInspector(model: model, route: route)
            case .launch(let kind, let target): SessionLauncher(model: model, kind: kind, target: target)
            case .conversation(let server, let pane):
                if let tree = model.workspaces[server] { ConversationView(tree: tree, pane: pane) }
            case .settings: SettingsView(model: model).toolbar { DebugSettingsLink() }
            case .picker, .palette: SessionPicker(model: model, palette: panel == .palette)
            case .server(let value): ServerEditor(model: model, server: value)
            case .host(let value): HostEditor(model: model, host: value)
            case .ports(let host): PortsView(model: model, host: host)
            case .importHosts: ImportView(model: model)
            }
        }
        .toolbar {
            if !model.inspecting {
                ToolbarItem(placement: .cancellationAction) { Button("Close", systemImage: "xmark") { model.panel = nil } }
            }
        }
    }
}
