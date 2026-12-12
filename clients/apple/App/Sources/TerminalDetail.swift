import SessionKit
import SwiftUI
import TerminalKit
import ThyraKit

struct TerminalDetail: View {
    let model: AppEnvironment
    let compact: Bool
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Group {
            if let current = model.current {
                VStack(spacing: 0) {
                    if !compact { strip }
                    if compact {
                        TabView(selection: Binding(get: { model.selected ?? current.id }, set: { model.select($0) })) {
                            ForEach(model.tabs) { tab in
                                TerminalPage(tab: tab, model: model, visible: tab.id == model.selected).tag(tab.id)
                            }
                        }
                        .tabViewStyle(.page(indexDisplayMode: .never))
                    } else {
                        TerminalPage(tab: current, model: model, visible: true).id(current.id)
                    }
                }
                .background(Color.terminalPaper)
                .navigationTitle(compact ? current.title : "Terminal")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .principal) {
                        VStack(spacing: 0) {
                            if compact {
                                Text(current.title).font(.subheadline.weight(.semibold))
                            }
                            HStack(spacing: 5) {
                                Circle().fill(
                                    current.ended
                                        ? .secondary : (current.status == nil ? Color.terminalAccent : .orange)
                                )
                                .frame(width: 7, height: 7)
                                if let status = current.status {
                                    Text(status).fontWeight(.medium)
                                } else if !compact {
                                    Text("Connected").fontWeight(.medium)
                                }
                                if !compact || current.status == nil {
                                    Text(current.session.descriptor.kind.rawValue.uppercased()).monospaced()
                                }
                                if let activity = current.agent, current.status == nil { Text(activity) }
                            }
                            .font(.caption).foregroundStyle(.secondary)
                        }
                        .lineLimit(1)
                    }
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        if current.session.backend is ThyraSession {
                            VoiceButton(tab: current).frame(width: 36, height: 40).id(current.id)
                        }
                        Button("Command Palette", systemImage: "magnifyingglass") { model.panel = .palette }
                        Menu {
                            Button("New Session", systemImage: "plus") { model.panel = .picker }
                            Button("Find in Scrollback", systemImage: "text.magnifyingglass") { model.perform("find") }
                            Button("Clear Terminal", systemImage: "clear") { model.perform("clear") }
                            if !compact {
                                Button("Move to New Window", systemImage: "macwindow.badge.plus") {
                                    openWindow(value: current.id)
                                }
                            }
                            Button("Settings", systemImage: "gearshape") { model.panel = .settings }
                            Button("Close Session", systemImage: "xmark", role: .destructive) {
                                model.close(current.id)
                            }
                        } label: {
                            Label("Session Actions", systemImage: "ellipsis")
                        }
                    }
                }
            } else {
                ContentUnavailableView {
                    Label("Open a terminal", systemImage: "apple.terminal")
                } description: {
                    Text("Choose a pane, an SSH host, or a local shell.")
                } actions: {
                    Button("New Session", systemImage: "plus") { model.panel = .picker }.buttonStyle(.glassProminent)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity).background(Color.terminalPaper)
            }
        }
    }

    private var strip: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                HStack(spacing: 3) {
                    ForEach(Array(model.tabs.enumerated()), id: \.element.id) { i, tab in
                        HStack(spacing: 0) {
                            Button {
                                model.select(tab.id)
                            } label: {
                                HStack(spacing: 5) {
                                    Image(systemName: "apple.terminal").foregroundStyle(.secondary)
                                    Text(tab.title).lineLimit(1).frame(maxWidth: 200)
                                }
                                .padding(.leading, 8).frame(minHeight: 30).contentShape(Rectangle())
                            }.accessibilityLabel("Session \(i + 1), \(tab.title)")
                            Button {
                                model.close(tab.id)
                            } label: {
                                Image(systemName: "xmark").font(.caption2).foregroundStyle(.secondary)
                                    .frame(width: 30, height: 30).contentShape(Rectangle())
                            }.accessibilityLabel("Close \(tab.title)")
                        }
                        .font(.subheadline.weight(model.selected == tab.id ? .semibold : .regular))
                        .background(
                            model.selected == tab.id ? Color.terminalAccent.opacity(0.15) : .clear,
                            in: .rect(cornerRadius: 5)
                        )
                        .id(tab.id)
                        .onDrag {
                            let activity = NSUserActivity(activityType: TerminalWindow.transferType)
                            activity.title = tab.title
                            activity.userInfo = ["tab": tab.id.uuidString]
                            activity.targetContentIdentifier = TerminalWindow.transferType + "/" + tab.id.uuidString
                            return NSItemProvider(object: activity)
                        }
                        .contextMenu {
                            Button("Move to New Window", systemImage: "macwindow.badge.plus") {
                                openWindow(value: tab.id)
                            }
                            Button("Close Session", systemImage: "xmark", role: .destructive) { model.close(tab.id) }
                        }
                    }
                    Button("New Session", systemImage: "plus") { model.panel = .picker }
                        .labelStyle(.iconOnly).frame(width: 30, height: 30)
                }.padding(.horizontal, 8).padding(.vertical, 2)
            }
            .buttonStyle(.plain).scrollIndicators(.hidden)
            .background(.bar)
            .onChange(of: model.selected) { if let id = model.selected { proxy.scrollTo(id) } }
        }
    }
}

