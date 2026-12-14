import InspectorKit
import SSHKit
import SessionKit
import SwiftUI
import WebKit

/// A host's forwards outlive its terminal tabs and are visible from every window.
@MainActor final class PortPool {
    private var hosts: [UUID: HostPorts] = [:]
    func ports(for id: UUID) -> HostPorts {
        if let existing = hosts[id] { return existing }
        let created = HostPorts()
        hosts[id] = created
        return created
    }
}

@MainActor @Observable final class HostPorts {
    private final class Source: SSHProfileSource {
        @MainActor weak var presenter: Credentials?
        func profile(id: UUID) async -> SSHHostProfile? { await presenter?.profile(id: id) }
        func prompt(_ request: SSHPrompt) async -> String? { await presenter?.prompt(request) }
        func confirmHostKey(_ request: HostKeyConfirmation) async -> Bool {
            await presenter?.confirmHostKey(request) ?? false
        }
    }
    private let source: Source
    let tunnels: SSHTunnels
    var forwards: [PortForward] = []
    private(set) var busy = false

    init() {
        let source = Source()
        self.source = source
        tunnels = SSHTunnels(source: source)
    }
    func begin(using credentials: Credentials) -> Bool {
        guard !busy else { return false }
        source.presenter = credentials
        busy = true
        return true
    }
    func finish() { busy = false }
}

struct PortsView: View {
    let model: AppEnvironment
    let host: SSHHostProfile
    private var ports: HostPorts { model.portPool.ports(for: host.id) }
    @State private var draft = PortForward(localPort: 0, remotePort: 8080)
    @State private var adding = false
    @State private var browser: ForwardedPage?

    var body: some View {
        Form {
            Section {
                Button("Open VS Code", systemImage: "chevron.left.forwardslash.chevron.right") {
                    run { try open(await ports.tunnels.openVSCode(profileID: host.id)) }
                }
                if ports.busy { ProgressView("Connecting") }
            }
            Section("Active Forwards") {
                ForEach(ports.forwards, id: \.localPort) { forward in
                    HStack {
                        Button {
                            if let url = URL(string: "http://127.0.0.1:\(forward.localPort)") {
                                browser = ForwardedPage(url: url, tunnels: ports.tunnels)
                            }
                        } label: {
                            VStack(alignment: .leading) {
                                Text("localhost:\(forward.localPort)")
                                Text("\(forward.remoteHost):\(forward.remotePort)").font(.caption).foregroundStyle(
                                    .secondary)
                            }
                        }.buttonStyle(.plain)
                        Spacer()
                        Button("Stop Forward", systemImage: "stop.circle") {
                            run { await ports.tunnels.stop(localPort: forward.localPort) }
                        }.buttonStyle(.borderless)
                    }
                }
                if ports.forwards.isEmpty { Text("No active forwards").foregroundStyle(.secondary) }
            }
            if adding {
                Section {
                    ForwardFields(forward: $draft)
                    Button("Start Forward") {
                        run {
                            _ = try await ports.tunnels.start(draft, profileID: host.id)
                            adding = false
                        }
                    }.disabled(!draft.valid)
                } footer: {
                    Text("Local port 0 chooses an available port.")
                }
            } else {
                Button("Add Forward", systemImage: "plus") { adding = true }
            }
        }
        .disabled(ports.busy)
        .navigationTitle(host.name + " Ports").navigationBarTitleDisplayMode(.inline)
        .task { await refresh() }
        .refreshable { await refresh() }
        .sheet(item: $browser) { page in PortBrowser(page: page) }
    }
    private func run(_ operation: @escaping @MainActor () async throws -> Void) {
        guard ports.begin(using: model.credentials) else { return }
        Task {
            defer { ports.finish() }
            do { try await operation() } catch { model.error = error.localizedDescription }
            await refresh()
        }
    }
    private func open(_ url: URL) throws {
        guard PortBrowser.accepts(url) else { throw SettingsFailure.invalid("Expected a local forwarded port.") }
        browser = ForwardedPage(url: url, tunnels: ports.tunnels)
    }
    private func refresh() async {
        ports.forwards = await ports.tunnels.activeForwards().filter { $0.profileID == host.id }.map(\.forward)
    }
}

struct BrowserRoute: Hashable, Codable {
    let id: UUID
    let url: URL
}

/// The page owns its tunnel controller. Detaching preserves both the WebKit document and the SSH connection.
@MainActor @Observable
final class ForwardedPage: NSObject, WKNavigationDelegate, Identifiable {
    private static let transfers = NSMapTable<NSUUID, ForwardedPage>.strongToWeakObjects()
    let route: BrowserRoute
    let web: WKWebView
    let tunnels: SSHTunnels?
    var error: String?
    var attachedToWindow = false

    let embedded: Bool

    static func editor(_ request: URLRequest, folder: String, path: String, position: SourcePosition?) -> ForwardedPage? {
        guard let url = request.url, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let host = parts.host else { return nil }
        let authority = host + (parts.port.map { ":\($0)" } ?? "")
        let suffix = position.map { ":\($0.line):\($0.col)" } ?? ""
        var commands = [["openFile", "vscode-remote://\(authority)\(path)\(suffix)"]]
        if position != nil { commands.append(["gotoLineMode", "true"]) }
        guard let data = try? JSONEncoder().encode(commands) else { return nil }
        parts.path = "/vscode/"
        parts.queryItems = [.init(name: "folder", value: folder), .init(name: "payload", value: String(decoding: data, as: UTF8.self))]
        guard let page = parts.url else { return nil }
        return ForwardedPage(url: page, tunnels: nil, embedded: true, cookies: request.value(forHTTPHeaderField: "Cookie"))
    }

