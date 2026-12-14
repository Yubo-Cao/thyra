import CryptoKit
import SessionKit
import SwiftUI
import ThyraKit

// Keep registration credentials on the configured origin, including on redirects.
private final class RelaySession: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? { nil }
}

@MainActor @Observable
final class PushRelay {
    static let shared = PushRelay()
    struct Stats: Decodable { let id: String; let pushes: Int; let last: Double? }
    private struct Device: Codable {
        let id: String
        var secret: String
        var pending: String?
        var rotated = Date()
        init() {
            let secret = WebPush.secret()
            self.secret = secret
            id = WebPush.encode(Data(SHA256.hash(data: Data(secret.utf8))))
        }
    }

    private let relay = PushVault.relay
    private let session = URLSession(configuration: .ephemeral, delegate: RelaySession(), delegateQueue: nil)
    private var deviceAccount: String { relay + "/device" }
    private(set) var grants: [PushGrant] = PushVault.relay.isEmpty ? [] : (try? PushVault.grants()) ?? []
    private(set) var stats: [String: Stats] = [:]
    private(set) var busy = false
    private(set) var revision = 0
    var notice: String?
    private var registeredToken = false
    var token: String? {
        didSet {
            if token != nil && (token != oldValue || !registeredToken) { Task { await refresh() } }
        }
    }

    func grant(for profile: ThyraServerProfile) -> PushGrant? {
        grants.first { $0.profile == profile.id.uuidString && $0.origin == profile.origin }
    }

