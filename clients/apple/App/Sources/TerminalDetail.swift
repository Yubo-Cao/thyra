import SessionKit
import SwiftUI
import TerminalKit
import ThyraKit
import UniformTypeIdentifiers

struct TerminalDetail: View {
    let model: AppEnvironment
    @Environment(\.windowLayout) private var layout
    @Environment(\.openWindow) private var openWindow
    @Environment(\.colorScheme) private var scheme
    @State private var keyboardVisible = false
    @State private var reader: OpenTerminal?
    @State private var dropTargeted = false

    private var fullScreenTyping: Bool {
        model.current?.stage == nil && layout.phone && layout.vertical == .compact && keyboardVisible
            && model.current?.isComposerVisible != true
            && !model.settings.value.softKeys.isEmpty
    }

    var body: some View {
        let showTabs = layout.regular && model.settings.value.showSessionTabs
        let paper = TerminalTheme.resolve(model.settings.value.appearance.theme, dark: scheme == .dark).paper
        Group {
            if model.showTerminal, let current = model.current {
                let paneBar = current.session.descriptor.kind == .thyra
                VStack(spacing: 0) {
                    if paneBar && !fullScreenTyping { paneBarView(current) }
                    if showTabs { strip.frame(height: PaneBar.tabsHeight) }
                    TerminalPage(tab: current, model: model, scheme: scheme, keyboardVisible: keyboardVisible)
                        .modifier(ImageInsertionHost(model: model))
                        .onDrop(of: [.fileURL, .image, .url, .plainText], isTargeted: $dropTargeted) { providers in
                            model.receiveDrop(providers)
                        }
                        .overlay {
                            if dropTargeted {
                                RoundedRectangle(cornerRadius: 14, style: .continuous)
                                    .strokeBorder(Color.terminalAccent, lineWidth: 3)
                                    .padding(6)
                                    .allowsHitTesting(false)
                            }
                        }
                }
                .background(paper.ignoresSafeArea())
                .toolbarBackground(paper, for: .navigationBar)
                .navigationTitle(current.title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar(fullScreenTyping || paneBar ? .hidden : .automatic, for: .navigationBar)
                .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { note in
                    Logger.log("keyboard.show")
                    let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect
                    keyboardVisible = (frame?.height ?? 0) >= 120
                }
                .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
                    Logger.log("keyboard.hide")
                    keyboardVisible = false
                }
                .toolbar {
                    if !paneBar {
                        ToolbarItemGroup(placement: .topBarLeading) {
                            Button("Connections", systemImage: "chevron.backward") { model.perform("home") }
                            if layout.chromeExtras { sidebarButton }
                        }
                        ToolbarItem(placement: .principal) { status(current) }
                        ToolbarItemGroup(placement: .topBarTrailing) {
                            if !current.ended {
                                Button("Terminal Keyboard", systemImage: "keyboard") {
                                    model.focusTerminalKeyboard(showAccessory: true)
                                }.accessibilityIdentifier("terminal.toolbar.keyboard")
                            }
                            Button("Workspace Overview", systemImage: "square.grid.2x2") { model.perform("overview") }
                                .accessibilityIdentifier("workspace.overview")
                            if layout.chromeExtras {
                                Button("Command Palette", systemImage: "magnifyingglass") { model.panel = .palette }
                            }
                            sessionMenu(current)
                        }
                    }
                }
            } else {
                VStack(spacing: 0) {
                    Color.clear.frame(height: PaneBar.height)
                    if showTabs { Color.clear.frame(height: PaneBar.tabsHeight) }
                    PanePlaceholder(driver: model.navigation)
                        .accessibilityIdentifier("terminal.placeholder")
                        .onGeometryChange(for: CGSize.self) { $0.size } action: { model.paneSize = $0 }
                }
                .background(paper)
                .toolbar(.hidden, for: .navigationBar)
            }
        }
        .sheet(item: $reader) { TerminalMarkdownSheet(tab: $0) }
        .onChange(of: model.settings.value.lowBandwidthMode) {
            for tab in model.tabs { tab.updateBandwidthMode() }
        }
        .onChange(of: model.settings.value.promptComposer) {
            for tab in model.tabs { tab.composerOpen = nil }
        }
    }

    private func status(_ current: OpenTerminal) -> some View {
        VStack(spacing: 0) {
            Text(current.title).font(layout.regular ? .headline : .subheadline.weight(.semibold))
            HStack(spacing: 5) {
                Circle().fill(
                    current.ended
                        ? .secondary : (current.status == nil ? Color.terminalAccent : .orange)
                )
                .frame(width: 7, height: 7)
                Text(current.status ?? (
                    current.takingControl || current.voiceTarget.takingControl ? "Taking control…"
                        : (current.stage.map { !$0.follows } ?? current.controlsPane) ? "Controlled here"
                        : current.session.backend is ThyraSession ? "Viewing" : "Connected"
                ))
                    .fontWeight(.medium).layoutPriority(1)
                    .contentTransition(.opacity)
                    .animation(SpringParameters.chrome, value: current.status)
                if current.session.descriptor.kind != .thyra {
                    Text(current.session.descriptor.kind.rawValue.uppercased()).monospaced()
                }
                if let activity = current.agent.map(PaneActivity.classify), activity != .unknown {
                    let pane = activity == .background ? model.pane(for: current.voiceTarget) : nil
                    let jobs = pane?.waitsFor?.joined(separator: ", ")
                    Text(jobs == nil ? activity.rawValue : pane?.statusText ?? "")
                        .accessibilityValue(jobs ?? "").help(jobs ?? "")
                }
            }
            .font(.caption).foregroundStyle(.secondary)
        }
        .lineLimit(1).minimumScaleFactor(0.72)
    }

