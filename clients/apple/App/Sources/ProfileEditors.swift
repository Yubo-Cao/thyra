import SessionKit
import SwiftUI
import ThyraKit
import UniformTypeIdentifiers

extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}

struct ServerEditor: View {
    let model: AppEnvironment
    @State private var server: ThyraServerProfile
    @State private var origin: String
    @State private var cookie = ""
    @State private var deleting = false
    private let original: ThyraServerProfile
    init(model: AppEnvironment, server: ThyraServerProfile) {
        self.model = model
        self.original = server
        _server = State(initialValue: server)
        _origin = State(initialValue: server.name.isEmpty ? "" : server.origin.absoluteString)
    }
    static func parseOrigin(_ text: String) -> URL? {
        guard var parts = URLComponents(string: text.trimmed), let scheme = parts.scheme?.lowercased(),
            ["https", "http"].contains(scheme), parts.host?.isEmpty == false, parts.user == nil, parts.password == nil,
            parts.path.isEmpty || parts.path == "/", parts.query == nil, parts.fragment == nil,
            parts.port.map({ (1...65535).contains($0) }) ?? true
        else { return nil }
        parts.path = ""
        return parts.url
    }
    var body: some View {
        Form {
            Section("Connection") {
                TextField("Name", text: $server.name)
                TextField("https://server.example.com", text: $origin).keyboardType(.URL).codeInput()
            }
            Section("Authentication") {
                Toggle("Use Manual Session Cookie", isOn: $server.usesAuthCookie)
                if server.usesAuthCookie {
                    SecureField(original.usesAuthCookie ? "Replace saved cookie" : "name=value", text: $cookie)
                        .codeInput()
                } else if let url = Self.parseOrigin(origin), TailnetSignIn.supports(url) {
                    Label("Sign in automatically with Tailscale", systemImage: "lock.shield")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            if model.settings.value.servers.contains(where: { $0.id == server.id }) {
                Button("Delete Server", role: .destructive) { deleting = true }
            }
        }
        .navigationTitle(original.name.isEmpty ? "Add Thyra Server" : "Edit Server").navigationBarTitleDisplayMode(
            .inline
        )
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Save") { save() }.disabled(server.name.trimmed.isEmpty || Self.parseOrigin(origin) == nil)
            }
        }
        .confirmationDialog("Delete \(original.name)?", isPresented: $deleting) {
            Button("Delete Server", role: .destructive) {
                do {
                    try model.credentials.secrets.set(nil, for: SecretStore.tailnet(original))
                    try model.credentials.secrets.set(nil, for: SecretStore.cookie(original))
                    if !model.fake { ShareBridgeStore.shared.removeCredentials(for: original) }
                    if model.settings.edit({ $0.servers.removeAll { $0.id == server.id } }) {
                        model.syncShareBridge()
                        model.panel = nil
                    }
                } catch { model.error = error.localizedDescription }
            }
        }
    }
    private func save() {
        guard let url = Self.parseOrigin(origin) else { return }
        server.name = server.name.trimmed
        server.origin = url
        do {
            if server.usesAuthCookie && !cookie.isEmpty {
                try model.credentials.secrets.set(Data(cookie.utf8), for: SecretStore.cookie(server))
            }
            if server.usesAuthCookie || original.origin != url {
                try model.credentials.secrets.set(nil, for: SecretStore.tailnet(original))
                if !model.fake { try? ShareBridgeStore.shared.saveTailnetSession(nil, for: original) }
            }
            if !server.usesAuthCookie || original.origin != url {
                try model.credentials.secrets.set(nil, for: SecretStore.cookie(original))
                if !model.fake { try? ShareBridgeStore.shared.saveCookie(nil, for: original) }
            }
            if model.settings.edit({ s in
                if let i = s.servers.firstIndex(where: { $0.id == server.id }) {
                    s.servers[i] = server
                } else {
                    s.servers.append(server)
                }
            }) {
                model.syncShareBridge()
                model.panel = nil
            }
        } catch { model.error = error.localizedDescription }
    }
}

