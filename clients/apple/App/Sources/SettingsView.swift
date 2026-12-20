import SwiftUI
import TerminalKit
import ThyraKit

struct SettingsView: View {
    let model: AppEnvironment
    var store: SettingsStore { model.settings }
    var body: some View {
        Form {
            Section("Terminal Preview") { AppearancePreview(appearance: store.value.appearance) }
            Section("Appearance") {
                Picker("Theme", selection: appearance(\.theme)) {
                    ForEach(
                        Array(Set(["auto", "light", "dark", "solarized-dark", store.value.appearance.theme])).sorted(),
                        id: \.self
                    ) { theme in
                        Text(theme == "auto" ? "System" : theme.capitalized).tag(theme)
                    }
                }
                Picker("Font", selection: appearance(\.fontName)) {
                    ForEach(
                        Array(Set([
                            TerminalFonts.defaultName, "SF Mono", "Menlo", "Courier New", store.value.appearance.fontName,
                        ])).sorted(),
                        id: \.self
                    ) { Text($0).tag($0) }
                }
                Stepper(
                    "Font size · \(Int(store.value.appearance.fontSize)) pt", value: appearance(\.fontSize), in: 8...48)
                Picker("Cursor", selection: appearance(\.cursorStyle)) {
                    Text("Block").tag(TerminalAppearance.CursorStyle.block)
                    Text("Bar").tag(TerminalAppearance.CursorStyle.bar)
                    Text("Underline").tag(TerminalAppearance.CursorStyle.underline)
                }
                if model.layout.regular {
                    Toggle("Show Session Tabs", isOn: Binding(get: { store.value.showSessionTabs }, set: { value in
                        store.edit { $0.showSessionTabs = value }
                    }))
                }
                Toggle("Blink Cursor", isOn: appearance(\.cursorBlinks))
                Toggle("Haptic Bell", isOn: Binding(get: { store.value.hapticBell }, set: { value in
                    store.edit { $0.hapticBell = value }
                }))
                Toggle("Option as Meta", isOn: appearance(\.optionIsMeta))
            }
            Section {
                Picker("Open Panes In", selection: Binding(
                    get: { store.value.defaultPaneMode },
                    set: { mode in store.edit { $0.defaultPaneMode = mode } }
                )) {
                    Text("Control").tag(ThyraSession.DisplayMode.control)
                    Text("View").tag(ThyraSession.DisplayMode.view)
                }
            } header: {
                Text("Thyra Panes")
            } footer: {
                Text("Control sizes new panes to this window. View keeps the other device's size, even when you type.")
            }
            NotificationSettings(model: model)
            Section("Host Microphone") {
                NavigationLink {
                    MicrophonePicker(store: store)
                } label: {
                    LabeledContent("Microphone", value: microphoneLabel)
                }
                .accessibilityIdentifier("settings.microphone")
            }
            networkAndInput
            Section {
                NavigationLink("File Inspector Licenses") {
                    ScrollView {
                        if let file = Bundle.main.url(forResource: "InspectorAcknowledgements", withExtension: "txt"),
                           let licenses = try? String(contentsOf: file, encoding: .utf8) {
                            Text(licenses).font(.footnote).textSelection(.enabled).padding()
                        }
                    }.navigationTitle("Acknowledgements")
                }
            }
            Section("Keyboard") {
                NavigationLink("Keybindings") { KeybindingsView(store: store) }
                NavigationLink("Soft Keys") { SoftKeysView(store: store) }
            }
            Section {
                Toggle(
                    "Keep Screen Awake",
                    isOn: Binding(get: { store.value.keepAwake }, set: { value in store.edit { $0.keepAwake = value } })
                )
            } footer: {
                Text(
                    "Settings are also editable in Files › On My \(UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone") › Thyra › settings.json."
                )
            }
            Section("Connections") {
                ForEach(store.value.servers) { server in Button("Edit " + server.name) { model.panel = .server(server) }
                }
                ForEach(store.value.hosts) { host in Button("Edit " + host.name) { model.panel = .host(host) } }
                Button("Import ~/.ssh/config", systemImage: "square.and.arrow.down") { model.panel = .importHosts }
            }
        }.navigationTitle("Settings").navigationBarTitleDisplayMode(.inline)
    }

    private var networkAndInput: some View {
        Section {
            Picker("Predictive Local Echo", selection: preference(\.predictiveEcho)) {
                Text("Automatic").tag(PredictiveEchoMode.automatic)
                Text("Always").tag(PredictiveEchoMode.always)
                Text("Off").tag(PredictiveEchoMode.off)
            }
            Picker("Agent Prompt Composer", selection: preference(\.promptComposer)) {
                Text("Automatic").tag(PromptComposerMode.automatic)
                Text("Manual").tag(PromptComposerMode.manual)
                Text("Off").tag(PromptComposerMode.off)
            }
            Picker("Voice Input Mode", selection: preference(\.voiceInputMode)) {
                Text("Automatic").tag(VoiceInputMode.automatic)
                Text("Fast Upload").tag(VoiceInputMode.fastUpload)
                Text("Live Stream").tag(VoiceInputMode.liveStream)
            }
            Toggle("Low-Bandwidth Mode", isOn: preference(\.lowBandwidthMode))
            Picker("Connection Status", selection: preference(\.connectionIndicator)) {
                Text("Auto-Hide").tag(ConnectionIndicatorMode.autoHide)
                Text("Always").tag(ConnectionIndicatorMode.always)
                Text("Hidden").tag(ConnectionIndicatorMode.hidden)
            }
        } header: {
            Text("Network & Input")
        } footer: {
            Text("Fast Upload records locally and uploads when you stop. Low-Bandwidth Mode uses smaller chunks and less frequent updates.")
        }
    }

    private func preference<T>(_ key: WritableKeyPath<AppSettings, T>) -> Binding<T> {
        Binding(
            get: { store.value[keyPath: key] },
            set: { value in store.edit { $0[keyPath: key] = value } })
    }

    private var microphoneLabel: String {
        switch store.value.microphone {
        case .automatic: "Automatic"
        case .builtIn: UIDevice.current.userInterfaceIdiom == .pad ? "iPad microphone" : "iPhone microphone"
        case .device(_, let name): name
        }
    }

    private func appearance<T>(_ key: WritableKeyPath<TerminalAppearance, T>) -> Binding<T> {
        Binding(
            get: { store.value.appearance[keyPath: key] },
            set: { value in store.edit { $0.appearance[keyPath: key] = value } })
    }
}