    private var sidebarButton: some View {
        Button { model.perform("sidebar") } label: {
            Label("Toggle Sidebar", systemImage: "sidebar.leading")
                .frame(width: 42, height: 44).contentShape(Rectangle())
        }
        .accessibilityIdentifier("terminal.sidebar")
        .hoverEffect(.highlight).help("Toggle Sidebar ⌃⌘S")
    }

    // A native bar can drop its principal item completely when the microphone
    // picker and all three trailing actions are present. Keep the same inline
    // bar height as the measured placeholder and let the title use the gap.
    private func paneBarView(_ current: OpenTerminal) -> some View {
        GeometryReader { geometry in
            let corners = geometry.containerCornerInsets
            paneBarContents(current)
                .padding(.leading, layout.phone ? 16 : max(layout.margin, corners.topLeading.width))
                .padding(.trailing, layout.phone ? 16 : max(layout.margin, corners.topTrailing.width))
        }
        .frame(height: PaneBar.height)
    }

    private func paneBarContents(_ current: OpenTerminal) -> some View {
        HStack(spacing: 6) {
            HStack(spacing: 0) {
                Button { model.perform("home") } label: {
                    Label("Connections", systemImage: "chevron.backward")
                        .frame(width: 42, height: 44).contentShape(Rectangle())
                }.hoverEffect(.highlight).help("Connections ⇧⌘H")
                if layout.chromeExtras { sidebarButton }
                if (current.pane != nil || current.stage != nil) && !current.ended { VoiceToolbarButton(tab: current.voiceTarget).id(current.id) }
            }
            .foregroundStyle(.tint).glassEffect(.regular.interactive())
            status(current).onDrag { current.dragItem() }.frame(maxWidth: .infinity)
            HStack(spacing: 0) {
                imageButton.frame(width: 42, height: 44)
                Button { model.perform("inspector") } label: {
                    Label("File Inspector", systemImage: "folder")
                        .frame(width: 42, height: 44).contentShape(Rectangle())
                }.accessibilityIdentifier("terminal.files").hoverEffect(.highlight).help("File Inspector ⇧⌘I")
                Button { model.perform("overview") } label: {
                    Label("Workspace Overview", systemImage: "square.grid.2x2")
                        .frame(width: 42, height: 44).contentShape(Rectangle())
                }.accessibilityIdentifier("workspace.overview").hoverEffect(.highlight).help("Workspace Overview ⇧⌘O")
                if layout.chromeExtras {
                    if !current.ended {
                        Button { model.focusTerminalKeyboard(showAccessory: true) } label: {
                            Label("Terminal Keyboard", systemImage: "keyboard")
                                .frame(width: 42, height: 44).contentShape(Rectangle())
                        }.accessibilityIdentifier("terminal.bar.keyboard").hoverEffect(.highlight).help("Terminal Keyboard")
                    }
                    Button { model.panel = .palette } label: {
                        Label("Command Palette", systemImage: "magnifyingglass")
                            .frame(width: 42, height: 44).contentShape(Rectangle())
                    }.hoverEffect(.highlight).help("Command Palette ⇧⌘P")
                }
                sessionMenu(current).hoverEffect(.highlight).help("Session Actions")
            }
            .foregroundStyle(.tint).glassEffect(.regular.interactive())
        }
        .buttonStyle(.plain).labelStyle(.iconOnly)
    }

    private var imageButton: some View {
        Button("Insert Image", systemImage: "photo.badge.plus") { model.imageInsertion.start(model) }
            .disabled(model.imageInsertion.progress != nil).accessibilityIdentifier("terminal.insertImage")
    }