    private func request(_ device: Device, _ method: String, _ suffix: String = "",
                         _ body: [String: String]? = nil, secret: String? = nil) async throws -> (Int, Data) {
        guard let url = URL(string: relay + "/devices/" + device.id + suffix), url.scheme == "https" else {
            throw WebPushError.unavailable
        }
        var req = URLRequest(url: url, timeoutInterval: 12)
        req.httpMethod = method
        req.setValue("Bearer " + (secret ?? device.secret), forHTTPHeaderField: "Authorization")
        if let body {
            req.httpBody = try JSONEncoder().encode(body)
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await session.data(for: req)
        return ((response as? HTTPURLResponse)?.statusCode ?? 0, data)
    }

    private func registered(_ token: String, rotate: Bool) async throws -> Device {
        var device = try PushVault.load(deviceAccount, as: Device.self) ?? Device()
        if device.pending == nil && (rotate || Date().timeIntervalSince(device.rotated) >= 30 * 86400) {
            device.pending = WebPush.secret()
        }
        // Journal both secrets before changing the server. Recover if the response was lost.
        try PushVault.save(deviceAccount, device)
        var body = ["token": token]
        body["nextSecret"] = device.pending
        var (status, _) = try await request(device, "PUT", "", body)
        if status == 401, let pending = device.pending {
            status = try await request(device, "PUT", "", ["token": token], secret: pending).0
        }
        guard status == 204 else { throw WebPushError.unavailable }
        if let pending = device.pending {
            device.secret = pending
            device.pending = nil
            device.rotated = Date()
            try PushVault.save(deviceAccount, device)
        }
        return device
    }

    private func perform(_ work: () async throws -> Void) async {
        guard !busy else { return }
        busy = true
        notice = nil
        let startingToken = token
        defer {
            busy = false
            if token != startingToken { Task { await refresh() } }
        }
        do {
            grants = try PushVault.grants()
            try await work()
        } catch {
            notice = "Could not update push settings. Check the connection and retry."
        }
    }

    func refresh(rotate: Bool = false) async {
        guard let token else { return }
        await perform {
            let device = try await registered(token, rotate: rotate)
            let (status, data) = try await request(device, "GET")
            guard status == 200 else { throw WebPushError.unavailable }
            let rows = try JSONDecoder().decode([Stats].self, from: data)
            stats = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
            registeredToken = true
            if grants.contains(where: { stats[$0.id] == nil }) {
                notice = "An endpoint expired. Revoke it and pair the sender again."
            }
            if rotate { notice = "Device credential updated." }
        }
    }

    private func persist(_ value: [PushGrant]) throws {
        try PushVault.save(relay + "/grants", value)
        grants = value
        revision += 1
    }

    func pair(_ profile: ThyraServerProfile, tree: ThyraWorkspaceModel) async {
        await perform {
            guard let key = try await tree.notificationKey(), tree.serverID == profile.id else {
                throw WebPushError.unavailable
            }
            let grant = try PushGrant(name: profile.name, applicationServerKey: key,
                                      profile: profile.id.uuidString, origin: profile.origin)
            try await add(grant)
        }
    }

    func grant(name: String, key: String) async {
        await perform {
            try await add(PushGrant(name: name, applicationServerKey: key.trimmingCharacters(in: .whitespacesAndNewlines)))
        }
    }

    func replace(_ old: PushGrant) async {
        await perform {
            let grant = try PushGrant(name: old.name, applicationServerKey: old.applicationServerKey,
                                      profile: old.profile, origin: old.origin)
            try await add(grant, replacing: old)
        }
    }

    private func add(_ grant: PushGrant, replacing old: PushGrant? = nil) async throws {
        guard let token else { throw WebPushError.unavailable }
        let device = try await registered(token, rotate: false)
        var body = ["applicationServerKey": grant.applicationServerKey]
        body["replaces"] = old?.id
        let (status, _) = try await request(device, "PUT", "/subscriptions/" + grant.id, body)
        guard status == 201 else { throw WebPushError.unavailable }
        try persist(grants.filter { $0.id != old?.id } + [grant])
        stats[grant.id] = Stats(id: grant.id, pushes: 0, last: nil)
        notice = grant.profile == nil ? "Copy the subscription to the approved sender." : "Paired with " + grant.name
    }

    func revoke(_ grant: PushGrant) async {
        await perform {
            guard let device = try PushVault.load(deviceAccount, as: Device.self),
                  try await request(device, "DELETE", "/subscriptions/" + grant.id).0 == 204
            else { throw WebPushError.unavailable }
            try persist(grants.filter { $0.id != grant.id })
        }
    }

    func copy(_ grant: PushGrant) {
        guard grant.profile == nil, let sub = try? grant.subscription(relay: relay),
              let data = try? JSONEncoder().encode(sub) else { return }
        UIPasteboard.general.setItems([["public.utf8-plain-text": String(decoding: data, as: UTF8.self)]],
                                      options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
        notice = "Subscription copied for two minutes. Share only with " + grant.name + "."
    }
}

#if PUSH_RELAY
struct GrantSettings: View {
    let model: AppEnvironment
    @State private var relay = PushRelay.shared
    @State private var name = ""
    @State private var key = ""
    @State private var revoking: PushGrant?
    @State private var rotating: PushGrant?

    var body: some View {
        Form {
            Section("Senders") {
                if relay.grants.isEmpty { Text("No paired senders").foregroundStyle(.secondary) }
                ForEach(relay.grants) { grant in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(grant.name).font(.headline)
                        if let origin = grant.origin { Text(origin.absoluteString).font(.caption) }
                        if let row = relay.stats[grant.id] {
                            Text("\(row.pushes) pushes").foregroundStyle(.secondary)
                            if let last = row.last {
                                Text("Last push: \(Date(timeIntervalSince1970: last / 1000).formatted())").font(.caption)
                            }
                        } else { Text("Refresh to check delivery status").font(.caption) }
                        HStack {
                            if grant.profile == nil { Button("Copy Subscription") { relay.copy(grant) } }
                            Button("Rotate") { rotating = grant }
                            Spacer()
                            Button("Revoke", role: .destructive) { revoking = grant }
                        }.buttonStyle(.borderless)
                    }
                }
                Button("Refresh") { Task { await relay.refresh() } }
                if let notice = relay.notice { Text(notice) }
            }
            Section("Thyra Servers") {
                ForEach(model.settings.value.servers) { profile in
                    if relay.grant(for: profile) == nil {
                        if let tree = model.workspaces[profile.id], tree.state == .connected, profile.origin.scheme == "https" {
                            Button("Pair " + profile.name) { Task { await relay.pair(profile, tree: tree) } }
                        } else { Text("Connect to " + profile.name + " over HTTPS to pair.") }
                    }
                }
            }
            Section {
                TextField("Sender name", text: $name)
                TextField("VAPID public key", text: $key, axis: .vertical)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                Button("Grant Notifications") { Task { await relay.grant(name: name, key: key) } }
                    .disabled(name.isEmpty || key.isEmpty || relay.token == nil)
            } header: { Text("Other Sender") } footer: {
                Text("Verify the public key with the sender. Copy the subscription above and share it privately.")
            }
            Button("Rotate Device Credential") { Task { await relay.refresh(rotate: true) } }
            if relay.token == nil { Text("Waiting for Apple registration. Check notification permissions.") }
        }
        .disabled(relay.busy)
        .navigationTitle("Push Senders")
        .task { await relay.refresh() }
        .alert("Revoke sender?", isPresented: Binding(get: { revoking != nil }, set: { if !$0 { revoking = nil } }),
               presenting: revoking) { grant in
            Button("Revoke " + grant.name, role: .destructive) { Task { await relay.revoke(grant) } }
            Button("Cancel", role: .cancel) {}
        }
        .alert("Replace this endpoint and its keys?", isPresented: Binding(get: { rotating != nil }, set: { if !$0 { rotating = nil } }),
               presenting: rotating) { grant in
            Button("Rotate " + grant.name) { Task { await relay.replace(grant) } }
            Button("Cancel", role: .cancel) {}
        }
    }
}
#endif
