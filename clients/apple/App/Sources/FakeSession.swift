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
        func start(size: TerminalSize) async throws { output.yield(.status(nil)) }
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