    private func sessionMenu(_ current: OpenTerminal) -> some View {
        Menu {
            if layout.chromeExtras {
                Button(model.sidebarShown ? "Hide Sidebar" : "Show Sidebar", systemImage: "sidebar.leading") {
                    model.perform("sidebar")
                }
            } else { Button("Command Palette", systemImage: "magnifyingglass") { model.panel = .palette } }
            Button("Connections", systemImage: "house") { model.perform("home") }
            if let pane = model.pane(for: current), let server = current.session.descriptor.profileID {
                Button("Conversation", systemImage: "bubble.left.and.bubble.right") {
                    model.panel = .conversation(server, pane.paneID)
                }
            }
            let composerTarget = current.voiceTarget
            if !composerTarget.ended {
                let gridController = (composerTarget.controller as? TerminalViewController)
                    ?? (current.controller as? TerminalViewController)
                    ?? model.paneController
                let keyboardActive = gridController?.hasKeyboardFocus == true
                    && (keyboardVisible || gridController?.hasManualAccessory == true)
                Button(
                    keyboardActive ? "Hide Keyboard" : "Terminal Keyboard",
                    systemImage: keyboardActive ? "keyboard.chevron.compact.down" : "keyboard"
                ) {
                    if keyboardActive {
                        composerTarget.keyboardDismissed = true
                        gridController?.resignKeyboard()
                    } else {
                        model.focusTerminalKeyboard(showAccessory: true)
                    }
                }
            }
            if composerTarget.composerMode != .off && !composerTarget.ended {
                Button(composerTarget.isComposerVisible ? "Close Composer" : "Open Composer", systemImage: "square.and.pencil") {
                    if composerTarget.isComposerVisible { composerTarget.composerOpen = false }
                    else { composerTarget.compose() }
                }
                .disabled(!composerTarget.canCompose)
            }
            Button("Read Output as Markdown", systemImage: "doc.richtext") { reader = composerTarget }
            #if DEBUG
            if model.fake, let stage = current.stage {
                Button("Exit pane") { stage.exitFixturePane() }
            }
            #endif
            PaneModeActions(model: model, tab: current)
            Button("New Session", systemImage: "plus") { model.panel = .picker }
            Button("Find in Scrollback", systemImage: "text.magnifyingglass") { model.perform("find") }
            Button("Clear Terminal", systemImage: "clear") { model.perform("clear") }
            if UIApplication.shared.supportsMultipleScenes {
                Button("Move to New Window", systemImage: "macwindow.badge.plus") {
                    openWindow(value: current.id)
                }
            }
            Button("Settings", systemImage: "gearshape") { model.panel = .settings }
            SessionLifecycleActions(model: model, tab: current)
        } label: {
            Label("Session Actions", systemImage: "ellipsis")
                .frame(width: 42, height: 44).contentShape(Rectangle())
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
                                    Image(systemName: tab.stage == nil ? "apple.terminal" : "rectangle.split.2x1").foregroundStyle(.secondary)
                                    Text(tab.title).lineLimit(1).frame(maxWidth: 200)
                                }
                                .padding(.leading, 8).frame(minHeight: 30).contentShape(Rectangle())
                            }.accessibilityLabel("Session \(i + 1), \(tab.title)")
                            Button {
                                model.close(tab.id)
                            } label: {
                                Image(systemName: "xmark").font(.caption2).foregroundStyle(.secondary)
                                    .frame(width: 30, height: 30).contentShape(Rectangle())
                            }.accessibilityLabel(tab.session.descriptor.kind == .thyra ? "Detach \(tab.title)" : "Close \(tab.title)")
                        }
                        .font(.subheadline.weight(model.selected == tab.id ? .semibold : .regular))
                        .background(
                            model.selected == tab.id ? Color.terminalAccent.opacity(0.15) : .clear,
                            in: .rect(cornerRadius: 5)
                        )
                        .id(tab.id)
                        .onDrag { tab.dragItem() }
                        .contextMenu { SessionActions(model: model, tab: tab) }
                    }
                    Button("New Session", systemImage: "plus") { model.panel = .picker }
                        .labelStyle(.iconOnly).frame(width: 30, height: 30)
                }.padding(.horizontal, 8).padding(.vertical, 2)
            }
            .buttonStyle(.plain).scrollIndicators(.hidden)
            .background(TerminalTheme.resolve(model.settings.value.appearance.theme, dark: scheme == .dark).paper)
            .onChange(of: model.selected) { if let id = model.selected { proxy.scrollTo(id) } }
        }
    }
}

extension OpenTerminal {
    func dragItem() -> NSItemProvider {
        let activity = NSUserActivity(activityType: TerminalWindow.transferType)
        activity.title = title
        activity.userInfo = ["tab": id.uuidString]
        activity.targetContentIdentifier = TerminalWindow.transferType + "/" + id.uuidString
        return NSItemProvider(object: activity)
    }
}

struct SessionLifecycleActions: View {
    let model: AppEnvironment
    let tab: OpenTerminal

    var body: some View {
        if tab.session.descriptor.kind == .thyra {
            let server = model.serverName(for: tab)
            let isSplit = (tab.stage?.members.count ?? 1) > 1
            Section {
                Button {
                    model.close(tab.id)
                } label: {
                    Label {
                        Text("Detach View")
                        Text("Keep running on \(server)")
                    } icon: {
                        Image(systemName: "rectangle.portrait.and.arrow.right")
                    }
                }
                Button(role: .destructive) {
                    model.requestTerminate(tab)
                } label: {
                    Label {
                        Text(isSplit ? "Terminate Active Pane" : "Terminate Session")
                        Text("End process on \(server)")
                    } icon: {
                        Image(systemName: "xmark.octagon")
                    }
                }
            }
        } else {
            Section {
                Button(role: .destructive) {
                    model.close(tab.id)
                } label: {
                    Label {
                        Text("Terminate Session")
                        Text(tab.session.descriptor.kind == .ssh ? "Disconnect SSH session" : "End local shell")
                    } icon: {
                        Image(systemName: "xmark.octagon")
                    }
                }
            }
        }
    }
}

struct SessionActions: View {
    let model: AppEnvironment
    let tab: OpenTerminal
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        PaneModeActions(model: model, tab: tab)
        if UIApplication.shared.supportsMultipleScenes {
            Button("Move to New Window", systemImage: "macwindow.badge.plus") { openWindow(value: tab.id) }
        }
        SessionLifecycleActions(model: model, tab: tab)
    }
}

struct PaneModeActions: View {
    let model: AppEnvironment
    let tab: OpenTerminal

