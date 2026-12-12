import SessionKit
import SwiftUI
import ThyraKit

struct SourceIcon: View {
    let symbol: String
    var color: Color = .terminalAccent
    var body: some View {
        Image(systemName: symbol).font(.system(size: 16, weight: .medium))
            .foregroundStyle(color).frame(width: 34, height: 34)
            .background(color.opacity(0.10), in: .rect(cornerRadius: 9))
            .accessibilityHidden(true)
    }
}

struct Sidebar: View {
    let model: AppEnvironment
    @State private var expanded: Set<UUID> = []
    var body: some View {
        List {
            Section("Thyra Servers") {
                ForEach(model.settings.value.servers) { server in
                    DisclosureGroup(
                        isExpanded: Binding(
                            get: { expanded.contains(server.id) },
                            set: { on in
                                if on { expanded.insert(server.id) } else { expanded.remove(server.id) }
                            })
                    ) {
                        if expanded.contains(server.id) { ServerTree(model: model, server: server) }
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                SourceIcon(symbol: "server.rack")
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(server.name).font(.body.weight(.medium))
                                    Text(server.origin.host ?? server.origin.absoluteString).font(.caption).foregroundStyle(
                                        .secondary)
                                }
                            }
                            .contentShape(Rectangle())
                            if let tree = model.workspaces[server.id] {
                                ServerStatus(tree: tree, fake: model.fake)
                            }
                        }
                    }
                    .accessibilityIdentifier("server." + server.name)
                    .contextMenu { Button("Edit Server", systemImage: "pencil") { model.panel = .server(server) } }
                    .swipeActions { Button("Edit") { model.panel = .server(server) }.tint(.terminalAccent) }
                }
            }
            Section("SSH Hosts") {
                ForEach(model.settings.value.hosts) { host in
                    HStack {
                        Button {
                            model.open(.ssh(host))
                        } label: {
                            HStack {
                                SourceIcon(symbol: "network", color: .indigo)
                                VStack(alignment: .leading) {
                                    Text(host.name)
                                    Text(host.user.isEmpty ? host.host : "\(host.user)@\(host.host)")
                                        .foregroundStyle(.secondary).font(.caption).lineLimit(1)
                                }
                            }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                        }.buttonStyle(.plain)
                        Menu {
                            Button("Edit Host", systemImage: "pencil") { model.panel = .host(host) }
                            Button("Ports & VS Code", systemImage: "arrow.left.arrow.right") {
                                model.panel = .ports(host)
                            }
                        } label: {
                            Image(systemName: "ellipsis.circle")
                        }.accessibilityLabel("Actions for \(host.name)")
                    }
                }
                if model.settings.value.hosts.isEmpty {
                    Button {
                        model.panel = .host(.init(name: "", host: "", user: ""))
                    } label: {
                        Label("Add SSH Host", systemImage: "plus.circle")
                    }
                }
            }
            Section("On This Device") {
                Button {
                    model.open(.localShell)
                } label: {
                    HStack {
                        SourceIcon(symbol: "apple.terminal", color: .primary)
                        Text("Local Shell")
                        Spacer()
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                    }.contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityIdentifier("open.local")
            }
            if !model.tabs.isEmpty {
                Section("Open Sessions") {
                    ForEach(model.tabs) { tab in
                        Button {
                            model.select(tab.id)
                        } label: {
                            HStack {
                                Image(systemName: "rectangle.on.rectangle")
                                Text(tab.title).lineLimit(1)
                                Spacer()
                                if model.selected == tab.id {
                                    Image(systemName: "checkmark").font(.caption.weight(.bold))
                                }
                            }
                        }
                        .foregroundStyle(model.selected == tab.id ? Color.terminalAccent : .primary)
                        .swipeActions { Button("Close", role: .destructive) { model.close(tab.id) } }
                    }
                }
            }
        }
        .listStyle(.sidebar)
        .navigationTitle("Thyra")
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button("Settings", systemImage: "gearshape") { model.panel = .settings }.accessibilityIdentifier(
                    "settings")
                Menu {
                    Button("New Session", systemImage: "plus.rectangle.on.rectangle") { model.panel = .picker }
                    Button("Add Thyra Server", systemImage: "server.rack") {
                        model.panel = .server(.init(name: "", origin: URL(string: "https://localhost")!))
                    }
                    Button("Add SSH Host", systemImage: "network") {
                        model.panel = .host(.init(name: "", host: "", user: ""))
                    }
                    Button("Import ~/.ssh/config", systemImage: "square.and.arrow.down") { model.panel = .importHosts }
                } label: {
                    Label("Add", systemImage: "plus")
                }
            }
        }
    }
}

