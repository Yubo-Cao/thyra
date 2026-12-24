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
    @Environment(\.colorScheme) private var scheme
    private let args = ProcessInfo.processInfo.arguments
    @State private var dark = ProcessInfo.processInfo.arguments.contains("--dark-window")

    func body(content: Content) -> some View {
        if args.contains("--test-window-style") {
            content
                .overlay(alignment: .bottomTrailing) {
                    // Fixed-appearance captures must leave the bottom-trailing
                    // mic reachable, including on devices with no home inset.
                    if !args.contains("--navigation-frames") && !args.contains("--stage-test") {
                        Button { dark.toggle() } label: {
                            Color.clear.frame(width: 44, height: 44).contentShape(Rectangle())
                        }.buttonStyle(.plain).accessibilityIdentifier("appearance.toggle")
                    }
                }
                .preferredColorScheme(dark ? .dark : .light)
        } else if args.contains("--observe-system-style") {
            content.overlay(alignment: .bottomTrailing) {
                Text(scheme == .dark ? "Dark" : "Light")
                    .font(.caption)
                    .accessibilityIdentifier(scheme == .dark ? "scene.dark" : "scene.light")
            }
        } else { content }
    }
}
#endif

struct TerminalWindow: View {
    static let transferType = "fun.yubo.thyra.move-terminal"
    @Environment(\.colorScheme) private var scheme
    @Environment(\.horizontalSizeClass) private var horizontal
    @Environment(\.verticalSizeClass) private var vertical
    @SceneStorage("sidebar.pinned") private var pinned = false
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
                _pinned = SceneStorage(wrappedValue: false, scope + ".pinned")
                _saved = SceneStorage(scope + ".archive")
                _lastDetail = SceneStorage(wrappedValue: false, scope + ".detail")
            }
        #endif
    }

    var body: some View {
        @Bindable var window = model
        navigation
        .overlay(alignment: .bottom) {
            UnsentToast(model: model).animation(SpringParameters.chrome, value: model.unsent.count)
        }
        .onChange(of: model.switching || model.sidebarOverlay || model.panel != nil ||
                  model.pendingTermination != nil || !model.credentials.requests.isEmpty ||
                  model.error != nil || !model.sceneActive) {
            model.drainClosures()
        }
        .focusedSceneValue(\.terminalWindow, model)
        .sheet(item: $window.panel) { panel in
            NavigationStack { PanelContent(model: model, panel: panel) }
                .tint(.terminalAccent)
                .modifier(PromptPresenter(credentials: model.credentials, enabled: true))
                .modifier(TerminationPresenter(model: model, enabled: true))
                .modifier(IssuePresenter(model: model, enabled: true))
        }
        .modifier(PromptPresenter(credentials: model.credentials, enabled: model.panel == nil))
        .modifier(TerminationPresenter(model: model, enabled: model.panel == nil))
        .modifier(IssuePresenter(model: model, enabled: model.panel == nil))
        .modifier(FolderNamePresenter(model: model))
        .onAppear(perform: restoreWindow)
        .onChange(of: TerminalTheme.resolve(model.settings.value.appearance.theme, dark: scheme == .dark), initial: true) {
            _, theme in model.updateTheme(theme)
        }
        .onChange(of: model.archive) {
            if restored { saved = try? JSONEncoder().encode(model.archive) }
        }
        .onChange(of: model.showTerminal) { lastDetail = model.showTerminal }
        .onChange(of: phase, initial: true) {
            model.sceneActive = phase == .active
            // System permission prompts briefly interrupt a visible scene.
            // Only an actual background transition hands back its display.
            if phase == .background { model.navigation.finishImmediately() }
            if phase != .inactive { model.foreground(phase == .active) }
            if phase == .active { model.consumePendingShares() }
            if phase == .background { Task { await VoiceCapture.shared.endGrace() } }
        }
        .onOpenURL { url in model.handleIncomingURL(url) }
        .onChange(of: model.panel) { if model.panel != nil { model.navigation.finishImmediately() } }
        .onChange(of: model.settings.value.servers) { model.reconcileServers() }
        .onChange(of: model.tabs.filter { !$0.ended }.count) { WindowDirectory.shared.refreshIdleTimer() }
        .onChange(of: model.settings.value.keepAwake) { WindowDirectory.shared.refreshIdleTimer() }
        .onContinueUserActivity(Self.transferType) { activity in
            if let raw = activity.userInfo?["tab"] as? String, let id = UUID(uuidString: raw) {
                WindowDirectory.shared.move(id, into: model)
            }
        }
    }
    private var navigation: some View {
        let phone = UIDevice.current.userInterfaceIdiom == .phone
        let horizontal = horizontal, vertical = vertical
        return TerminalLayers(model: model)
            .modifier(UpdateCheckBanner(model: model))
            .modifier(NotificationHost(model: model))
            .environment(\.windowLayout, model.layout)
            .environment(\.agentsMove, model.agentsMove)
            .onGeometryChange(for: WindowLayout.self) {
                WindowLayout(width: $0.size.width, height: $0.size.height, horizontal: horizontal, vertical: vertical, phone: phone)
            } action: { model.layout = $0 }
            .onChange(of: model.sidebarPinned) { pinned = model.sidebarPinned }
    }

    private func restoreWindow() {
        model.sidebarPinned = pinned
        model.navigation.model = model
        guard !restored else { return }
        if let saved, let state = try? JSONDecoder().decode(WindowArchive.self, from: saved) {
            model.restore(state)
            model.showTerminal = lastDetail && model.current != nil
        }
        if let incoming { WindowDirectory.shared.move(incoming, into: model) }
        #if DEBUG
            if model.fake, ProcessInfo.processInfo.arguments.contains(where: { $0 == "--navigation-test" || $0 == "--pane-exit-test" || $0 == "--stage-test" }),
               let server = model.settings.value.servers.first {
                model.installSamples(on: server, arguments: ProcessInfo.processInfo.arguments)
            }
            if model.fake, model.tabs.isEmpty, ProcessInfo.processInfo.arguments.contains("--preview-local") {
                model.open(.localShell)
            }
        #endif
        restored = true
    }
}