struct HostEditor: View {
    let model: AppEnvironment
    private var identities: HostIdentities { HostIdentities(provider: .init(source: model.credentials)) }
    let original: SSHHostProfile
    @State private var host: SSHHostProfile
    @State private var password = ""
    @State private var forgetPassword = false
    @State private var keys: [String] = []
    @State private var publicKey = ""
    @State private var deleting = false
    init(model: AppEnvironment, host: SSHHostProfile) {
        self.model = model
        self.original = host
        _host = State(initialValue: host)
    }

    var body: some View {
        Form {
            Section("Connection") {
                TextField("Name", text: $host.name)
                TextField("Host or IP address", text: $host.host).codeInput().keyboardType(.URL)
                TextField("Username", text: $host.user).codeInput()
                LabeledContent("Port") {
                    TextField("22", value: $host.port, format: .number.grouping(.never)).keyboardType(.numberPad)
                        .multilineTextAlignment(.trailing)
                }
            }
            Section("Authentication") {
                Picker("Method", selection: $host.auth) {
                    Text("Automatic").tag(SSHHostProfile.Auth.automatic)
                    Text("Password").tag(SSHHostProfile.Auth.password)
                    ForEach(keys, id: \.self) { key in
                        Text(key.hasPrefix("ed25519/") ? "Ed25519 · \(key.suffix(8))" : key).tag(
                            SSHHostProfile.Auth.key(id: key))
                    }
                }
                if host.auth == .password {
                    SecureField("Password (optional)", text: $password).textContentType(.password)
                    if original.auth == .password { Toggle("Forget Saved Password", isOn: $forgetPassword) }
                }
                Button("Generate Ed25519 Key", systemImage: "key") {
                    Task {
                        do {
                            let id = try await identities.generate()
                            keys = try await identities.ids()
                            host.auth = .key(id: id)
                        } catch { model.error = error.localizedDescription }
                    }
                }
                if !publicKey.isEmpty {
                    Text(publicKey).font(.caption.monospaced()).textSelection(.enabled)
                    HStack {
                        Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = publicKey }
                        Spacer()
                        ShareLink(item: publicKey)
                    }.buttonStyle(.borderless)
                }
            }
            Section("Commands") {
                TextField("Startup command (e.g. herdr)", text: optional(\.startupCommand)).codeInput()
                TextField("VS Code command (optional)", text: optional(\.vscodeCommand)).codeInput()
            }
            Section("Port Forwards") {
                ForEach(host.localForwards.indices, id: \.self) { i in
                    if host.localForwards.indices.contains(i) {
                        ForwardFields(forward: $host.localForwards[i])
                    }
                }.onDelete { host.localForwards.remove(atOffsets: $0) }
                Button("Add Forward", systemImage: "plus") {
                    host.localForwards.append(.init(localPort: 0, remotePort: 8080))
                }
            }
            if model.settings.value.hosts.contains(where: { $0.id == host.id }) {
                Button("Delete Host", role: .destructive) { deleting = true }
            }
        }
        .navigationTitle(original.name.isEmpty ? "Add SSH Host" : "Edit Host").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Save") { save() }.disabled(
                    host.name.trimmed.isEmpty || host.host.trimmed.isEmpty || host.user.trimmed.isEmpty
                        || !(1...65535).contains(host.port) || !host.localForwards.allSatisfy(\.valid))
            }
        }
        .task {
            do { keys = try await identities.ids() } catch { model.error = error.localizedDescription }
            if case .key(let id) = host.auth, !keys.contains(id) { keys.append(id) }
        }
        .task(id: host.auth) {
            publicKey = ""
            if case .key(let id) = host.auth {
                do {
                    let key = try await identities.publicKey(id)
                    if !Task.isCancelled { publicKey = key }
                } catch { if !Task.isCancelled { model.error = error.localizedDescription } }
            }
        }
        .confirmationDialog("Delete \(original.name)?", isPresented: $deleting) {
            Button("Delete Host", role: .destructive) {
                do {
                    try model.credentials.secrets.set(nil, for: SecretStore.password(original))
                    if model.settings.edit({ $0.hosts.removeAll { $0.id == host.id } }) { model.panel = nil }
                } catch { model.error = error.localizedDescription }
            }
        }
    }
    private func optional(_ key: WritableKeyPath<SSHHostProfile, String?>) -> Binding<String> {
        Binding(get: { host[keyPath: key] ?? "" }, set: { host[keyPath: key] = $0.trimmed.isEmpty ? nil : $0 })
    }
    private func save() {
        host.name = host.name.trimmed
        host.host = host.host.trimmed
        host.user = host.user.trimmed
        do {
            let old = SecretStore.password(original)
            let new = SecretStore.password(host)
            if old != new || host.auth != .password || forgetPassword {
                try model.credentials.secrets.set(nil, for: old)
            }
            if host.auth == .password && !password.isEmpty {
                try model.credentials.secrets.set(Data(password.utf8), for: new)
            }
            if model.settings.edit({ s in
                if let i = s.hosts.firstIndex(where: { $0.id == host.id }) {
                    s.hosts[i] = host
                } else {
                    s.hosts.append(host)
                }
            }) {
                model.panel = nil
            }
        } catch { model.error = error.localizedDescription }
    }
}

