import CryptoKit
import Foundation

public enum WebPushError: Error { case malformed, wrongProfile, unavailable }

public enum WebPush {
    public static func encode(_ bytes: Data) -> String {
        bytes.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    public static func decode(_ value: String) throws -> Data {
        let base = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        guard let bytes = Data(base64Encoded: base + String(repeating: "=", count: (4 - base.utf8.count % 4) % 4)),
              encode(bytes) == value else { throw WebPushError.malformed }
        return bytes
    }

    public static func secret() -> String {
        SymmetricKey(size: .bits256).withUnsafeBytes { encode(Data($0)) }
    }

    // RFC 8291 section 3.4 and RFC 8188. Web Push permits a single final record.
    public static func decrypt(_ ciphertext: String, privateKey: Data, auth: Data) throws -> Data {
        let bytes = try decode(ciphertext)
        guard auth.count == 16, bytes.count >= 103, bytes[20] == 65, bytes[21] == 4,
              bytes[16..<20].reduce(0, { $0 * 256 + Int($1) }) > bytes.count - 86
        else { throw WebPushError.malformed }
        let local = try P256.KeyAgreement.PrivateKey(rawRepresentation: privateKey)
        let peer = try P256.KeyAgreement.PublicKey(x963Representation: bytes[21..<86])
        let shared = try local.sharedSecretFromKeyAgreement(with: peer)
        let info = Data("WebPush: info\0".utf8) + local.publicKey.x963Representation + peer.x963Representation
        let ikm = shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: auth, sharedInfo: info, outputByteCount: 32)
        func derive(_ label: String, _ size: Int) -> SymmetricKey {
            HKDF<SHA256>.deriveKey(inputKeyMaterial: ikm, salt: bytes.prefix(16),
                info: Data("Content-Encoding: \(label)\0".utf8), outputByteCount: size)
        }
        let nonce = try derive("nonce", 12).withUnsafeBytes { try AES.GCM.Nonce(data: Data($0)) }
        let box = try AES.GCM.SealedBox(nonce: nonce, ciphertext: bytes.dropFirst(86).dropLast(16), tag: bytes.suffix(16))
        let plaintext = try AES.GCM.open(box, using: derive("aes128gcm", 16))
        guard let last = plaintext.lastIndex(where: { $0 != 0 }), plaintext[last] == 2 else {
            throw WebPushError.malformed
        }
        return plaintext.prefix(upTo: last)
    }
}

/// The profile binding is local. A copy/paste grant can never select a Thyra connection.
public struct PushGrant: Codable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let applicationServerKey: String
    public let profile: String?
    public let origin: URL?
    private let privateKey: Data
    private let auth: Data

    public init(name: String, applicationServerKey: String, profile: String? = nil, origin: URL? = nil) throws {
        let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !label.isEmpty, label.count <= 80, !label.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains),
              (profile == nil && origin == nil) || (profile != nil && origin?.scheme == "https")
        else { throw WebPushError.malformed }
        _ = try P256.Signing.PublicKey(x963Representation: WebPush.decode(applicationServerKey))
        self.id = WebPush.secret()
        self.name = label
        self.applicationServerKey = applicationServerKey
        self.profile = profile
        self.origin = origin
        self.privateKey = P256.KeyAgreement.PrivateKey().rawRepresentation
        self.auth = SymmetricKey(size: .bits128).withUnsafeBytes { Data($0) }
    }

    public func subscription(relay: String) throws -> ThyraRPC.RelaySubscription {
        let publicKey = try P256.KeyAgreement.PrivateKey(rawRepresentation: privateKey).publicKey
        return .init(endpoint: relay + "/push/" + id,
                     keys: .init(p256dh: WebPush.encode(publicKey.x963Representation), auth: WebPush.encode(auth)))
    }

    public func open(_ ciphertext: String) throws -> PushPresentation {
        try presentation(WebPush.decrypt(ciphertext, privateKey: privateKey, auth: auth))
    }

    func presentation(_ plaintext: Data) throws -> PushPresentation {
        if let profile {
            let push = try JSONDecoder().decode(ThyraRPC.NotificationPush.self, from: plaintext)
            guard push.profile_id == profile, push.badge >= 0, push.badge <= 1_000_000 else {
                throw WebPushError.wrongProfile
            }
            let event = push.notification
            let thread = event?.target.map { $0.connection_id + "/" + $0.pane_id } ?? "messages"
            return .init(sender: name, title: event?.title ?? "", body: event?.body ?? "",
                         thread: id + "/" + thread, category: event?.kind.rawValue ?? "", push: push)
        }
        struct Alert: Decodable { let title: String; let body: String; let thread: String? }
        let alert = try JSONDecoder().decode(Alert.self, from: plaintext)
        return .init(sender: name, title: alert.title, body: alert.body,
                     thread: id + "/" + (alert.thread ?? ""), category: "", push: nil)
    }
}

public struct PushPresentation: Sendable {
    public let sender: String
    public let title: String
    public let body: String
    public let thread: String
    public let category: String
    public let push: ThyraRPC.NotificationPush?
}
