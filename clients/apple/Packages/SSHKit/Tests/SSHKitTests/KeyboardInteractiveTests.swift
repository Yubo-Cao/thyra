import Foundation
import NIOCore
import NIOPosix
import SessionKit
import XCTest

@preconcurrency @testable import NIOSSH
@testable import SSHKit

private struct UnusedHostVerifier: NIOSSHClientServerAuthenticationDelegate {
    func validateHostKey(hostKey: NIOSSHPublicKey, validationCompletePromise: EventLoopPromise<Void>) {
        validationCompletePromise.fail(SSHError.hostKeyRejected)
    }
}

private actor ScriptedPrompts: SSHProfileSource {
    let host: SSHHostProfile
    private var answers: ArraySlice<String?>
    private(set) var prompts: [SSHPrompt] = []

    init(_ host: SSHHostProfile, answers: [String?]) {
        self.host = host
        self.answers = answers[...]
    }

    func profile(id: UUID) -> SSHHostProfile? { id == host.id ? host : nil }
    func confirmHostKey(_ request: HostKeyConfirmation) -> Bool { false }
    func prompt(_ request: SSHPrompt) -> String? {
        prompts.append(request)
        return answers.popFirst() ?? nil
    }
}

final class KeyboardInteractiveTests: XCTestCase {
    // Assemble the peer's payloads independently of NIOSSH's SSH string and message encoders.
    private func string(_ text: String) -> [UInt8] {
        let bytes = Array(text.utf8)
        precondition(bytes.count < 256)
        return [0, 0, 0, UInt8(bytes.count)] + bytes
    }

    private func info(_ name: String, _ instruction: String, _ prompts: [(String, Bool)]) -> [UInt8] {
        var bytes = [UInt8(60)] + string(name) + string(instruction) + string("en")
        bytes += [0, 0, 0, UInt8(prompts.count)]
        for (text, echo) in prompts { bytes += string(text) + [echo ? 1 : 0] }
        return bytes
    }

    private func encoded(_ message: SSHMessage) -> [UInt8] {
        var bytes = ByteBuffer()
        let count = bytes.writeSSHMessage(message)
        XCTAssertEqual(count, bytes.readableBytes)
        return Array(bytes.readableBytesView)
    }

    func testChallengeCodecAndMethodSpecificMessage60() throws {
        let bytes = info("Duo", "One\nTwo", [("M\u{e9}thode?", true), ("Code?", false)])
        var payload = ByteBuffer(bytes: bytes)
        guard case .userAuthInfoRequest(let challenge) = try payload.readSSHMessage(keyboardInteractive: true) else {
            return XCTFail("Expected INFO_REQUEST")
        }
        XCTAssertEqual(payload.readableBytes, 0)
        XCTAssertEqual(challenge.languageTag, "en")
        XCTAssertEqual(challenge.prompts.map(\.echo), [true, false])
        XCTAssertEqual(encoded(.userAuthInfoRequest(challenge)), bytes)
        var publicKeyContext = ByteBuffer(bytes: bytes)
        XCTAssertThrowsError(try publicKeyContext.readSSHMessage())

        for end in bytes.indices {
            var truncated = ByteBuffer(bytes: bytes[..<end])
            XCTAssertNil(try truncated.readSSHMessage(keyboardInteractive: true))
            XCTAssertEqual(truncated.readerIndex, 0)
        }
        var impossible = ByteBuffer(bytes: [60] + string("") + string("") + string("") + [255, 255, 255, 255])
        XCTAssertNil(try impossible.readSSHMessage(keyboardInteractive: true))
        var invalid = ByteBuffer(bytes: info("", "", [("", true)]))
        XCTAssertNil(try invalid.readSSHMessage(keyboardInteractive: true))

        let request = SSHMessage.userAuthRequest(
            .init(
                username: "u", service: "ssh-connection",
                method: .keyboardInteractive(languageTag: "", submethods: "")))
        var expected = [UInt8(50)] + string("u") + string("ssh-connection")
        expected += string("keyboard-interactive") + string("") + string("")
        XCTAssertEqual(encoded(request), expected)
        var wire = ByteBuffer(bytes: expected)
        XCTAssertEqual(try wire.readSSHMessage(), request)
        let response = SSHMessage.userAuthInfoResponse(.init(answers: ["", "s\u{e9}cret"]))
        XCTAssertEqual(encoded(response), [61, 0, 0, 0, 2] + string("") + string("s\u{e9}cret"))
        XCTAssertFalse(String(describing: response).contains("s\u{e9}cret"))
    }