private struct TerminalPage: View {
    let tab: OpenTerminal
    let model: AppEnvironment
    let visible: Bool
    @State private var sticky: TerminalKey.Modifiers = []
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let status = tab.status, status.count > 30 {
                Text(status).font(.caption).padding(.horizontal, 10).padding(.vertical, 3)
            }
            if visible {
                PersistentSurface(tab: tab, model: model).accessibilityIdentifier("terminal.surface")
                    .overlay(alignment: .top) {
                        if tab.session.backend is ThyraSession { VoiceIndicator(tab: tab) }
                    }
            } else {
                Color.terminalPaper
            }
            if visible && !model.settings.value.softKeys.isEmpty {
                Divider()
                ScrollView(.horizontal) {
                    HStack(spacing: 5) {
                        if tab.session.backend is ThyraSession {
                            VoiceButton(tab: tab).frame(width: 40, height: 36)
                        }
                        ForEach(Array(model.settings.value.softKeys.enumerated()), id: \.offset) { _, key in
                            Button {
                                press(key)
                            } label: {
                                Text(Self.labels[key] ?? key).font(
                                    .system(.callout, design: .monospaced).weight(.medium)
                                )
                                .frame(minWidth: 32, minHeight: 34).padding(.horizontal, 3)
                                .background(
                                    highlight(key)
                                        ? Color.terminalAccent.opacity(0.22) : Color(uiColor: .tertiarySystemFill),
                                    in: .rect(cornerRadius: 7))
                            }.accessibilityLabel(key)
                        }
                    }.padding(.horizontal, 10).padding(.vertical, 6)
                }.scrollIndicators(.hidden).background(.bar).buttonStyle(.plain)
            }
        }.onDisappear {
            sticky = []
            Task { await tab.session.setSticky([]) }
        }
    }

    static let labels = [
        "Escape": "esc", "Control": "⌃", "Option": "⌥", "Tab": "⇥",
        "ArrowLeft": "←", "ArrowDown": "↓", "ArrowUp": "↑", "ArrowRight": "→", "Enter": "↵",
    ]
    private func highlight(_ key: String) -> Bool {
        key == "Control" && sticky.contains(.control) || key == "Option" && sticky.contains(.option)
    }
    private func press(_ key: String) {
        if key == "Control" || key == "Option" {
            sticky.formSymmetricDifference(key == "Control" ? .control : .option)
            let flags = sticky
            Task { await tab.session.setSticky(flags) }
        } else {
            Task { await tab.session.send(key: TerminalKey(key: key)) }
        }
    }
}

// The host stays with the tab when NavigationStack pops or another tab becomes visible.
// Reattaching the same controller preserves scrollback, selection and the backend event consumer.
private struct PersistentSurface: UIViewControllerRepresentable {
    @Environment(\.colorScheme) private var scheme
    let tab: OpenTerminal
    let model: AppEnvironment

    func makeUIViewController(context: Context) -> ShortcutHost { ShortcutHost() }
    func updateUIViewController(_ parent: ShortcutHost, context: Context) {
        parent.windowModel = model
        parent.configure(tab, eligible: model.active && model.selected == tab.id && model.panel == nil
                         && model.credentials.requests.isEmpty && model.error == nil && !tab.ended)
        let appearance = model.settings.value.appearance
        let host: UIViewController
        #if DEBUG
            if let fake = tab.session.backend as? FakeSession {
                let content = AnyView(
                    FakeConsole(session: fake, appearance: appearance).task { [weak tab] in
                        tab?.receive(.status(nil))
                    }.environment(\.colorScheme, scheme))
                let preview = tab.controller as? UIHostingController<AnyView> ?? UIHostingController(rootView: content)
                preview.rootView = content
                host = preview
            } else {
                host = realSurface(appearance)
            }
        #else
            host = realSurface(appearance)
        #endif
        host.overrideUserInterfaceStyle = scheme == .dark ? .dark : .light
        tab.controller = host
        guard host.parent !== parent else { return }
        if host.parent != nil {
            host.willMove(toParent: nil)
            host.view.removeFromSuperview()
            host.removeFromParent()
        }
        parent.addChild(host)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        parent.view.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.leadingAnchor.constraint(equalTo: parent.view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: parent.view.trailingAnchor),
            host.view.topAnchor.constraint(equalTo: parent.view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: parent.view.bottomAnchor),
        ])
        host.didMove(toParent: parent)
    }

    static func dismantleUIViewController(_ parent: ShortcutHost, coordinator: ()) {
        parent.configure(nil, eligible: false)
    }

    private func realSurface(_ appearance: TerminalAppearance) -> TerminalViewController {
        var surface = TerminalSurface(
            session: tab.session, appearance: appearance,
            isAppShortcut: { [weak model] key in model?.isShortcut(key) ?? false },
            onEvent: { [weak tab] event in tab?.receive(event) })
        surface.onOpenURL = { [weak tab, weak model] url in
            if let tab { model?.openTerminalLink(url, in: tab) }
        }
        surface.hapticBell = model.settings.value.hapticBell
        surface.isFollowingPane = tab.followingPane
        surface.onFontSizeChange = { [weak model] size in
            model?.settings.edit { $0.appearance.fontSize = size }
        }
        // Retain the engine itself. SwiftUI may dismantle a representable
        // inside an offscreen hosting controller, closing its session.
        let controller = tab.controller as? TerminalViewController
            ?? TerminalViewController(session: tab.session, appearance: appearance)
        surface.configure(controller)
        if let pane = tab.session.backend as? ThyraSession {
            controller.pasteToPane = { [weak pane] text in await pane?.paste(text) }
            controller.resolvePaneLink = { [weak pane] row, col in
                guard let link = await pane?.resolveLink(row: row, column: col),
                      let target = link.uri ?? link.url else { return nil }
                return (target, link.regions.map { ($0.row, $0.start_col, $0.end_col) })
            }
            controller.toggleMicrophone = { [weak tab] in
                if let tab, !tab.ended, tab.status == nil { tab.recorder.handle(.toggle, tab: tab) }
            }
        }
        return controller
    }
}