struct ServerTree: View {
    let model: AppEnvironment
    let server: ThyraServerProfile
    var body: some View {
        if let tree = model.workspaces[server.id] {
            Group {
                if tree.state == .connected, tree.workspaces.isEmpty {
                    Text("No workspaces").foregroundStyle(.secondary)
                }
                ForEach(tree.workspaces) { workspace in
                    DisclosureGroup {
                        ForEach(workspace.tabs) { tab in
                            DisclosureGroup(tab.title) {
                                ForEach(tab.panes) { pane in
                                    Button {
                                        model.open(.pane(pane, server: server))
                                    } label: {
                                        HStack {
                                            Label(pane.title, systemImage: "rectangle.split.2x1")
                                            Spacer()
                                            if pane.state == "working" {
                                                ProgressView().controlSize(.mini).accessibilityLabel("Working")
                                            } else if let state = pane.state {
                                                Text(state).font(.caption2).foregroundStyle(.secondary)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    } label: {
                        Label(workspace.title, systemImage: "folder")
                    }
                }
            }
        }
    }
}

private struct ServerStatus: View {
    let tree: ThyraWorkspaceModel
    let fake: Bool

    var body: some View {
        HStack(spacing: 6) {
            switch tree.state {
            case .idle:
                Text("Disconnected")
            case .connecting:
                ProgressView().controlSize(.mini)
                VStack(alignment: .leading) {
                    Text("Connecting")
                    if let message = tree.lastError { Text(message).fixedSize(horizontal: false, vertical: true) }
                }
            case .connected:
                Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                Text("Connected")
            case .failed(let message):
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                Text(message).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                Button("Retry") { Task { await tree.connect() } }
                    .buttonStyle(.borderless).disabled(fake)
            }
        }
        .font(.caption)
        .foregroundStyle(.secondary)
    }
}

struct SessionPicker: View {
    let model: AppEnvironment
    let palette: Bool
    @State private var query = ""
    private func matches(_ text: String) -> Bool { query.isEmpty || text.localizedCaseInsensitiveContains(query) }
    var body: some View {
        List {
            if palette {
                Section("Open Sessions") {
                    ForEach(model.tabs.filter { matches($0.title) }) { tab in
                        Button(tab.title, systemImage: "rectangle.on.rectangle") {
                            model.select(tab.id)
                            model.panel = nil
                        }
                    }
                }
            }
            Section("Destinations") {
                if matches("Local Shell") {
                    Button("Local Shell", systemImage: "apple.terminal") { model.open(.localShell) }
                }
                ForEach(model.settings.value.hosts.filter { matches($0.name + " " + $0.host) }) { host in
                    Button(host.name, systemImage: "network") { model.open(.ssh(host)) }
                }
                ForEach(model.settings.value.servers) { server in
                    if matches(server.name + " " + server.origin.absoluteString) {
                        DisclosureGroup(server.name) {
                            if let tree = model.workspaces[server.id] {
                                ServerStatus(tree: tree, fake: model.fake)
                            }
                            ServerTree(model: model, server: server)
                        }
                    }
                    if let tree = model.workspaces[server.id] {
                        ForEach(tree.workspaces) { ws in
                            ForEach(ws.tabs) { tab in
                                ForEach(
                                    tab.panes.filter {
                                        matches([server.name, ws.title, tab.title, $0.title].joined(separator: " "))
                                    }
                                ) { pane in
                                    Button {
                                        model.open(.pane(pane, server: server))
                                    } label: {
                                        VStack(alignment: .leading) {
                                            Text(pane.title)
                                            Text("\(server.name) / \(ws.title) / \(tab.title)").font(.caption)
                                                .foregroundStyle(.secondary)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if palette {
                Section("Commands") {
                    ForEach(AppCommand.all.filter { !$0.id.hasPrefix("tab") && $0.id != "search" && matches($0.title) })
                    { command in
                        Button(command.title) {
                            model.panel = nil
                            model.perform(command.id)
                        }
                    }
                }
            }
        }
        .navigationTitle(palette ? "Command Palette" : "New Session")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(
            text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Hosts, panes, sessions")
    }
}