    func testPasswordAndDuoTranscript() async throws {
        let profile = SSHHostProfile(name: "fixture", host: "localhost", user: "u")
        let source = ScriptedPrompts(profile, answers: ["pass", "push", ""])
        let credentials = SSHCredentials(profile, KeyStore(storage: MemorySecrets()), source)
        let config = SSHClientConfiguration(userAuthDelegate: credentials, serverAuthDelegate: UnusedHostVerifier())
        var client = UserAuthenticationStateMachine(
            role: .client(config),
            loop: MultiThreadedEventLoopGroup.singleton.next(), sessionID: ByteBuffer())
        client.sendServiceRequest(try XCTUnwrap(client.beginAuthentication()))
        let probe = try await client.receiveServiceAccept(.init(service: "ssh-userauth"))?.get()
        client.sendUserAuthRequest(try XCTUnwrap(probe))
        let methods = SSHMessage.UserAuthFailureMessage(
            authentications: ["keyboard-interactive", "password"],
            partialSuccess: false)
        let offer = try await client.receiveUserAuthFailure(methods)?.get()
        client.sendUserAuthRequest(try XCTUnwrap(offer))
        XCTAssertTrue(client.isKeyboardInteractive)

        let challenges = [
            info("Login", "", [("Password:", false)]),
            info("Duo", "Choose\na method", [("Method:", true), ("Passcode (optional):", false)]),
            info("", "Approve the push on your phone.", []),
        ]
        let replies = [
            [61, 0, 0, 0, 1] + string("pass"),
            [61, 0, 0, 0, 2] + string("push") + string(""),
            [61, 0, 0, 0, 0],
        ]
        for (packet, expected) in zip(challenges, replies) {
            var wire = ByteBuffer(bytes: packet)
            guard
                case .userAuthInfoRequest(let challenge) = try wire.readSSHMessage(
                    keyboardInteractive: client.isKeyboardInteractive)
            else { return XCTFail("Expected a challenge") }
            let answers = try await client.receiveUserAuthInfoRequest(challenge).get()
            XCTAssertThrowsError(try client.receiveUserAuthInfoRequest(challenge))
            XCTAssertThrowsError(try client.receiveUserAuthSuccess())
            XCTAssertThrowsError(try client.receiveUserAuthFailure(methods))
            try client.sendUserAuthInfoResponse()
            XCTAssertEqual(encoded(.userAuthInfoResponse(.init(answers: answers))), expected)
        }
        try client.receiveUserAuthSuccess()
        XCTAssertFalse(client.isKeyboardInteractive)
        XCTAssertThrowsError(try client.sendUserAuthInfoResponse())
        let prompts = await source.prompts
        XCTAssertEqual(
            prompts,
            [
                .init(profileName: "fixture", message: "Login\nPassword:", isSecret: true),
                .init(profileName: "fixture", message: "Duo\nChoose\na method\nMethod:", isSecret: false),
                .init(profileName: "fixture", message: "Duo\nChoose\na method\nPasscode (optional):", isSecret: true),
            ])
    }

    func testDelegateMustAnswerEveryPrompt() async throws {
        struct MissingAnswers: NIOSSHKeyboardInteractiveDelegate {
            func nextAuthenticationType(
                availableMethods: NIOSSHAvailableUserAuthenticationMethods, partialSuccess: Bool,
                nextChallengePromise: EventLoopPromise<NIOSSHUserAuthenticationOffer?>
            ) {
                nextChallengePromise.succeed(
                    .init(username: "u", serviceName: "ssh-connection", offer: .keyboardInteractive))
            }
            func respond(to challenge: NIOSSHKeyboardInteractiveChallenge, responsePromise: EventLoopPromise<[String]>)
            {
                responsePromise.succeed([])
            }
        }
        let config = SSHClientConfiguration(
            userAuthDelegate: MissingAnswers(), serverAuthDelegate: UnusedHostVerifier())
        var client = UserAuthenticationStateMachine(
            role: .client(config),
            loop: MultiThreadedEventLoopGroup.singleton.next(), sessionID: ByteBuffer())
        client.sendServiceRequest(try XCTUnwrap(client.beginAuthentication()))
        let offer = try await client.receiveServiceAccept(.init(service: "ssh-userauth"))?.get()
        client.sendUserAuthRequest(try XCTUnwrap(offer))
        let challenge = NIOSSHKeyboardInteractiveChallenge(
            name: "", instruction: "", languageTag: "",
            prompts: [.init(text: "Password?", echo: false)])
        do {
            _ = try await client.receiveUserAuthInfoRequest(challenge).get()
            XCTFail("Expected a response count error")
        } catch is NIOSSHError {}
    }

    func testCancelStopsMidRound() async throws {
        let profile = SSHHostProfile(name: "fixture", host: "localhost", user: "u")
        let source = ScriptedPrompts(profile, answers: ["first", nil, "unused"])
        let auth = SSHCredentials(profile, KeyStore(storage: MemorySecrets()), source)
        let promise = MultiThreadedEventLoopGroup.singleton.next().makePromise(of: [String].self)
        var bytes = ByteBuffer(bytes: info("", "", [("One", true), ("Two", false), ("Three", true)]))
        guard case .userAuthInfoRequest(let challenge) = try bytes.readSSHMessage(keyboardInteractive: true) else {
            return XCTFail("Expected a challenge")
        }
        auth.respond(to: challenge, responsePromise: promise)
        do {
            _ = try await promise.futureResult.get()
            XCTFail("Expected login cancellation")
        } catch is CancellationError {}
        let prompts = await source.prompts
        XCTAssertEqual(prompts.map(\.message), ["One", "Two"])
    }
}
