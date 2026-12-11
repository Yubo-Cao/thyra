import Foundation
import NIOSSH
import SessionKit
import Testing

@testable import SSHKit

@Test func authenticationOffersFollowServerMethods() async throws {
    let profile = SSHHostProfile(name: "dev", host: "host", user: "user")
    let source = TestSource([profile], password: "prompted")
    let keys = KeyStore(storage: MemorySecrets())
    _ = try await keys.generateEd25519()
    try await keys.setPassword("saved", profileID: profile.id)
    let auth = SSHCredentials(profile, keys, source)
    guard case .none? = try await auth.next(methods: .all)?.offer,
        case .privateKey = try await auth.next(methods: .all)?.offer,
        case .password(let saved) = try await auth.next(methods: .all)?.offer,
        case .password(let asked) = try await auth.next(methods: .password)?.offer
    else {
        Issue.record("Unexpected authentication sequence")
        return
    }
    #expect(saved.password == "saved" && asked.password == "prompted")
    #expect(await source.prompts.map(\.isSecret) == [true])
    await #expect(throws: SSHError.self) { try await auth.next(methods: .password) }
}
