import Foundation
import SessionKit
import Synchronization
import Testing
@testable import ThyraKit

struct TailnetTests {
    @Test func acceptsOnlyTrustedOrigin() {
        #expect(TailnetSignIn.supports(URL(string: "https://thyra.yubo.fun:443/")!))
        for origin in ["https://thyra.yubo.fun.evil.example", "http://thyra.yubo.fun",
                       "https://dev.yubo.fun", "https://thyra.yubo.fun:444", "https://thyra.yubo.fun/path"] {
            #expect(!TailnetSignIn.supports(URL(string: origin)!))
        }
    }

    @Test func usesS256AndKeepsOnlyTheSessionCookie() async throws {
        #expect(TailnetSignIn.challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")
                == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
        let challenge = Mutex<String?>(nil)
        let code = String(repeating: "A", count: 43)
        let session = try await TailnetSignIn.signIn { request in
            #expect(request.httpMethod == "POST")
            #expect(!request.httpShouldHandleCookies)
            #expect(request.value(forHTTPHeaderField: "Cookie") == nil)
            #expect(request.value(forHTTPHeaderField: "Origin") == "https://thyra.yubo.fun")
            #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
            let url = try #require(request.url)
            let body = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
            if url.absoluteString == "https://dev.yubo.fun/auth/tailnet-sso/code" {
                #expect(body.count == 1)
                challenge.withLock { $0 = body["code_challenge"] }
                return (try JSONEncoder().encode(["code": code]), HTTPURLResponse(url: url, statusCode: 200,
                    httpVersion: nil, headerFields: ["Access-Control-Allow-Origin": "https://thyra.yubo.fun"])!)
            }
            #expect(url.absoluteString == "https://thyra.yubo.fun/auth/tailnet-sso/redeem")
            #expect(body["code"] == code)
            let verifier = try #require(body["code_verifier"])
            #expect(verifier.count == 43)
            #expect(TailnetSignIn.challenge(verifier) == challenge.withLock { $0 })
            let header = "__Host-thyra_session=sample; HttpOnly; SameSite=Lax; Path=/; Max-Age=3600; Secure, __Host-thyra_tailnet_device=1; Path=/; Secure"
            return (Data(#"{"ok":true}"#.utf8), HTTPURLResponse(url: url, statusCode: 200,
                httpVersion: nil, headerFields: ["Set-Cookie": header])!)
        }
        #expect(session.cookie == "__Host-thyra_session=sample")
        #expect(session.valid)
        #expect(!TailnetSignIn.Session(cookie: "old", expires: .distantPast).valid)
    }

    @Test(arguments: [403, 200])
    func refusesUnboundCode(status: Int) async {
        await #expect(throws: TailnetSignIn.Failure.self) {
            try await TailnetSignIn.signIn { request in
                #expect(request.url?.host == "dev.yubo.fun")
                let code = String(repeating: "B", count: 43)
                return (try JSONEncoder().encode(["code": code]), HTTPURLResponse(url: request.url!, statusCode: status,
                    httpVersion: nil, headerFields: ["Access-Control-Allow-Origin": "*"])!)
            }
        }
    }
}

private actor SessionVault: ThyraServerSource {
    var saved: TailnetSignIn.Session?
    func server(id: UUID) async -> ThyraServerProfile? { nil }
    func authCookie(serverID: UUID) async -> String? { nil }
    func tailnetSession(for server: ThyraServerProfile) async throws -> TailnetSignIn.Session? { saved }
    func saveTailnetSession(_ session: TailnetSignIn.Session?, for server: ThyraServerProfile) async throws {
        saved = session
    }
}

extension TailnetTests {
    @Test func refreshesExpiredOrRejectedSessionsAndReusesValidOnes() async throws {
        let profile = ThyraServerProfile(name: "Public", origin: URL(string: TailnetSignIn.publicOrigin)!)
        let vault = SessionVault()
        try await vault.saveTailnetSession(.init(cookie: "expired", expires: .distantPast), for: profile)
        let fresh = try await TailnetSignIn.credentials(for: profile, source: vault, refresh: false) {
            .init(cookie: "first", expires: .distantFuture)
        }
        #expect(!fresh.cached)
        let reused = try await TailnetSignIn.credentials(for: profile, source: vault, refresh: false) {
            throw TailnetSignIn.Failure.invalidReply
        }
        #expect(reused.cached && reused.session.cookie == "first")
        let replacement = try await TailnetSignIn.credentials(for: profile, source: vault, refresh: true) {
            #expect(await vault.saved == nil)
            return .init(cookie: "second", expires: .distantFuture)
        }
        #expect(!replacement.cached)
        #expect(await vault.saved?.cookie == "second")
    }
}
