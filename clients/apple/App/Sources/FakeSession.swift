#if DEBUG
    import Foundation
    import SessionKit
    import SwiftUI
    import ThyraKit

    struct FakeProvider: SessionProvider {
        let kind: SessionDescriptor.Kind
        func makeSession(for descriptor: SessionDescriptor) throws -> any TerminalSession { FakeSession(descriptor) }
    }

    @MainActor @Observable
    final class FakeSession: TerminalSession {
        nonisolated let id = UUID()
        nonisolated let descriptor: SessionDescriptor
        nonisolated let events: AsyncStream<SessionEvent>
        private let output: AsyncStream<SessionEvent>.Continuation
        var history = ["$ pwd", "~/Documents", "$ ls", "settings.json"]
        var input = ""
        init(_ descriptor: SessionDescriptor) {
            self.descriptor = descriptor
            if ProcessInfo.processInfo.arguments.contains("--inspector-test") {
                UIPasteboard.general.image = UIGraphicsImageRenderer(size: CGSize(width: 20, height: 20)).image { context in
                    UIColor.systemBlue.setFill()
                    context.fill(CGRect(x: 0, y: 0, width: 20, height: 20))
                }
            }
            (events, output) = AsyncStream.makeStream()
        }
        var inspectorTest = ProcessInfo.processInfo.arguments.contains("--inspector-test")
        func start(size: TerminalSize) async throws {
            output.yield(.status(nil))
            if inspectorTest {
                output.yield(.output(Data("Sources/App.swift:12:5  Guide.pdf\r\n".utf8)))
            }
        }

        func resolveFile(_ path: String) async -> String? {
            await ThyraSession.resolveFile(path, workspace: "w1", pane: descriptor.target,
                                           admin: !ProcessInfo.processInfo.arguments.contains("--viewer")) { params in
                if let port = ProcessInfo.processInfo.environment["THYRAKIT_RESOLVE_PORT"].flatMap(UInt16.init) {
                    struct Call: Encodable {
                        let method = "file.resolve"
                        let id = "link"
                        let params: ThyraRPC.FileResolveParams
                    }
                    struct Reply: Decodable { let result: ThyraRPC.FileResolveResult }
                    var request = URLRequest(url: URL(string: "https://127.0.0.1:\(port)/resolve")!)
                    request.httpMethod = "POST"
                    request.httpBody = try JSONEncoder().encode(Call(params: params))
                    let (data, _) = try await URLSession.shared.data(for: request)
                    return try JSONDecoder().decode(Reply.self, from: data).result
                }
                guard params.pane_id == "p0", params.workspace_id == "w1", params.scope == nil,
                      let candidate = params.paths.first,
                      let absolute = ["Sources/App.swift": "/Studio/Atlas/Module/Sources/App.swift",
                                      "Guide.pdf": "/Studio/Atlas/Module/Guide.pdf"][candidate]
                else { throw URLError(.badServerResponse) }
                return .init(workspace_id: params.workspace_id, checkout_path: "/Studio/Atlas",
                             files: [.init(absolute_path: absolute, candidate: candidate, path: candidate)])
            }
        }
        func resize(_ size: TerminalSize) async {}
        func send(_ data: Data) async {
            for ch in String(decoding: data, as: UTF8.self) {
                if ch == "\r" || ch == "\n" {
                    submit()
                } else if ch == "\u{7f}" {
                    if !input.isEmpty { input.removeLast() }
                } else {
                    input.append(ch)
                }
            }
        }
        func attachImage(_ params: ThyraRPC.PaneAttachImageParams) throws -> ThyraRPC.PaneAttachImageResult {
            guard params.pane_id == descriptor.target, let bytes = Data(base64Encoded: params.image_base64),
                  UIImage(data: bytes) != nil else { throw URLError(.badServerResponse) }
            history.append("pane.attach_image " + params.pane_id)
            return .init(path: "/tmp/Atlas preview.png")
        }
        func submit() {
            let command = input
            history.append("$ " + command)
            input = ""
            switch command {
            case "": break
            case "pwd": history.append("~/Documents")
            case "ls": history.append("settings.json")
            case "help": history.append("clear  help  ls  pwd")
            case "clear": history.removeAll()
            default: history.append("Command unavailable in preview")
            }
        }
        func close() async {
            output.yield(.exited(code: 0, reason: nil))
            output.finish()
        }
    }
#endif