struct TerminalLayers: View {
    let model: AppEnvironment

    var body: some View {
        TerminalBase(model: model)
        #if DEBUG
        .accessibilityHidden(model.overview || (!model.showTerminal && !ProcessInfo.processInfo.arguments.contains("--measure-frame")))
        #else
        .accessibilityHidden(model.overview || !model.showTerminal)
        #endif
        .overlay {
            NavigationLayer(driver: model.navigation, route: .home, visible: model.homeVisible) {
                NavigationStack { Sidebar(model: model, home: true) }
            }
            .ignoresSafeArea(.container)
            .allowsHitTesting(model.homeVisible)
            .accessibilityHidden(!model.homeVisible)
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
            if model.fake && ProcessInfo.processInfo.arguments.contains("--background-exit") {
                Button {
                    let fake = model.tabs.first { $0.paneID == "p2" }?.session.backend as? FakeSession
                    fake?.input = "exit"
                    fake?.submit()
                } label: { Color.clear.frame(width: 44, height: 44).contentShape(Rectangle()) }
                    .accessibilityIdentifier("close.background")
                    .accessibilityValue(String(model.tabs.count))
            }
            if model.fake && ProcessInfo.processInfo.arguments.contains("--navigation-frames") {
                Button {
                    if ProcessInfo.processInfo.arguments.contains("--dense") { model.perform("find") }
                    else { model.navigation.advanceFrame() }
                } label: {
                    Color.clear.frame(width: 44, height: 44).contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityIdentifier("navigation.step")
            }
        }
        #endif
    }
}

#if DEBUG
extension AppEnvironment {
    func installSamples(on server: ThyraServerProfile, arguments: [String]) {
        if let index = arguments.firstIndex(of: "--stage-test"), arguments.indices.contains(index + 1) {
            installStage(on: server, style: arguments[index + 1])
            return
        }
        if arguments.contains("--session-tree") {
            installSessionTree(on: server, arguments: arguments)
            return
        }
        let titles = ["Atlas", "Borealis", "Cedar", "Delta", "Ember", "Fjord", "Grove", "Harbor", "Iris"]
        let count = arguments.contains("--empty") ? 0 : arguments.contains("--sole") ? 1 : arguments.contains("--dense") ? 9 : 3
        let samples = titles.prefix(count).enumerated().map { i, title in
            var pane = ThyraWorkspaceModel.Pane(id: "p" + String(i), title: title,
                agent: ["claude", "codex", "shell"][i % 3], state: ["working", "done", "idle"][i % 3])
            pane.lastActivity = Date.now.addingTimeInterval(-Double([90, 1200, 7200][i % 3]))
            var panes = [pane]
            if count == 9 && i == 0 {
                for (index, agent) in ["shell", "codex", "cursor"].enumerated() {
                    panes.append(.init(id: "split-\(index)", title: "Task \(index + 1)", agent: agent, state: "idle"))
                }
            }
            var tabs = [ThyraWorkspaceModel.Tab(id: "t" + String(i), title: ["Review", "Tests", "Server"][i % 3], panes: panes)]
            if arguments.contains("--pane-exit-test") && i == 1 {
                tabs.append(.init(id: "t3", title: "Build", panes: [.init(id: "p3", title: "Compile", agent: "shell")]))
            }
            var workspace = ThyraWorkspaceModel.Workspace(id: "w" + String(i), title: title, tabs: tabs)
            workspace.canEdit = !arguments.contains("--viewer")
            return workspace
        }
        self.workspace(server).restoreSnapshot(samples)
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
            self.showPane(item.tabs[0].panes[0], on: server)
            var history = histories[index % histories.count]
            history[0] = "$ cd ~/Projects/" + item.title.lowercased()
            (self.current?.session.backend as? FakeSession)?.history = history
        }
        if arguments.contains("--other-tabs") { showPane(samples[1].tabs[0].panes[0], on: server) }
        if arguments.contains("--home") { showTerminal = false }
        if arguments.contains("--expand-strip") {
            if let item = destinations.first(where: { $0.workspace.id == "w1" }) {
                settings.collapsedWorkspaces.insert(item.disclosureKey)
            }
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(3))
                if let self, let item = destinations.first(where: { $0.workspace.id == "w1" }) {
                    tapWorkspace(item, on: .home)
                }
            }
        }
    }
}
#endif

