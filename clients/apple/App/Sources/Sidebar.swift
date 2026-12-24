import SessionKit
import SwiftUI
import ThyraKit

extension EnvironmentValues {
    @Entry var sidebarRowHeight: CGFloat = 38
}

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

    var home = false
    @Environment(\.windowLayout) private var layout
    @State private var searching = false
    @State private var search = ""

    var body: some View {
        let index = HomeIndex(model, search: search)
        let wide = home && layout.cards
        Group {
            if index.sections.isEmpty {
                ContentUnavailableView.search(text: search)
            } else if wide {
                grid(index)
            } else {
                List {
                    ForEach(index.sections, id: \.self) { section in
                        if section == .workspaces { workspaces(index) }
                        else {
                            Section(section.title) { rows(index, section: section) }.listRowSeparator(.hidden)
                        }
                    }
                }
                .environment(\.defaultMinListRowHeight, home ? 38 : 29)
                .environment(\.sidebarRowHeight, home ? 38 : 29)
                .font(.subheadline)
                .listStyle(.plain)
                .listSectionSpacing(.compact)
                .scrollContentBackground(.hidden)
            }
        }
        .refreshable {
            guard !model.fake else { return }
            for tree in model.workspaces.values { await tree.refreshWorkspaces() }
        }
        .navigationTitle("Thyra")
        .navigationBarTitleDisplayMode(home ? .large : .inline)
        .searchable(
            text: $search, isPresented: $searching, placement: .navigationBarDrawer(displayMode: .automatic),
            prompt: "Workspaces, sessions and hosts"
        )
        .onChange(of: model.homeSearchRequest) { if home { searching = true } }
        .onChange(of: model.showTerminal) { if home { searching = false } }
        .toolbar { actions }
        .accessibilityHidden(home == model.showTerminal || model.overview)
    }

    private func grid(_ index: HomeIndex) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                if index.sections.contains(.workspaces) { workspaces(index) }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 300), spacing: 20, alignment: .top)], spacing: 20) {
                    ForEach(index.sections.filter { $0 != .workspaces }, id: \.self) { section in
                        VStack(alignment: .leading, spacing: 14) {
                            Text(section.title).font(.headline).accessibilityAddTraits(.isHeader)
                            rows(index, section: section)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(18)
                        .background(Color(uiColor: .secondarySystemGroupedBackground), in: .rect(cornerRadius: 18))
                    }
                }
            }
            .frame(maxWidth: 1320, alignment: .leading)
            .padding(.horizontal, layout.margin).padding(.vertical, 18)
        }
        .background(Color(uiColor: .systemGroupedBackground))
    }

    @ViewBuilder private func workspaces(_ index: HomeIndex) -> some View {
        if !index.groups.isEmpty {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) {
                    Text("Workspaces").font(home && layout.cards ? .title2.bold() : .title3.bold())
                    Spacer(minLength: 0)
                    QuickStart(model: model, size: home && layout.cards ? 50 : 44)
                }
                VStack(alignment: .leading) {
                    Text("Workspaces").font(home && layout.cards ? .title2.bold() : .title3.bold())
                    QuickStart(model: model, size: home && layout.cards ? 50 : 44)
                }
            }
            .listRowInsets(.horizontal, 12)
            .listRowSeparator(.hidden)
        } else {
            Button("Add Thyra Server", systemImage: "server.rack") {
                model.panel = .server(.init(name: "", origin: URL(string: "https://localhost")!))
            }.listRowSeparator(.hidden)
        }
        ForEach(index.groups) { group in
            ServerRows(model: model, server: group.server, items: home ? group.items : nil,
                       searching: !search.isEmpty)
                .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 12))
                .listRowSeparator(.hidden)
                .listRowBackground(Color.clear)
        }
    }

    @ViewBuilder private func rows(_ index: HomeIndex, section: HomeIndex.Section) -> some View {
        switch section {
        case .workspaces: EmptyView()
        case .recent:
            ForEach(index.recent) { tab in
                Button {
                    model.select(tab.id)
                } label: {
                    HStack {
                        let pane = model.pane(for: tab)
                        AgentCharacter(brand: pane?.brand ?? .shell, activity: .classify(pane?.state), id: pane?.paneID ?? "")
                        Text(tab.title).lineLimit(1)
                        Spacer()
                        if model.selected == tab.id {
                            Image(systemName: "checkmark").font(.caption.weight(.bold))
                        }
                    }
                }
                .foregroundStyle(model.selected == tab.id ? Color.terminalAccent : .primary)
                .onDrag { tab.dragItem() }
                .contextMenu { SessionActions(model: model, tab: tab) }
                .swipeActions(allowsFullSwipe: false) {
                    if tab.session.descriptor.kind == .thyra {
                        Button("Terminate", systemImage: "xmark.octagon", role: .destructive) {
                            model.requestTerminate(tab)
                        }
                        Button("Detach", systemImage: "rectangle.portrait.and.arrow.right") {
                            model.close(tab.id)
                        }.tint(.secondary)
                    } else {
                        Button("Terminate", systemImage: "xmark.octagon", role: .destructive) {
                            model.close(tab.id)
                        }
                    }
                }
            }
        case .hosts:
            ForEach(index.hosts) { host in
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
                    Menu { hostActions(host) } label: {
                        Image(systemName: "ellipsis.circle")
                    }.accessibilityLabel("Actions for \(host.name)")
                }
                .contextMenu { hostActions(host) }
            }
            if index.hosts.isEmpty {
                Button {
                    model.panel = .host(.init(name: "", host: "", user: ""))
                } label: {
                    Label("Add SSH Host", systemImage: "plus.circle")
                }
            }
        case .device:
            Button {
                model.open(.localShell)
            } label: {
                HStack {
                    SourceIcon(symbol: "apple.terminal", color: .primary)
                    Text("Local Shell")
                    Spacer()
                    Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(
                        .tertiary)
                }.contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityIdentifier("open.local")
        }
    }

    @ViewBuilder private func hostActions(_ host: SSHHostProfile) -> some View {
        Button("Edit Host", systemImage: "pencil") { model.panel = .host(host) }
        Button("Ports & VS Code", systemImage: "arrow.left.arrow.right") { model.panel = .ports(host) }
    }

    @ToolbarContentBuilder private var actions: some ToolbarContent {
        ToolbarItemGroup(placement: .topBarTrailing) {
            InboxButton(model: model)
            Button("Settings", systemImage: "gearshape") { model.panel = .settings }.accessibilityIdentifier(
                "settings")
            Menu {
                Button("New Workspace", systemImage: "folder.badge.plus") { model.start(nil) }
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

private struct ServerRows: View {
    let model: AppEnvironment
    let server: ThyraServerProfile
    var items: [WorkspaceDestination]?
    /// A search shows its matches inside collapsed folders.
    var searching = false
    @Environment(\.windowLayout) private var layout
    @Environment(\.sidebarRowHeight) private var sidebarRowHeight
    @State private var collapsed = false

    var body: some View {
        let tree = model.workspaces[server.id]
        Button {
            withAnimation(SpringParameters.chrome) { collapsed.toggle() }
        } label: {
            HStack(spacing: 6) {
                SourceIcon(symbol: "server.rack")
                Text(server.name).font(.subheadline.bold())
                Text(server.origin.host ?? server.origin.absoluteString).font(.footnote).foregroundStyle(.secondary)
                Spacer(minLength: 0)
                if tree?.state == .connected || model.fake && tree != nil {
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
        .workspaceDrop(model, server, .end)
        .swipeActions { Button("Edit") { model.panel = .server(server) }.tint(.terminalAccent) }
        if let tree, !collapsed {
            if tree.state != .connected && !model.fake { ServerStatus(tree: tree, fake: model.fake) }
            if let items, layout.cards {
                let columns = layout.columns(minimum: 260)
                let canCreate = tree.state == .connected || model.fake
                let blocks = blocks(items)
                // The tile sits in the last row's gap, when that row is not a folder's.
                let separate = blocks.count > 1 || items.count.isMultiple(of: columns)
                ForEach(blocks) { block in
                    switch block.content {
                    case .folder(let folder, let count):
                        FolderRow(model: model, server: server, tree: tree, folder: folder, count: count)
                    case .items(let items):
                        LazyVGrid(columns: Array(repeating: .init(.flexible(), spacing: 20, alignment: .top),
                                                 count: columns), spacing: 24) {
                            ForEach(items) { item in
                                VStack(spacing: 6) { HomeWorkspace(model: model, item: item, tree: tree) }
                                    .transition(.workspace(removal: .scale(scale: 0.85).combined(with: .opacity)))
                            }
                            if canCreate && !separate {
                                Button { model.panel = .launch(nil, .init(server: server.id, workspace: "")) } label: {
                                    NewWorkspaceTile(aspect: model.paneAspect)
                                }.buttonStyle(.plain)
                            }
                        }
                        .animation(model.switching ? nil : .smooth(duration: 0.35), value: items.map(\.id))
                    }
                }
                if canCreate && separate {
                    Button { model.panel = .launch(nil, .init(server: server.id, workspace: "")) } label: {
                        Label("New Workspace", systemImage: "plus")
                            .font(.headline).foregroundStyle(Color.terminalAccent)
                            .frame(maxWidth: .infinity, minHeight: 60)
                            .background(Color.terminalAccent.opacity(0.08), in: .rect(cornerRadius: ZoomGeometry.radius))
                    }.buttonStyle(.plain)
                }
            } else if let items {
                ForEach(rows(items), id: \.id) { row in
                    switch row {
                    case .folder(let folder, let count):
                        FolderRow(model: model, server: server, tree: tree, folder: folder, count: count)
                    case .item(let item, let depth, _):
                        // List cross-fades inserted rows underneath their moving neighbours.
                        // Keep the moving title legible as it passes over session previews.
                        HomeWorkspace(model: model, item: item, tree: tree)
                            .padding(.leading, CGFloat(depth) * FolderMetrics.indent)
                            .background(Color(uiColor: .systemBackground))
                            .transition(.workspace(removal: .scale(scale: 0.85).combined(with: .opacity)))
                        // A separate List row keeps the header pinned while the
                        // disclosure animates. Resizing the header centers it over
                        // the first session during the list's height change.
                        if model.expanded(item, on: .home) {
                            WorkspaceTabs(model: model, server: server, tree: tree, workspace: item.workspace,
                                          item: item, bottom: TreeSpacing.workspace)
                                .padding(.leading, CGFloat(depth) * FolderMetrics.indent)
                        }
                    }
                }
                    .animation(model.switching ? nil : .smooth(duration: 0.35), value: items.map(\.id))
                if items.isEmpty && tree.state == .connected {
                    Button("New Workspace", systemImage: "folder.badge.plus") {
                        model.panel = .launch(nil, .init(server: server.id, workspace: ""))
                    }
                }
            } else {
                ServerTree(model: model, server: server, tree: tree)
            }
            WorkspaceDropEnd(model: model, server: server)
        }
    }

    private func rows(_ items: [WorkspaceDestination]) -> [WorkspaceFolderRow<WorkspaceDestination>] {
        WorkspaceFolderRow.outline(items, collapsed: searching ? [] : model.collapsedFolders(on: server),
                                   group: { $0.workspace.group ?? "" }, id: \.workspace.id, parent: \.workspace.parent)
    }

    /// Cards run in grids between the folders that divide them.
    private func blocks(_ items: [WorkspaceDestination]) -> [HomeBlock] {
        var blocks: [HomeBlock] = []
        for row in rows(items) {
            switch row {
            case .folder(let folder, let count):
                blocks.append(.init(id: row.id, content: .folder(folder, count)))
            case .item(let item, _, _):
                if case .items(let run) = blocks.last?.content {
                    blocks[blocks.count - 1].content = .items(run + [item])
                } else {
                    blocks.append(.init(id: "after:" + (blocks.last?.id ?? ""), content: .items([item])))
                }
            }
        }
        return blocks.isEmpty ? [.init(id: "after:", content: .items([]))] : blocks
    }
}

private struct HomeBlock: Identifiable {
    enum Content { case folder(WorkspaceFolder, Int), items([WorkspaceDestination]) }
    let id: String
    var content: Content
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
                            ForEach(Array(ws.tabs.enumerated()), id: \.element.id) { index, tab in
                                let tabName = tab.name(at: index)
                                ForEach(
                                    tab.panes.filter {
                                        matches(
                                            [
                                                server.name, server.origin.host ?? "", ws.title, tabName, $0.sessionName,
                                                $0.title, $0.agentDescription, $0.agentID ?? "", $0.state ?? "",
                                            ].joined(separator: " "))
                                    }
                                ) { pane in
                                    Button {
                                        model.showPane(pane, on: server)
                                    } label: {
                                        HStack {
                                            AgentCharacter(brand: pane.brand, activity: .classify(pane.state), id: pane.paneID)
                                            VStack(alignment: .leading) {
                                                Text(pane.sessionName)
                                                Text("\(server.name) / \(sidebarText(ws.title)) / \(tabName)").font(.caption)
                                                    .foregroundStyle(.secondary)
                                            }
                                            Spacer()
                                            if tree.state == .connected && pane.brand != .shell {
                                                ActivityMark(activity: .classify(pane.state))
                                                    .accessibilityLabel(pane.statusText)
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
            text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Hosts, tabs, agents")
    }
}