    init(url: URL, tunnels: SSHTunnels?, id: UUID = UUID(), embedded: Bool = false, cookies: String? = nil) {
        self.embedded = embedded
        route = BrowserRoute(id: id, url: url)
        self.tunnels = tunnels
        let config = WKWebViewConfiguration()
        if embedded { config.websiteDataStore = .nonPersistent() }
        config.defaultWebpagePreferences.preferredContentMode = .desktop
        web = WKWebView(frame: .zero, configuration: config)
        super.init()
        web.navigationDelegate = self
        web.allowsBackForwardNavigationGestures = true
        if embedded {
            web.accessibilityIdentifier = "inspector.vscode"
            Task { [weak self] in
                guard let self, let host = url.host else { return }
                for item in (cookies ?? "").split(separator: ";") {
                    let pair = item.split(separator: "=", maxSplits: 1)
                    guard pair.count == 2 else { continue }
                    let name = pair[0].trimmingCharacters(in: .whitespaces)
                    var properties: [HTTPCookiePropertyKey: Any] = [
                        .name: name, .value: String(pair[1]), .domain: host, .path: "/", .originURL: url
                    ]
                    if url.scheme == "https" { properties[.secure] = "TRUE" }
                    if let cookie = HTTPCookie(properties: properties) {
                        await web.configuration.websiteDataStore.httpCookieStore.setCookie(cookie)
                    }
                }
                web.load(URLRequest(url: url))
            }
        } else { web.load(URLRequest(url: url)) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard embedded else { return .allow }
        guard let target = navigationAction.request.url, target.scheme == route.url.scheme,
              target.host == route.url.host, target.port == route.url.port, target.user == nil, target.password == nil,
              target.standardized.path.hasPrefix("/vscode/") || target.path == "/vscode" else { return .cancel }
        return .allow
    }
    func prepareTransfer() {
        Self.transfers.setObject(self, forKey: route.id as NSUUID)
    }
    static func resolve(_ route: BrowserRoute) -> ForwardedPage {
        if let page = transfers.object(forKey: route.id as NSUUID) { return page }
        return ForwardedPage(url: route.url, tunnels: nil, id: route.id)
    }
    func reload() {
        error = nil
        if web.url != nil { web.reload() } else { web.load(URLRequest(url: route.url)) }
    }
    func webView(
        _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error
    ) {
        if (error as NSError).code != NSURLErrorCancelled { self.error = error.localizedDescription }
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        if (error as NSError).code != NSURLErrorCancelled { self.error = error.localizedDescription }
    }
}

struct PortBrowser: View {
    @State var page: ForwardedPage
    var detached = false
    @Environment(\.openWindow) private var openWindow
    @Environment(\.supportsMultipleWindows) private var supportsWindows
    @Environment(\.dismiss) private var dismiss
    private var url: URL { page.route.url }

    static func accepts(_ url: URL) -> Bool {
        ["http", "https"].contains(url.scheme?.lowercased() ?? "")
            && ["localhost", "127.0.0.1", "[::1]", "::1"].contains(url.host?.lowercased() ?? "")
            && url.user == nil && url.password == nil
    }
    var body: some View {
        NavigationStack {
            Group {
                if let error = page.error {
                    ContentUnavailableView {
                        Label("Port unavailable", systemImage: "network.slash")
                    } description: {
                        Text(error)
                    } actions: {
                        Button("Retry") { page.reload() }
                    }
                } else {
                    ForwardedWebView(page: page)
                }
            }
            .navigationTitle(
                page.embedded ? "VS Code" : url.host(percentEncoded: false).map { "\($0):\(url.port ?? (url.scheme == "https" ? 443 : 80))" }
                    ?? "Forwarded Port"
            )
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if !detached {
                    ToolbarItem(placement: .cancellationAction) { Button("Close", systemImage: "xmark") { dismiss() } }
                }
                ToolbarItemGroup(placement: .primaryAction) {
                    Button("Reload", systemImage: "arrow.clockwise") { page.reload() }
                    if supportsWindows && !detached && !page.embedded {
                        Button("Move to New Window", systemImage: "macwindow.badge.plus") {
                            page.prepareTransfer()
                            openWindow(id: "port", value: page.route)
                        }
                    }
                }
            }
            .onAppear { if detached { page.attachedToWindow = true } }
            .onChange(of: page.attachedToWindow) { if !detached && page.attachedToWindow { dismiss() } }
        }
    }
}

private struct ForwardedWebView: UIViewRepresentable {
    let page: ForwardedPage
    func makeUIView(context: Context) -> UIView {
        let container = UIView()
        let web = page.web
        web.removeFromSuperview()
        web.frame = container.bounds
        web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        container.addSubview(web)
        return container
    }
    func updateUIView(_ view: UIView, context: Context) {}
}