private struct AppearancePreview: View {
    let appearance: TerminalAppearance
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        let dark = appearance.theme == "auto" ? scheme == .dark : appearance.theme.contains("dark")
        let background: Color =
            appearance.theme == "solarized-dark"
            ? Color(red: 0, green: 0.17, blue: 0.21)
            : (dark ? Color(white: 0.08) : Color(white: 0.97))
        VStack(alignment: .leading, spacing: 6) {
            Text("$ pwd")
            Text("~/Documents").opacity(0.65)
            HStack(spacing: 5) {
                Text("$").foregroundStyle(Color.terminalAccent)
                Rectangle().frame(
                    width: appearance.cursorStyle == .bar ? 2 : appearance.fontSize * 0.61,
                    height: appearance.cursorStyle == .underline ? 2 : appearance.fontSize)
            }
        }
        .font(
            appearance.fontName == "SF Mono"
                ? .system(size: appearance.fontSize, design: .monospaced)
                : .custom(appearance.fontName, size: appearance.fontSize)
        )
        .foregroundStyle(dark ? Color.white : Color.black)
        .frame(maxWidth: .infinity, alignment: .leading).padding().background(background, in: .rect(cornerRadius: 10))
        .listRowInsets(EdgeInsets(top: 7, leading: 7, bottom: 7, trailing: 7))
    }
}

private struct KeybindingsView: View {
    let store: SettingsStore
    @State private var prefix = ""
    @State private var draft: [String: String] = [:]
    @Environment(\.dismiss) private var dismiss
    private var valid: Bool {
        let tokens = prefix.lowercased().components(separatedBy: "+")
        let chords = AppCommand.all.compactMap { Chord(draft[$0.id] ?? "", prefix: prefix) }
        return Chord.modifiers(tokens)?.isEmpty == false && chords.count == AppCommand.all.count
            && chords.indices.allSatisfy { !chords.prefix($0).contains(chords[$0]) }
    }
    var body: some View {
        Form {
            Section("Prefix modifiers") { TextField("ctrl+opt+cmd", text: $prefix).codeInput() }
            Section {
                ForEach(AppCommand.all) { command in
                    LabeledContent(command.title) {
                        TextField(
                            command.chord,
                            text: Binding(get: { draft[command.id] ?? "" }, set: { draft[command.id] = $0 })
                        )
                        .multilineTextAlignment(.trailing).codeInput().font(.callout.monospaced())
                    }
                }
            } footer: {
                Text("Combine cmd, ctrl, opt, shift or prefix with a single key. Each command needs a unique chord.")
            }
            Button("Restore Defaults") {
                prefix = "ctrl+opt+cmd"
                draft = AppCommand.bindings
            }
        }
        .navigationTitle("Keybindings")
        .onAppear {
            draft = store.value.keybindings
            prefix = store.value.prefix
        }
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Save") {
                    if store.edit({
                        $0.keybindings = draft
                        $0.prefix = prefix
                    }) {
                        dismiss()
                    }
                }.disabled(!valid)
            }
        }
    }
}

private struct SoftKeysView: View {
    let store: SettingsStore
    var body: some View {
        List {
            Section("Key Order") {
                ForEach(Array(store.value.softKeys.enumerated()), id: \.offset) { _, name in Text(name) }
                    .onMove { indexes, to in store.edit { $0.softKeys.move(fromOffsets: indexes, toOffset: to) } }
                    .onDelete { indexes in store.edit { $0.softKeys.remove(atOffsets: indexes) } }
            }
            Section("Available Keys") {
                ForEach(
                    (AppSettings.standardKeys + ["Enter", "Backspace", "Home", "End"]).filter {
                        !store.value.softKeys.contains($0)
                    }, id: \.self
                ) { name in
                    Button(name, systemImage: "plus") { store.edit { $0.softKeys.append(name) } }
                }
            }
            Button("Restore Defaults") { store.edit { $0.softKeys = AppSettings.standardKeys } }
        }.navigationTitle("Soft Keys").toolbar { EditButton() }
    }
}
