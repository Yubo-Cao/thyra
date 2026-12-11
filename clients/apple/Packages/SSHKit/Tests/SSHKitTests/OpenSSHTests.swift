#if os(macOS)
    import Foundation
    import NIOCore
    import NIOPosix
    import SessionKit
    import XCTest
    @testable import SSHKit

    private func runTool(_ path: String, _ args: [String]) throws {
        let process = Process()
        process.executableURL = URL(filePath: path)
        process.arguments = args
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        try process.run()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else {
            throw SSHError.requestFailed("\(path) exited \(process.terminationStatus)")
        }
    }

    final class OpenSSHTests: XCTestCase {
        func testOpenSSHPrivateKeyImport() async throws {
            guard FileManager.default.isExecutableFile(atPath: "/usr/bin/ssh-keygen") else {
                throw XCTSkip("ssh-keygen unavailable")
            }
            let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: folder) }
            let keys = KeyStore(storage: MemorySecrets())
            for (type, pass) in [
                ("rsa", "fixture"), ("ecdsa", "fixture"), ("ed25519", "fixture"), ("ed25519", ""), ("ecdsa", ""),
            ] {
                let path = folder.appending(path: UUID().uuidString)
                try runTool(
                    "/usr/bin/ssh-keygen", ["-q", "-t", type, "-a", "2", "-N", pass, "-C", "test", "-f", path.path])
                let text = try String(contentsOf: path, encoding: .utf8)
                if !pass.isEmpty {
                    XCTAssertThrowsError(try OpenSSHIdentity.decode(text, passphrase: "incorrect"))
                    XCTAssertThrowsError(try OpenSSHIdentity.decode(text, passphrase: nil))
                }
                let id = try await keys.importOpenSSH(text, passphrase: pass)
                let actual = try await keys.authorizedKey(id: id, comment: "test")
                let expected = try String(contentsOf: path.appendingPathExtension("pub"), encoding: .utf8)
                XCTAssertEqual(actual + "\n", expected)
                if type == "rsa" {
                    let hosts = KnownHosts(fileURL: folder.appending(path: "hosts.json"))
                    let count = try await hosts.importOpenSSH("rsa-fixture " + actual)
                    XCTAssertEqual(count, 1)
                }
            }
        }

        func testPTYJumpSFTPAndForward() async throws {
            guard FileManager.default.isExecutableFile(atPath: "/usr/sbin/sshd") else {
                throw XCTSkip("OpenSSH server unavailable")
            }
            let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            addTeardownBlock { try FileManager.default.removeItem(at: folder) }
            let keys = KeyStore(storage: MemorySecrets())
            let id = try await keys.generateEd25519()
            let p256 = try await keys.generateP256()
            let rsaPath = folder.appending(path: "rsa")
            try runTool("/usr/bin/ssh-keygen", ["-q", "-t", "rsa", "-b", "2048", "-f", rsaPath.path, "-N", ""])
            let rsa = try await keys.importOpenSSH(String(contentsOf: rsaPath, encoding: .utf8))
            let authorized = folder.appending(path: "authorized_keys")
            var lines: [String] = []
            for keyID in [id, p256, rsa] { lines.append(try await keys.authorizedKey(id: keyID)) }
            try lines.joined(separator: "\n").write(to: authorized, atomically: true, encoding: .utf8)
            let hostKey = folder.appending(path: "host")
            try runTool("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-f", hostKey.path, "-N", ""])
            let waiting = try await ServerBootstrap(group: MultiThreadedEventLoopGroup.singleton).bind(
                host: "127.0.0.1", port: 0
            ).get()
            let port = try XCTUnwrap(waiting.localAddress?.port)
            try await waiting.close()
            let config = folder.appending(path: "sshd_config")
            try """
            ListenAddress 127.0.0.1
            ListenAddress ::1
            Port \(port)
            HostKey "\(hostKey.path)"
            AuthorizedKeysFile "\(authorized.path)"
            PidFile "\(folder.path)/pid"
            AllowUsers \(NSUserName())
            AuthenticationMethods publickey keyboard-interactive
            LogLevel DEBUG2
            PubkeyAcceptedAlgorithms +ssh-rsa
            PasswordAuthentication no
            KbdInteractiveAuthentication yes
            UsePAM no
            StrictModes no
            PermitUserRC no
            AcceptEnv COLORTERM SSHKIT_TEST
            Subsystem sftp internal-sftp

            """.write(to: config, atomically: true, encoding: .utf8)
            let sshd = Process()
            let loop = MultiThreadedEventLoopGroup.singleton.next()
            let exited = loop.makePromise(of: Void.self)
            sshd.terminationHandler = { _ in exited.succeed(()) }
            sshd.executableURL = URL(filePath: "/usr/sbin/sshd")
            sshd.arguments = ["-D", "-e", "-f", config.path]
            let log = folder.appending(path: "sshd.log")
            try Data().write(to: log)
            sshd.standardError = try FileHandle(forWritingTo: log)
            sshd.standardInput = FileHandle.nullDevice
            do { try sshd.run() } catch {
                exited.fail(error)
                throw error
            }
            addTeardownBlock {
                if sshd.isRunning { sshd.terminate() }
                let timeout = loop.scheduleTask(in: .seconds(5)) {
                    if kill(sshd.processIdentifier, 0) == -1 && errno == ESRCH {
                        exited.succeed(())
                    } else {
                        exited.fail(SSHError.timeout("Fixture sshd shutdown"))
                    }
                }
                defer { timeout.cancel() }
                try await exited.futureResult.get()
            }
            let deadline = ContinuousClock.now + .seconds(8)
            while sshd.isRunning, ContinuousClock.now < deadline {
                if (try? String(contentsOf: log, encoding: .utf8).contains("Server listening")) == true { break }
                try await Task.sleep(for: .milliseconds(40))
            }
            guard sshd.isRunning else {
                XCTFail(try String(contentsOf: log, encoding: .utf8))
                return
            }
            let jump = SSHHostProfile(
                name: "jump", host: "localhost", port: port, user: NSUserName(), auth: .key(id: id))
            let host = SSHHostProfile(
                name: "target", host: "[::1]", port: port, user: NSUserName(), auth: .automatic,
                startupCommand: "exit 99", jumpHostID: jump.id, environment: ["SSHKIT_TEST": "value"])
            let serviceReservation = try await ServerBootstrap(group: MultiThreadedEventLoopGroup.singleton).bind(
                host: "127.0.0.1", port: 0
            ).get()
            let servicePort = try XCTUnwrap(serviceReservation.localAddress?.port)
            try await serviceReservation.close()
            var service = jump
            service.id = UUID()
            service.vscodeCommand = """
                exec /usr/bin/python3 -c 'from http.server import HTTPServer,SimpleHTTPRequestHandler; s=HTTPServer(("127.0.0.1",\(servicePort)),SimpleHTTPRequestHandler); s.timeout=30; s.handle_request()'
                """
            var broken = jump
            broken.id = UUID()
            broken.vscodeCommand = "printf '%s\\n' 'fixture launch failure' >&2"
            let extra = [p256, rsa].map { keyID in
                SSHHostProfile(name: "key test", host: jump.host, port: port, user: jump.user, auth: .key(id: keyID))
            }
            let interactive = SSHHostProfile(name: "interactive", host: "127.0.0.1", port: port, user: NSUserName())
            let source = TestSource([jump, host, service, broken, interactive] + extra)
            let known = KnownHosts(fileURL: folder.appending(path: "known.json"))
            do {
                // With UsePAM off, macOS sshd offers the method but has no challenge backend.
                // An OpenSSH build with another backend can issue a prompt, which TestSource cancels.
                do {
                    let connection = try await SSHConnection.connect(profileID: interactive.id, source: source,
                        keys: KeyStore(storage: MemorySecrets()), knownHosts: known)
                    await connection.close()
                    XCTFail("Fixture accepted a login without credentials")
                } catch SSHError.authenticationFailed {} catch is CancellationError {}
                let transcript = try String(contentsOf: log, encoding: .utf8)
                XCTAssertTrue(transcript.contains("method keyboard-interactive"), "Expected an OpenSSH interactive offer")

                for profile in extra {
                    let ssh = try await SSHConnection.connect(
                        profileID: profile.id, source: source, keys: keys, knownHosts: known)
                    await ssh.close()
                }
                let transport = try await SSHConnection.connect(
                    profileID: host.id, source: source, keys: keys, knownHosts: known)
                let ref = folder.appending(path: "source")
                let remote = folder.appending(path: "remote name")
                let out = folder.appending(path: "destination")
                let payload = Data((0..<104729).map { UInt8(truncatingIfNeeded: $0) })
                try payload.write(to: ref)
                try await transport.sftp.upload(from: ref, to: remote.path)
                let size = try await transport.sftp.stat(remote.path).size
                XCTAssertEqual(size, UInt64(payload.count))
                let listed = try await transport.sftp.listDirectory(folder.path)
                XCTAssertTrue(listed.contains { $0.name == "remote name" })
                try await transport.sftp.download(remote.path, to: out)
                XCTAssertEqual(try Data(contentsOf: out), payload)
                await transport.close()

                let descriptor = SessionDescriptor(
                    kind: .ssh, profileID: host.id,
                    target:
                        "test -t 0 && printf '%s/%s/%s ' \"$TERM\" \"$COLORTERM\" \"$SSHKIT_TEST\"; stty size; read x; stty size; exit 7",
                    title: "test")
                let session = SSHShellSession(descriptor: descriptor, source: source, keys: keys, knownHosts: known)
                try await session.start(size: .init(columns: 93, rows: 27))
                var output = Data()
                var responded = false
                var status: Int32?
                let timer = Task {
                    try await Task.sleep(for: .seconds(10))
                    await session.close()
                }
                defer { timer.cancel() }
                for await event in session.events {
                    if case .output(let data) = event {
                        output.append(data)
                        if !responded, String(decoding: output, as: UTF8.self).contains("27 93") {
                            responded = true
                            await session.resize(.init(columns: 100, rows: 40))
                            await session.send(Data("ok\n".utf8))
                        }
                    }
                    if case .exited(let code, _) = event { status = code }
                }
                let text = String(decoding: output, as: UTF8.self)
                XCTAssertTrue(text.contains("xterm-256color/truecolor/value 27 93"), text)
                XCTAssertTrue(text.contains("40 100"), text)
                XCTAssertEqual(status, 7)

                let next = try await session.reconnect(size: .default)
                XCTAssertNotEqual(next.id, session.id)
                await next.send(Data("again\n".utf8))
                var nextStatus: Int32?
                let deadline = Task {
                    try await Task.sleep(for: .seconds(10))
                    await next.close()
                }
                defer { deadline.cancel() }
                for await event in next.events {
                    if case .exited(let code, _) = event { nextStatus = code }
                }
                XCTAssertEqual(nextStatus, 7)

                let forwards = SSHTunnels(source: source, keys: keys, knownHosts: known)
                let echo = try await eofEchoServer()
                defer { echo.close(promise: nil) }
                let remotePort = try XCTUnwrap(echo.localAddress?.port)
                let localPort = try await forwards.start(
                    .init(localPort: 0, remotePort: remotePort), profileID: jump.id)
                try await withThrowingTaskGroup(of: Data.self) { group in
                    for _ in 0..<3 { group.addTask { try await halfClose(port: localPort, data: payload) } }
                    for try await response in group { XCTAssertEqual(response, payload) }
                }
                let active = await forwards.activeForwards()
                XCTAssertEqual(active.map(\.forward.localPort), [localPort])
                await forwards.stop(localPort: localPort)
                let final = await forwards.activeForwards()
                XCTAssertTrue(final.isEmpty)

                let launchLog = folder.appending(path: "launch log").path
                let url = try await forwards.openVSCode(
                    profileID: service.id, remotePort: servicePort,
                    timeout: .seconds(20), logPath: launchLog)
                XCTAssertEqual(url.host, "127.0.0.1")
                await forwards.stop(localPort: try XCTUnwrap(url.port))
                do {
                    _ = try await forwards.openVSCode(
                        profileID: broken.id, remotePort: servicePort,
                        timeout: .milliseconds(800), logPath: launchLog)
                    XCTFail("Expected HTTP timeout")
                } catch SSHError.timeout(let message) {
                    XCTAssertTrue(message.contains("fixture launch failure"), message)
                }
            } catch {
                XCTFail("\(error)\n\(try String(contentsOf: log, encoding: .utf8))")
            }
        }
    }
#endif