    var body: some View {
        if tab.session.backend is ThyraSession && !tab.ended {
            let follows = tab.stage?.follows ?? !tab.controlsPane
            Section(follows ? "Viewing" : "Controlled here") {
                if follows {
                    Button("Fit to This Screen", systemImage: "arrow.up.left.and.arrow.down.right") {
                        tab.focusPane(explicit: true)
                        if model.selected != tab.id || !model.showTerminal { model.select(tab.id) }
                    }
                }
            }
        }
    }
}

private struct TerminalPage: View {
    let tab: OpenTerminal
    let model: AppEnvironment
    let scheme: ColorScheme
    let keyboardVisible: Bool
    @State private var bannerHeight: CGFloat = 0
    @State private var linkGlance = false
    /// Opening a pane usually takes control of it within a moment. Until then
    /// its last screen shows as it was, with no offer to fit it.
    @State private var settled: UUID?

    var body: some View {
        Group {
            if let stage = tab.stage, stage.projection == nil {
                Color.clear.overlay { ProgressView() }
            } else {
                PersistentSurface(tab: tab, model: model, scheme: scheme, bannerHeight: bannerHeight,
                                  inputSuspended: model.covered)
            }
        }
        .modifier(StageMeasurement(stage: tab.stage, appearance: model.settings.value.appearance))
        // The phone's UIKit guide sizes direct input, or pans a local draft.
        // SwiftUI must not shrink the outer surface a second time.
        .ignoresSafeArea(.keyboard, edges: tab.stage != nil || (model.layout.phone && tab.session.descriptor.kind == .thyra) ? .bottom : [])
        .accessibilityIdentifier("terminal.surface")
        .accessibilityAction(named: "Next Workspace") { model.perform("workspaceNext") }
        .accessibilityAction(named: "Previous Workspace") { model.perform("workspacePrevious") }
        .accessibilityAction(named: "Connections") { model.perform("home") }
        .overlay(alignment: .top) { overlays }
        #if DEBUG
        .overlay(alignment: .bottomLeading) {
            if let fake = tab.session.backend as? FakeSession, fake.inspectorTest, !fake.composerTest {
                VStack { Text(fake.history.last ?? ""); Text(fake.input) }.allowsHitTesting(false)
            }
        }
        #endif
        .overlay(alignment: .topTrailing) {
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--composer-probe") {
                ComposerProbe(tab: tab)
            }
            if FakeSession.agentCopy {
                TimelineView(.periodic(from: .now, by: 0.2)) { _ in
                    let drags = (tab.voiceTarget.session.backend as? FakeSession)?.drags ?? -1
                    let value = "\(drags)|" + (UIPasteboard.general.string ?? "")
                    Text(value).lineLimit(1).font(.caption2).opacity(0.02)
                        .accessibilityIdentifier("app.copy").accessibilityValue(value)
                    let rows = "\(TerminalDiagnostics.blankFrames)|\(TerminalDiagnostics.seenRows)|\(TerminalDiagnostics.drawnRows)|\(FakeSession.footprint)|\(TerminalDiagnostics.labelledRows)"
                    Text(rows).font(.caption2).opacity(0.02)
                        .accessibilityIdentifier("app.rows").accessibilityValue(rows)
                }.allowsHitTesting(false)
            }
            if FakeSession.appScroll {
                TimelineView(.periodic(from: .now, by: 0.1)) { _ in
                    // Detected shifts | the app's top transcript line | covered grids.
                    let top = (tab.voiceTarget.session.backend as? FakeSession)?.appTop ?? -1
                    let value = "\(TerminalDiagnostics.bandShifts)|\(top)|\(TerminalDiagnostics.bandCovers)"
                    Text(value).font(.caption2).opacity(0.02)
                        .accessibilityIdentifier("app.scrolls")
                        .accessibilityValue(value)
                }.allowsHitTesting(false)
            }
            #endif
        }
        .overlay {
            let active = tab.voiceTarget
            AgentPromptComposer(tab: active, model: model).id(active.session.id)
                .disabled(model.inputSuspended)
        }
        .overlay(alignment: .bottomTrailing) {
            if !keyboardVisible, !tab.ended, !model.inputSuspended, !model.switching {
                if let stage = tab.stage {
                    StageControls(stage: stage, tab: tab).transition(.opacity)
                } else if !tab.voiceTarget.isComposerVisible {
                    let target = tab.voiceTarget
                    let clearCompose = target.canCompose && !target.dictatingToPane
                        && (target.prompt.box != nil || target.composerMode == .manual || !target.composerDraft.isEmpty)
                    TerminalKeyboardButton(
                        action: { model.focusTerminalKeyboard(showAccessory: true) },
                        identifier: "terminal.keyboard"
                    )
                    .padding(16)
                    .padding(.trailing, (model.layout.phone ? 0 : 16) + (clearCompose ? 116 : 0))
                    .transition(.opacity)
                }
            }
        }
        .overlay(alignment: .bottom) {
            if tab.stage != nil {
                VoiceIndicator(tab: tab.voiceTarget).id(tab.voiceTarget.session.id)
                    .padding(.trailing, keyboardVisible ? 12 : (model.layout.phone ? 132 : 148))
                    .padding(.leading, 8)
                    .padding(.bottom, keyboardVisible ? 8 : 20)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
        }
        .animation(.easeOut(duration: 0.14), value: keyboardVisible)
        // Cards and zooms use the whole pane below the bar. Only the
        // measurement extends behind the keyboard, leaving input visible.
        .background {
            Color.clear
                .onGeometryChange(for: CGSize.self) { $0.size } action: { model.paneSize = $0 }
                .ignoresSafeArea(.keyboard, edges: .bottom)
        }
    }

