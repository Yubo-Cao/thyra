import SessionKit
import SwiftUI
import ThyraKit

enum LaunchKind: String, CaseIterable {
    case shell = "Shell", claude = "Claude Code", codex = "Codex", cursor = "Cursor"

    var brand: PaneBrand {
        switch self { case .shell: .shell; case .claude: .claude; case .codex: .codex; case .cursor: .cursor }
    }

    var agent: ThyraRPC.LauncherLaunchParamsAgent? {
        switch self { case .shell: nil; case .claude: .claude; case .codex: .codex; case .cursor: .cursor }
    }

    var view: ThyraRPC.LauncherLaunchParamsView {
        switch self {
        case .shell, .cursor: .terminal
        case .claude, .codex: .gui
        }
    }
}

extension AppEnvironment {
    var recent: [OpenTerminal] {
        tabs.filter { !$0.gone }.sorted { $0.lastSelected > $1.lastSelected }
    }

    // A live handoff can assign a new terminal id to an existing Herdr pane.
    // Resolve navigation against this window's current tree, leaving the session alone.
    func routingDescriptor(_ tab: OpenTerminal) -> SessionDescriptor {
        var descriptor = tab.session.descriptor
        if let id = tab.paneID, let server = descriptor.profileID {
            descriptor.target = workspaces[server]?.workspaces.lazy.flatMap(\.tabs)
                .flatMap(\.panes).first { $0.paneID == id }?.id
        }
        return descriptor
    }

    func destination(for tab: OpenTerminal?) -> WorkspaceDestination? {
        let descriptor = tab.map(routingDescriptor)
        return destinations.first { $0.contains(descriptor) }
    }

    func pane(for tab: OpenTerminal?) -> ThyraWorkspaceModel.Pane? {
        let target = tab.map(routingDescriptor)?.target
        return destination(for: tab)?.panes.first { $0.id == target }
    }

    func start(_ kind: LaunchKind?, in destination: WorkspaceDestination? = nil) {
        overview = false
        panel = .launch(kind, (destination ?? self.destination(for: current))?.id)
    }
}

struct QuickStart: View {
    let model: AppEnvironment
    var size: CGFloat = 44
    var body: some View {
        HStack(spacing: 4) {
            ForEach(LaunchKind.allCases, id: \.self) { kind in
                Button { model.start(kind) } label: {
                    AgentMark(brand: kind.brand)
                        .frame(width: size, height: size)
                        .background(Color.terminalAccent.opacity(0.08), in: .rect(cornerRadius: 8))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain).accessibilityLabel("New " + kind.rawValue)
                .accessibilityIdentifier("launch." + kind.brand.rawValue)
            }
        }
    }
}

struct SessionLauncher: View {
    let model: AppEnvironment
    let newWorkspace: Bool
    @State private var serverID: UUID?
    @State private var workspaceID: String?
    @State private var kind: LaunchKind
    @State private var title = ""
    @State private var directory = ""
    @State private var busy = false

    init(model: AppEnvironment, kind: LaunchKind?, target: WorkspaceDestination.ID?) {
        self.model = model
        newWorkspace = kind == nil
        _kind = State(initialValue: kind ?? .shell)
        _serverID = State(initialValue: target?.server ?? model.settings.value.servers.first?.id)
        _workspaceID = State(initialValue: target?.workspace)
    }

    var body: some View {
        let server = model.settings.value.servers.first { $0.id == serverID }
        let tree = server.flatMap { model.workspaces[$0.id] }
        let choices = tree?.workspaces ?? []
        let chosen = choices.first { $0.id == workspaceID } ?? choices.first
        Form {
            if server == nil {
                Button("Add Thyra Server", systemImage: "server.rack") {
                    model.panel = .server(.init(name: "", origin: URL(string: "https://localhost")!))
                }
            } else {
                Section {
                    Picker("Server", selection: $serverID) {
                        ForEach(model.settings.value.servers) { Text($0.name).tag(Optional($0.id)) }
                    }.onChange(of: serverID) { workspaceID = nil }
                    if newWorkspace {
                        TextField("Workspace name (optional)", text: $title)
                    } else if let chosen {
                        Picker("Workspace", selection: Binding(get: { chosen.id }, set: { workspaceID = $0 })) {
                            ForEach(choices) { Text(sidebarText($0.title)).tag($0.id) }
                        }
                    }
                    if newWorkspace || chosen == nil {
                        TextField("Working directory (optional)", text: $directory)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                    }
                } footer: {
                    if tree?.state != .connected { Text("Connect to the server to start a session.") }
                    else if !newWorkspace && chosen == nil { Text("This opens a new workspace.") }
                }
                if !newWorkspace {
                    Section("Session") {
                        ForEach(LaunchKind.allCases, id: \.self) { option in
                            Button { kind = option } label: {
                                HStack {
                                    AgentMark(brand: option.brand)
                                    Text(option.rawValue).foregroundStyle(.primary)
                                    Spacer()
                                    if kind == option { Image(systemName: "checkmark") }
                                }
                            }.accessibilityAddTraits(kind == option ? .isSelected : [])
                        }
                    }
                }
            }
        }
        .navigationTitle(newWorkspace ? "New Workspace" : "New Session")
        .navigationBarTitleDisplayMode(.inline)
        .disabled(busy)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button {
                    if let server, let tree { launch(server, tree, in: newWorkspace ? nil : chosen) }
                } label: {
                    if busy { ProgressView() } else { Text("Create") }
                }.disabled(busy || tree?.state != .connected)
            }
        }
    }

    private func launch(_ server: ThyraServerProfile, _ tree: ThyraWorkspaceModel, in workspace: ThyraWorkspaceModel.Workspace?) {
        func clean(_ value: String) -> String? {
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        let panel = model.panel
        let origin = model.selected
        let destination = workspace.map { WorkspaceDestination(server: server, workspace: $0) }
        let cwd = destination?.destination(recent: model.recent.map(model.routingDescriptor))?.cwd
        busy = true
        Task {
            defer { busy = false }
            do {
                let result = try await tree.launch(workspaceID: workspace?.id, title: clean(title),
                                                   path: cwd ?? clean(directory), agent: kind.agent, view: kind.view)
                guard model.panel == panel, model.selected == origin, model.workspaces[server.id] === tree else { return }
                UISelectionFeedbackGenerator().selectionChanged()
                model.showPane(result.pane, on: server)
                if let warning = result.warning { model.error = "The shell opened. " + warning }
                else if kind.view == .gui {
                    model.panel = .conversation(server.id, result.pane.paneID)
                }
            } catch { model.error = error.localizedDescription }
        }
    }
}