/// Sits in the focused UIKit terminal's responder chain, including on iPhone without a menu bar.
private final class ShortcutHost: UIViewController {
    weak var windowModel: AppEnvironment?
    private weak var openTab: OpenTerminal?
    private let presenter = UUID()
    private var eligible = false
    private var visible = false

    func configure(_ openTab: OpenTerminal?, eligible: Bool) {
        if self.openTab !== openTab { self.openTab?.present(false, from: presenter) }
        self.openTab = openTab
        self.eligible = eligible
        updatePresentation()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        visible = true
        for name in [UIWindow.didBecomeKeyNotification, UIWindow.didResignKeyNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(updatePresentation), name: name, object: view.window)
        }
        updatePresentation()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        visible = false
        for name in [UIWindow.didBecomeKeyNotification, UIWindow.didResignKeyNotification] {
            NotificationCenter.default.removeObserver(self, name: name, object: nil)
        }
        updatePresentation()
    }

    @objc private func updatePresentation() {
        openTab?.present(visible && eligible && viewIfLoaded?.window?.isKeyWindow == true, from: presenter)
    }

    override var keyCommands: [UIKeyCommand]? {
        guard let model = windowModel, model.panel == nil, model.credentials.requests.isEmpty else { return [] }
        return AppCommand.all.compactMap { item in
            guard
                let chord = Chord(
                    model.settings.value.keybindings[item.id] ?? item.chord, prefix: model.settings.value.prefix)
            else { return nil }
            var flags: UIKeyModifierFlags = []
            if chord.mods.contains(.command) { flags.insert(.command) }
            if chord.mods.contains(.option) { flags.insert(.alternate) }
            if chord.mods.contains(.shift) { flags.insert(.shift) }
            if chord.mods.contains(.control) { flags.insert(.control) }
            let command = UIKeyCommand(
                title: item.title, action: #selector(handleShortcut(_:)), input: String(chord.key),
                modifierFlags: flags, propertyList: item.id)
            command.wantsPriorityOverSystemBehavior = true
            return command
        }
    }

    @objc private func handleShortcut(_ command: UIKeyCommand) {
        if let id = command.propertyList as? String { windowModel?.perform(id) }
    }
}

#if DEBUG
    private struct FakeConsole: View {
        @Environment(\.colorScheme) private var scheme
        @Bindable var session: FakeSession
        @FocusState private var typing: Bool
        let appearance: TerminalAppearance
        var body: some View {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(Array(session.history.enumerated()), id: \.offset) { _, line in
                            if line.hasPrefix("$ ") {
                                HStack(spacing: 8) {
                                    Text("❯").foregroundStyle(Color.terminalAccent)
                                    Text(String(line.dropFirst(2)))
                                }.padding(.top, 8)
                            } else {
                                Text(line).foregroundStyle(.secondary)
                            }
                        }
                        HStack(spacing: 8) {
                            Text("❯").foregroundStyle(Color.terminalAccent)
                            TextField("", text: $session.input).accessibilityLabel("Terminal input")
                                .accessibilityIdentifier(scheme == .dark ? "terminal.dark" : "terminal.light")
                                .focused($typing)
                                .overlay(alignment: .leading) {
                                    if !typing && session.input.isEmpty {
                                        Rectangle().fill(Color.terminalAccent)
                                            .frame(width: appearance.fontSize * 0.55, height: appearance.fontSize)
                                            .allowsHitTesting(false).accessibilityHidden(true)
                                    }
                                }
                                .textInputAutocapitalization(.never).autocorrectionDisabled().onSubmit {
                                    session.submit()
                                }
                        }.padding(.top, 8).id("input")
                    }.frame(maxWidth: .infinity, alignment: .leading).padding(18)
                }.onChange(of: session.history) { proxy.scrollTo("input", anchor: .bottom) }
            }
            .font(.system(size: appearance.fontSize, design: .monospaced))
            .background(Color.terminalPaper)
        }
    }
#endif