    private var overlays: some View {
        VStack(spacing: 4) {
            if tab.canReconnect {
                Button("Reconnect") { tab.receive(TerminalViewController.reconnectRequested) }
                    .buttonStyle(.glass)
                    .padding(.top, 8)
                    .transition(.opacity.combined(with: .scale(scale: 0.94)))
            }
            if !tab.ended {
                LinkQualityPill(tab: tab, mode: model.settings.value.connectionIndicator, glancing: linkGlance)
            }
            if (tab.pane != nil || tab.stage != nil) && !tab.ended {
                if tab.stage == nil { VoiceIndicator(tab: tab).id(tab.session.id) }
                let target = tab.voiceTarget
                // A watched pane renders at its real grid, scaled to fit. Offer
                // Fit to Screen when taking the grid would change its size.
                if target.pane != nil && (tab.stage?.follows ?? !target.controlsPane) && !target.ended
                    && target.status == nil && target.recorder.phase == .idle
                    && (tab.stage != nil || target.fitChangesGrid || target.takingControl)
                    && (settled == tab.session.id || target.takingControl || tab.takingControl) {
                    HStack(spacing: 10) {
                        if target.takingControl || tab.takingControl {
                            ProgressView().controlSize(.small)
                            Text("Fitting to screen")
                                .font(.caption).fixedSize(horizontal: false, vertical: true)
                        } else {
                            Text("Viewing")
                                .font(.caption).fixedSize(horizontal: false, vertical: true)
                            Button("Fit to Screen") { target.focusPane(explicit: true) }
                                .font(.subheadline.weight(.semibold))
                                .accessibilityIdentifier("pane.takeControl")
                        }
                    }
                    .padding(.horizontal, 14).frame(minHeight: 44)
                    .background(.regularMaterial, in: Capsule())
                    .padding(.horizontal, 8)
                    .padding(.top, tab.stage != nil ? 32 : 0)
                }
            }
        }
        .animation(SpringParameters.chrome, value: tab.ended)
        .animation(.easeOut(duration: 0.25), value: linkGlance)
        .task(id: tab.session.id) {
            let id = tab.session.id
            try? await Task.sleep(for: .seconds(2))
            if !Task.isCancelled { settled = id }
        }
        // The overlay stack always exists, so the glance timer runs even while the pill is hidden.
        .task(id: LinkQualityPill.Signature(tab: tab)) {
            linkGlance = true
            try? await Task.sleep(for: LinkQualityPill.glance)
            if !Task.isCancelled { linkGlance = false }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { bannerHeight = $0 }
    }
}

private struct LinkQualityPill: View {
    let tab: OpenTerminal
    let mode: ConnectionIndicatorMode
    /// Shown briefly after the state changed (auto-hide).
    let glancing: Bool
    /// Auto-hide shows each change of state for this long.
    static let glance: Duration = .seconds(3)

    /// What the pill reports, without the round-trip time: a new RTT
    /// sample alone never brings a hidden pill back.
    struct Signature: Equatable {
        let tier: LinkQuality.Tier
        let reconnecting: Bool
        let chunking: Bool
        let queued: Bool

        @MainActor init(tab: OpenTerminal) {
            tier = tab.linkQuality.tier
            reconnecting = tab.linkQuality.reconnecting
            chunking = tab.linkQuality.chunkProgress != nil
            queued = tab.outbox.pendingCount > 0
        }
    }

    var body: some View {
        let quality = tab.linkQuality
        let pending = tab.outbox.pendingCount
        let warning = quality.tier == .degraded || quality.tier == .poor || quality.tier == .offline
        let active = warning || quality.chunkProgress != nil || pending > 0
        // A lost connection stays visible: the pane cannot take input until it returns.
        let shown = switch mode {
        case .always: active
        case .hidden: false
        case .autoHide: active && (glancing || quality.tier == .offline)
        }
        if shown { pill(quality: quality, pending: pending, warning: warning) }
    }

    private func pill(quality: LinkQuality, pending: Int, warning: Bool) -> some View {
        Group {
            HStack(spacing: 8) {
                if warning {
                    HStack(spacing: 4) {
                        Image(systemName: quality.tier == .offline ? "wifi.slash" : "wifi.exclamationmark")
                            .foregroundStyle(quality.tier == .degraded ? Color.orange : .red)
                        switch quality.tier {
                        case .degraded: Text("Degraded")
                        case .poor: Text("Poor")
                        case .offline: Text(quality.reconnecting ? "Reconnecting" : "Offline")
                        case .excellent, .good: EmptyView()
                        }
                        if quality.connected, let rtt = quality.rttMs { Text("\(rtt) ms") }
                    }
                }
                if let chunk = quality.chunkProgress { Text("Chunk \(chunk.received)/\(chunk.total)") }
                if pending > 0 { Text("\(pending) queued") }
            }
            .font(.caption.weight(.medium)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.8)
            .padding(.horizontal, 10).padding(.vertical, 5)
            .background(.regularMaterial, in: Capsule())
            .allowsHitTesting(false).accessibilityElement(children: .combine)
            .accessibilityIdentifier("terminal.linkQuality")
            .transition(.opacity)
        }
    }
}

/// Measure the eventual terminal inset without ever mounting a session.
private struct PanePlaceholder: UIViewRepresentable {
    let driver: NavigationDriver
    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        #if DEBUG
        view.isAccessibilityElement = ProcessInfo.processInfo.arguments.contains("--measure-frame")
        #endif
        return view
    }
    func updateUIView(_ view: UIView, context: Context) { driver.placeholder = view }
}

