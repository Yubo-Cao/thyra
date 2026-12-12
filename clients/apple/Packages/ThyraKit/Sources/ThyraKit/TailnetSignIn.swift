import CryptoKit
import Foundation
import SessionKit

/// Only this trusted pair can exchange a code. A profile pasted from Files
/// must never be able to choose where to send a tailnet credential.
public enum TailnetSignIn {
    static let publicOrigin = "https://thyra.yubo.fun"
    static let listener = "https://dev.yubo.fun"

    public static func supports(_ origin: URL) -> Bool {
        guard let request = try? ThyraConnection.upgrade(origin: origin, cookie: nil, nonce: "") else { return false }
        return request.value(forHTTPHeaderField: "Origin") == publicOrigin
    }

    public struct Session: Codable, Sendable {
        let cookie: String
        let expires: Date
        var valid: Bool { expires.timeIntervalSinceNow > 30 }
    }

    static func credentials(
        for profile: ThyraServerProfile, source: any ThyraServerSource, refresh: Bool,
        renew: @Sendable () async throws -> Session
    ) async throws -> (session: Session, cached: Bool) {
        guard supports(profile.origin), !profile.usesAuthCookie else { throw Failure.signInRequired }
        if !refresh, let cached = try await source.tailnetSession(for: profile), cached.valid {
            return (cached, true)
        }
        if refresh { try await source.saveTailnetSession(nil, for: profile) }
        let signedIn = try await renew()
        try Task.checkCancellation()
        try await source.saveTailnetSession(signedIn, for: profile)
        return (signedIn, false)
    }

    enum Failure: Error {
        case signInRequired, rejected(Int), invalidReply
    }

    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    static func challenge(_ verifier: String) -> String {
        base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
    }

    typealias Transport = @Sendable (URLRequest) async throws -> (Data, URLResponse)

    static func signIn(using send: Transport) async throws -> Session {
        func post(_ url: URL, _ body: [String: String]) async throws -> (Data, HTTPURLResponse) {
            var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
            request.httpMethod = "POST"
            request.httpShouldHandleCookies = false
            request.setValue(publicOrigin, forHTTPHeaderField: "Origin")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
            let (data, response) = try await send(request)
            guard let http = response as? HTTPURLResponse, http.url == url else { throw Failure.invalidReply }
            guard http.statusCode == 200 else { throw Failure.rejected(http.statusCode) }
            return (data, http)
        }

        let verifier = SymmetricKey(size: .bits256).withUnsafeBytes { base64URL(Data($0)) }
        let (data, issued) = try await post(URL(string: listener + "/auth/tailnet-sso/code")!,
                                            ["code_challenge": challenge(verifier)])
        struct Code: Decodable { let code: String }
        guard issued.value(forHTTPHeaderField: "Access-Control-Allow-Origin") == publicOrigin,
              let code = try? JSONDecoder().decode(Code.self, from: data).code,
              code.utf8.count == 43, code.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") })
        else { throw Failure.invalidReply }
        let url = URL(string: publicOrigin + "/auth/tailnet-sso/redeem")!
        let (reply, redeemed) = try await post(url, ["code": code, "code_verifier": verifier])
        struct Redemption: Decodable { let ok: Bool }
        guard (try? JSONDecoder().decode(Redemption.self, from: reply).ok) == true,
              let header = redeemed.value(forHTTPHeaderField: "Set-Cookie"),
              let cookie = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header], for: url)
                .first(where: { $0.name == "__Host-thyra_session" }),
              cookie.domain == url.host, cookie.path == "/", cookie.isSecure, cookie.isHTTPOnly,
              !cookie.value.isEmpty, let expires = cookie.expiresDate, expires > Date()
        else { throw Failure.invalidReply }
        return Session(cookie: "\(cookie.name)=\(cookie.value)", expires: expires)
    }
}

/// Do not replay a POST body or a manually supplied Cookie on a redirect.
final class BridgeNetworkDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
