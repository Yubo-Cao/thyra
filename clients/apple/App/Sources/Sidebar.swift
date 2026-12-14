import SessionKit
import SwiftUI
import ThyraKit

@MainActor var sidebarRowHeight: CGFloat { UIDevice.current.userInterfaceIdiom == .phone ? 38 : 29 }

struct SourceIcon: View {
    let symbol: String
    var color: Color = .terminalAccent
    var body: some View {
        Image(systemName: symbol).font(.subheadline.weight(.medium))
            .foregroundStyle(color).frame(width: 20)
            .accessibilityHidden(true)
    }
}

struct Sidebar: View {
    let model: AppEnvironment

    var body: some View {
        List {
            if !model.settings.value.servers.isEmpty {
                QuickStart(model: model).listRowSeparator(.hidden)
            }
            if !model.tabs.isEmpty {
                Section("Recent Sessions") {
                    ForEach(model.recent) { tab in
                        Button {
                            model.select(tab.id)
                        } label: {
                            HStack {
                                AgentMark(brand: model.pane(for: tab)?.brand ?? .shell)
                                Text(tab.title).lineLimit(1)
                                Spacer()
                                if model.selected == tab.id {
                                    Image(systemName: "checkmark").font(.caption.weight(.bold))
                                }
                            }
                        }
                        .foregroundStyle(model.selected == tab.id ? Color.terminalAccent : .primary)
                        .contextMenu { PaneModeActions(model: model, tab: tab) }
                        .swipeActions { Button("Close", role: .destructive) { model.close(tab.id) } }
                    }
                }
                .listRowSeparator(.hidden)
            }

            ForEach(model.settings.value.servers) { server in
                ServerRows(model: model, server: server)
                    .listRowInsets(EdgeInsets(top: 0, leading: 10, bottom: 0, trailing: 10))
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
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
            .listRowSeparator(.hidden)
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
            .listRowSeparator(.hidden)

        }
        .environment(\.defaultMinListRowHeight, sidebarRowHeight)
        .font(.subheadline)
        .listStyle(.plain)
        .listSectionSpacing(.compact)
        .scrollContentBackground(.hidden)
        .navigationTitle("Thyra")
        .navigationBarTitleDisplayMode(.inline)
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

private struct ServerRows: View {
    let model: AppEnvironment
    let server: ThyraServerProfile
    @State private var collapsed = false

    var body: some View {
        let tree = model.workspaces[server.id]
        Button {
            collapsed.toggle()
        } label: {
            HStack(spacing: 6) {
                SourceIcon(symbol: "server.rack")
                Text(server.name).font(.subheadline.bold())
                Text(server.origin.host ?? server.origin.absoluteString).font(.footnote).foregroundStyle(.secondary)
                Spacer(minLength: 0)
                if tree?.state == .connected {
                    Image(systemName: "checkmark.circle.fill").font(.footnote)
                        .foregroundStyle(Color.terminalAccent).accessibilityLabel("Connected")
                }
                TreeChevron(collapsed: collapsed)
            }
            .lineLimit(1).padding(.horizontal, 6)
            .frame(minHeight: sidebarRowHeight + 4)
            .background(Color.terminalAccent.opacity(0.08), in: .rect(cornerRadius: 5))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("server." + server.name)
        .accessibilityValue(collapsed ? "Collapsed" : "Expanded")
        .contextMenu { Button("Edit Server", systemImage: "pencil") { model.panel = .server(server) } }
        .swipeActions { Button("Edit") { model.panel = .server(server) }.tint(.terminalAccent) }
        if let tree, !collapsed {
            if tree.state != .connected { ServerStatus(tree: tree, fake: model.fake) }
            ServerTree(model: model, server: server, tree: tree)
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
                EmptyView()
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
            if !palette && !model.settings.value.servers.isEmpty {
                QuickStart(model: model)
                Button("New Workspace", systemImage: "folder.badge.plus") { model.start(nil) }
            }
            Section("Destinations") {
                if matches("Local Shell") {
                    Button("Local Shell", systemImage: "apple.terminal") { model.open(.localShell) }
                }
                ForEach(model.settings.value.hosts.filter { matches($0.name + " " + $0.host) }) { host in
                    Button(host.name, systemImage: "network") { model.open(.ssh(host)) }
                }
                ForEach(model.settings.value.servers) { server in
                    if query.isEmpty {
                        ServerRows(model: model, server: server)
                    } else if let tree = model.workspaces[server.id] {
                        ForEach(tree.workspaces) { ws in
                            ForEach(ws.tabs) { tab in
                                ForEach(
                                    tab.panes.filter {
                                        matches(
                                            [
                                                server.name, server.origin.host ?? "", ws.title, tab.title, $0.title,
                                                $0.agentDescription, $0.agentID ?? "", $0.state ?? "",
                                            ].joined(separator: " "))
                                    }
                                ) { pane in
                                    Button {
                                        model.showPane(pane, on: server)
                                    } label: {
                                        HStack {
                                            AgentMark(brand: pane.brand)
                                            VStack(alignment: .leading) {
                                                Text(pane.sidebarTitle(tab: tab.title))
                                                Text("\(server.name) / \(ws.title) / \(tab.title)").font(.caption)
                                                    .foregroundStyle(.secondary)
                                            }
                                            Spacer()
                                            if tree.state == .connected && pane.brand != .shell {
                                                ActivityMark(activity: .classify(pane.state))
                                            }
                                        }
                                        .lineLimit(1)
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