struct TerminationPresenter: ViewModifier {
    let model: AppEnvironment
    let enabled: Bool
    func body(content: Content) -> some View {
        let target = model.pendingTermination
        content.alert(
            target.map { "Terminate \($0.title)?" } ?? "Terminate Session?",
            isPresented: Binding(
                get: { enabled && model.pendingTermination != nil },
                set: { if !$0 { model.pendingTermination = nil } }
            ),
            presenting: target
        ) { target in
            Button("Cancel", role: .cancel) { model.pendingTermination = nil }
            Button(target.isSplitPane ? "Terminate Pane" : "Terminate Session", role: .destructive) {
                model.confirmTerminate(target)
            }
        } message: { target in
            Text("This ends the \(target.isSplitPane ? "pane" : "session") on \(target.serverName) for everyone.")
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

    var ink: Color {
        Color(.sRGB, red: Double(foreground >> 16) / 255, green: Double((foreground >> 8) & 255) / 255,
              blue: Double(foreground & 255) / 255)
    }
}

extension Color {
    static let terminalAccent = Color("TerminalAccent")
    static let terminalPaper = Color("TerminalPaper")
}

struct PanelContent: View {
    let model: AppEnvironment
    let panel: Panel
    private var hasOwnChrome: Bool {
        switch panel {
        case .inspector, .share, .card, .cardLink: true
        default: false
        }
    }
    var body: some View {
        Group {
            switch panel {
            case .inspector(let route): FileInspector(model: model, route: route)
            case .share(let manifest): IncomingShareSheet(model: model, manifest: manifest)
            case .launch(let kind, let target): SessionLauncher(model: model, kind: kind, target: target)
            case .conversation(let server, let pane):
                if let tree = model.workspaces[server] { ConversationView(tree: tree, pane: pane) }
            case .inbox: InboxView(model: model)
            case .card(let server, let id): CardLoader(model: model, server: server, id: id)
            case .cardLink(let id): CardFinder(model: model, id: id)
            case .settings: SettingsView(model: model).toolbar { DebugSettingsLink() }
            case .picker, .palette: SessionPicker(model: model, palette: panel == .palette)
            case .server(let value): ServerEditor(model: model, server: value)
            case .host(let value): HostEditor(model: model, host: value)
            case .ports(let host): PortsView(model: model, host: host)
            case .importHosts: ImportView(model: model)
            }
        }
        .toolbar {
            if !hasOwnChrome {
                ToolbarItem(placement: .cancellationAction) { Button("Close", systemImage: "xmark") { model.panel = nil } }
            }
        }
    }
}
