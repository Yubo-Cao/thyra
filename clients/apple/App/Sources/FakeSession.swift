#if DEBUG
    import Foundation
    import SessionKit
    import SwiftUI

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
            (events, output) = AsyncStream.makeStream()
        }
        func start(size: TerminalSize) async throws {
            output.yield(.status(nil))
            repaint()
        }
        func repaint() {
            output.yield(.reset)
            output.yield(.output(Data((history.joined(separator: "\r\n") + "\r\n$ " + input).utf8)))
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