struct ImportView: View {
    let model: AppEnvironment
    @State private var input = ""
    @State private var choosing = false
    var body: some View {
        Form {
            Section {
                Button("Choose File", systemImage: "folder") { choosing = true }
                TextEditor(text: $input).font(.body.monospaced()).codeInput().frame(minHeight: 150)
                    .accessibilityLabel("SSH configuration")
            } header: {
                Text("Choose or paste ~/.ssh/config")
            }
            if !input.trimmed.isEmpty {
                let result = Result { try SSHImport.parse(input) }
                switch result {
                case .failure(let error): Text(error.localizedDescription).foregroundStyle(.red)
                case .success(let parsed):
                    let names = Set(model.settings.value.hosts.map { $0.name.lowercased() })
                    let new = parsed.hosts.filter { !names.contains($0.name.lowercased()) }
                    Section("Hosts") {
                        ForEach(parsed.hosts) { host in
                            LabeledContent(
                                host.name, value: names.contains(host.name.lowercased()) ? "Already saved" : host.host)
                        }
                        if new.isEmpty { Text("No new hosts").foregroundStyle(.secondary) }
                    }
                    if !parsed.skipped.isEmpty {
                        Section("Skipped directives") { Text(parsed.skipped.joined(separator: ", ")).font(.footnote) }
                    }
                    Button("Import \(new.count) Hosts") {
                        if model.settings.edit({ $0.hosts.append(contentsOf: new) }) { model.panel = nil }
                    }.disabled(new.isEmpty)
                }
            }
        }
        .fileImporter(isPresented: $choosing, allowedContentTypes: [.item]) { result in
            do {
                let url = try result.get()
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                input = try String(contentsOf: url, encoding: .utf8)
            } catch { model.error = error.localizedDescription }
        }
        .navigationTitle("Import SSH Hosts").navigationBarTitleDisplayMode(.inline)
    }
}

extension View {
    func codeInput() -> some View { textInputAutocapitalization(.never).autocorrectionDisabled() }
}

extension PortForward {
    var valid: Bool {
        (0...65535).contains(localPort) && !remoteHost.trimmed.isEmpty && (1...65535).contains(remotePort)
    }
}

struct ForwardFields: View {
    @Binding var forward: PortForward
    var body: some View {
        VStack(spacing: 8) {
            LabeledContent("Local port") { number($forward.localPort) }
            TextField("Remote host", text: $forward.remoteHost).codeInput()
            LabeledContent("Remote port") { number($forward.remotePort) }
        }
    }
    private func number(_ port: Binding<Int>) -> some View {
        TextField("Port", value: port, format: .number.grouping(.never)).keyboardType(.numberPad)
            .multilineTextAlignment(.trailing)
    }
}