private struct PersistentSurface: UIViewControllerRepresentable {
    let tab: OpenTerminal
    let model: AppEnvironment
    let scheme: ColorScheme
    let bannerHeight: CGFloat
    let inputSuspended: Bool

    func makeUIViewController(context: Context) -> ShortcutHost { ShortcutHost() }
    func updateUIViewController(_ parent: ShortcutHost, context: Context) {
        parent.windowModel = model
        model.navigation.install(on: parent.view, model: model)

        parent.configure(tab, eligible: model.active && (model.panel == nil || model.inspecting)
                         && model.credentials.requests.isEmpty && model.error == nil && !tab.ended)
        let appearance = model.settings.value.appearance
        let host: UIViewController
        #if DEBUG
            if tab.binding == nil, let fake = tab.session.backend as? FakeSession, !fake.inspectorTest, !fake.composerTest {
                let content = AnyView(
                    FakeConsole(session: fake, appearance: appearance).task { [weak tab] in
                        if tab?.ended == false { tab?.receive(.status(nil)) }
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
        if tab.voiceTarget !== tab { tab.voiceTarget.controller = host }
        guard host.parent !== parent else { return }
        let old = parent.children.first
        let focused = (old as? TerminalViewController)?.hasKeyboardFocus == true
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
        if focused || (
            !tab.voiceTarget.isComposerVisible
            && !tab.voiceTarget.keyboardDismissed
            && !model.inputSuspended
            && (host as? TerminalViewController)?.activeTile.hasHardwareKeyboard == true
            && (host as? TerminalViewController)?.isFinding != true
            && (host as? TerminalViewController)?.anotherTextInputIsFocused != true
        ) {
            (host as? TerminalViewController)?.focusKeyboard()
        }
        old?.willMove(toParent: nil)
        old?.view.removeFromSuperview()
        old?.removeFromParent()
    }

    static func dismantleUIViewController(_ parent: ShortcutHost, coordinator: ()) {
        parent.configure(nil, eligible: false)
    }

    private func realSurface(_ appearance: TerminalAppearance) -> TerminalViewController {
        let target = tab.voiceTarget
        var surface = TerminalSurface(
            session: target.session, appearance: appearance,
            isAppShortcut: { [weak model] key in model?.isShortcut(key) ?? false },
            onEvent: { [weak target] event in target?.receive(event) })
        surface.accessoryKeys = model.settings.value.accessoryKeys
        surface.predictiveEchoMode = model.settings.value.predictiveEcho
        surface.measuredLinkRTTMs = target.linkQuality.rttMs
        #if DEBUG
        if FakeSession.appScroll { surface.measuredLinkRTTMs = FakeSession.appDelay }
        #endif
        surface.onOpenURL = { [weak target, weak model] url in
            if let target { model?.openTerminalLink(url, in: target) }
        }
        surface.hapticBell = model.settings.value.hapticBell
        surface.isFollowingPane = !target.controlsPane
        surface.onFontSizeChange = { [weak model] size in
            model?.settings.edit { $0.appearance.fontSize = size }
        }
        surface.onScrollActivity = { [weak model] in
            model?.preloader.pauseForForegroundActivity()
        }
        let controller: TerminalViewController
        if let binding = tab.binding {
            controller = model.paneController ?? TerminalViewController(session: tab.session, appearance: appearance)
            model.paneController = controller
            let start: ContinuousClock.Instant? = controller.session !== target.session ? .now : nil
            if let stage = tab.stage {
                controller.showStage(active: stage.active, frames: stage.visible,
                                     bindings: stage.members.compactMapValues(\.binding), scale: stage.scale) { id, tile in
                    guard let member = stage.members[id] else { return }
                    tile.isCodingAgent = PaneBrand.identify(member.voiceAgent).isCodingAgent
                    tile.ownsPane = model.fake || !stage.follows
                    tile.appearance = appearance
                    tile.inputSuspended = inputSuspended
                    tile.transitioning = model.switching
                    tile.onCancelSuspension = { [weak model] in model?.cancelSuspension() }
                    tile.isFollowingPane = false
                    tile.remotePaneSize = member.remotePaneSize
                    #if DEBUG
                    if model.fake { tile.remotePaneSize = stage.projection?.requests[id] }
                    #endif
                    tile.activate = { [weak stage] in stage?.activate(id) }
                    // Tapping only shows the keyboard. Typing or Fit to Screen takes the grid.
                    tile.onTerminalTap = {}
                    tile.onFocusChange = { [weak member, id = member.session.id] focused in
                        member?.gridFocusChanged(focused)
                        Logger.log(focused ? "responder.become" : "responder.resign", session: id)
                    }
                    tile.onEvent = { [weak member] event in member?.receive(event) }
                    tile.onFontSizeChange = surface.onFontSizeChange
                    tile.onScrollActivity = surface.onScrollActivity
                    tile.onOpenURL = { [weak member, weak model] url in
                        if let member { model?.openTerminalLink(url, in: member) }
                    }
                    if let pane = member.pane {
                        tile.resolvePaneFile = { [weak pane] path in await pane?.resolveFile(path) }
                        tile.resolvePaneLink = { [weak pane] row, col in
                            guard let link = await pane?.resolveLink(row: row, column: col),
                                  let target = link.uri ?? link.url else { return nil }
                            return (target, link.regions.map { ($0.row, $0.start_col, $0.end_col) })
                        }
                    }
                    if tile.header == nil {
                        tile.header = StageHeaderHost(stage: stage, paneID: id)
                    }
                }
                surface.isFollowingPane = false
            } else { controller.showPane(binding) }
            if let start { Logger.log("pane.switch", session: target.session.id, duration: start.duration(to: .now)) }
        } else {
            controller = tab.controller as? TerminalViewController
                ?? TerminalViewController(session: tab.session, appearance: appearance)
        }
        controller.activeTile.isCodingAgent = PaneBrand.identify(target.voiceAgent).isCodingAgent
        controller.activeTile.composerEditing = tab.stage == nil && target.composerEditing
        controller.activeTile.ownsPane = model.fake || target.session.descriptor.kind != .thyra
            || !(tab.stage?.follows ?? !target.controlsPane)
        controller.onFocusChange = { [weak target, id = target.session.id] focused in
            target?.gridFocusChanged(focused)
            Logger.log(focused ? "responder.become" : "responder.resign", session: id)
        }
        controller.onDismissKeyboard = { [weak target] in
            target?.keyboardDismissed = true
        }
        target.gridFocusChanged(controller.hasKeyboardFocus)
        controller.onScreenSummaryChange = { [weak target, weak controller] summary in
            guard let target, let controller, controller.session === target.session else { return }
            target.gridFocusChanged(controller.hasKeyboardFocus)
            target.screenSummary = summary
        }
        controller.inputSuspended = inputSuspended
        controller.transitioning = model.switching
        controller.onCancelSuspension = { [weak model] in model?.cancelSuspension() }
        surface.configure(controller)
        if tab.session.descriptor.kind == .thyra {
            let voice = VoiceButton(tab: target)
            if controller.accessoryLeadingButton == nil {
                let button = voice.makeButton()
                button.accessibilityIdentifier = "terminal.accessoryMicrophone"
                controller.accessoryLeadingButton = button
            }
            if let button = controller.accessoryLeadingButton { voice.updateButton(button) }
            controller.loadViewIfNeeded()
            controller.onPasteImage = { [weak model, weak controller] in
                guard let model, let controller, model.current?.controller === controller,
                      model.panel == nil, model.credentials.requests.isEmpty, controller.hasKeyboardFocus else { return }
                model.imageInsertion.start(model, paste: true)
            }
            model.installImageButton(on: controller)
        }
        #if DEBUG
        if let fake = target.session.backend as? FakeSession, fake.inspectorTest {
            controller.resolvePaneLink = { _, _ in nil }
            controller.resolvePaneFile = { [weak fake] path in await fake?.resolveFile(path) }
            controller.pasteToPane = { [weak fake] text in await fake?.send(Data(text.utf8)) }
        }
        #endif
        if let pane = target.session.backend as? ThyraSession {
            if tab.stage == nil { controller.remotePaneSize = target.remotePaneSize }
            controller.paneOverlayHeight = tab.stage != nil ? 30 : (target.controlsPane ? 0 : bannerHeight)
            controller.onTerminalTap = {}
            if tab.stage == nil {
                controller.onLocalGrid = { [weak target] grid in
                    if target?.localPaneSize != grid { target?.localPaneSize = grid }
                }
            } else { controller.onLocalGrid = nil }
            controller.holdPaneSize = model.switching || model.inspecting || target.recorder.phase != .idle || target.recorder.error != nil
            controller.pasteToPane = { [weak pane] text in await pane?.paste(text) }
            controller.resolvePaneFile = { [weak pane] path in await pane?.resolveFile(path) }
            controller.resolvePaneLink = { [weak pane] row, col in
                guard let link = await pane?.resolveLink(row: row, column: col),
                      let target = link.uri ?? link.url else { return nil }
                return (target, link.regions.map { ($0.row, $0.start_col, $0.end_col) })
            }
            tab.bindMicrophoneShortcut(to: controller)
        }
        return controller
    }
}

/// Sits in the focused UIKit terminal's responder chain, including on iPhone without a menu bar.
private final class ShortcutHost: UIViewController {
    override var editingInteractionConfiguration: UIEditingInteractionConfiguration { .none }

    weak var windowModel: AppEnvironment?
    private weak var departing: OpenTerminal?
    private var withdrawal: Task<Void, Never>?
    private weak var openTab: OpenTerminal?
    private weak var openStage: TabStage?
    private let presenter = UUID()
    private var eligible = false
    private var visible = false

    func configure(_ openTab: OpenTerminal?, eligible: Bool) {
        let previouslyEligible = self.eligible
        let switchedTab = self.openTab !== openTab
        let stage = openTab?.stage
        if openStage !== stage { openStage?.present(false, from: presenter) }
        if switchedTab {
            if departing === openTab {
                withdrawal?.cancel()
                departing = nil
            } else if let pending = departing,
                      let openTab,
                      (openTab.paneID != nil && pending.paneID == openTab.paneID) ||
                      (openTab.terminalID != nil && pending.terminalID == openTab.terminalID) {
                // Reopening a fresh instance of the same pane: tear down the
                // departing instance immediately so its delayed withdrawal
                // cannot fire after the reopened pane claims control.
                withdraw()
            }
            if let old = self.openTab {
                if old.binding != nil { old.controller = nil }
                if openStage == nil, old.controlsPane, eligible, openTab?.binding != nil {
                    // Keep at most one previous owner through a quick round trip.
                    withdraw()
                    departing = old
                    withdrawal = Task { [weak self] in
                        do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
                        self?.withdraw()
                    }
                } else if openStage == nil { old.present(false, from: presenter) }
            }
        }
        openStage = stage
        self.openTab = openTab
        self.eligible = eligible
        if switchedTab { openTab?.voiceTarget.keyboardDismissed = false }
        updatePresentation()
        if eligible, (!previouslyEligible || switchedTab),
           let openTab, !openTab.voiceTarget.isComposerVisible,
           !openTab.voiceTarget.keyboardDismissed,
           windowModel?.inputSuspended != true,
           let controller = (openTab.voiceTarget.controller as? TerminalViewController)
               ?? (openTab.controller as? TerminalViewController)
               ?? (children.first as? TerminalViewController),
           controller.activeTile.hasHardwareKeyboard,
           !controller.hasKeyboardFocus,
           !controller.isFinding,
           !controller.anotherTextInputIsFocused {
            controller.focusKeyboard()
        }
    }

    private func withdraw() {
        withdrawal?.cancel()
        departing?.present(false, from: presenter)
        departing = nil
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.addGestureRecognizer(StagePress())
        let back = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(goBack(_:)))
        back.edges = .left
        back.maximumNumberOfTouches = 1
        view.addGestureRecognizer(back)
        func swipe(_ direction: UISwipeGestureRecognizer.Direction, touches: Int, action: Selector) {
            let gesture = UISwipeGestureRecognizer(target: self, action: action)
            gesture.direction = direction
            gesture.numberOfTouchesRequired = touches
            gesture.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
            if direction == .right { gesture.require(toFail: back) }
            view.addGestureRecognizer(gesture)
        }
        for direction in [UISwipeGestureRecognizer.Direction.left, .right] {
            swipe(direction, touches: 1, action: #selector(switchTab(_:)))
        }
    }

    @objc private func goBack(_ gesture: UIScreenEdgePanGestureRecognizer) {
        guard gesture.state == .ended,
              gesture.translation(in: view).x + gesture.velocity(in: view).x * 0.15 > 80 else { return }
        windowModel?.perform("home")
    }

    @objc private func switchTab(_ swipe: UISwipeGestureRecognizer) {
        guard let model = windowModel, model.layout.singleFingerSwipe else { return }
        let tabs = model.tabs.filter { !$0.ended }
        guard let index = tabs.firstIndex(where: { $0.id == model.selected }) else { return }
        let next = index + (swipe.direction == .left ? 1 : -1)
        if tabs.indices.contains(next) { model.select(tabs[next].id) }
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
        if windowModel?.navigation.surface === view { windowModel?.navigation.cancelSurface() }
        for name in [UIWindow.didBecomeKeyNotification, UIWindow.didResignKeyNotification] {
            NotificationCenter.default.removeObserver(self, name: name, object: nil)
        }
        updatePresentation()
    }

    @objc private func updatePresentation() {
        let key = viewIfLoaded?.window?.isKeyWindow == true
        // Do not park and reattach through an audio permission prompt.
        // A hidden tab or background scene must still withdraw immediately.
        if visible, eligible, !key, let openTab, openTab.voiceTarget.recorder.phase == .starting { return }
        if !visible || !eligible || !key { withdraw() }
        if let openStage { openStage.present(visible && eligible && key, from: presenter) }
        else { openTab?.present(visible && eligible && key, from: presenter) }
    }

    override var keyCommands: [UIKeyCommand]? {
        guard let model = windowModel, model.panel == nil, model.credentials.requests.isEmpty else { return [] }
        var commands = [UIKeyCommand]()
        if model.inputSuspended {
            let escape = UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(dismissOverlay))
            escape.wantsPriorityOverSystemBehavior = true
            commands.append(escape)
            let cancel = UIKeyCommand(input: ".", modifierFlags: .command, action: #selector(dismissOverlay))
            cancel.wantsPriorityOverSystemBehavior = true
            commands.append(cancel)
        }
        return commands + AppCommand.all.compactMap { item in
            if item.id.hasPrefix("pane"), model.current?.stage == nil { return nil }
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
                title: item.title, action: #selector(handleShortcut(_:)), input: chord.commandInput,
                modifierFlags: flags, propertyList: item.id)
            if ["overview", "home", "sidebar"].contains(item.id) { command.repeatBehavior = .nonRepeatable }
            command.discoverabilityTitle = item.title
            command.allowsAutomaticMirroring = false
            command.wantsPriorityOverSystemBehavior = true
            return command
        }
    }

    @objc private func dismissOverlay() { windowModel?.cancelSuspension() }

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
