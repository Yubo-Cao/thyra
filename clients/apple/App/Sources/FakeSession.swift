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
        var onExit: (() -> Void)?
        init(_ descriptor: SessionDescriptor) {
            self.descriptor = descriptor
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
        func submit() {
            let command = input
            history.append("$ " + command)
            input = ""
            switch command {
            case "exit" where onExit != nil:
                onExit?()
                output.yield(.exited(code: nil, reason: "terminal_gone"))
                output.finish()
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

    extension AppEnvironment {
        func installExit(on tab: OpenTerminal) {
            guard let session = tab.session.backend as? FakeSession, tab.paneID != nil else { return }
            session.onExit = { [weak tab] in
                guard let tab, let model = tab.owner, let pane = tab.paneID,
                      let id = tab.session.descriptor.profileID, let tree = model.workspaces[id] else { return }
                let workspace = model.destination(for: tab)?.workspace.id
                let updated = tree.workspaces.compactMap { item -> ThyraWorkspaceModel.Workspace? in
                    var row = item
                    row.tabs = item.tabs.compactMap { original in
                        var split = original
                        split.panes.removeAll { $0.paneID == pane }
                        return split.panes.isEmpty ? nil : split
                    }
                    return row.tabs.isEmpty ? nil : row
                }
                tree.replaceSnapshotForTesting(updated)
                tab.closed(.paneClosed(pane: pane, workspace: workspace))
                tab.receive(.exited(code: nil, reason: "terminal_gone"))
            }
        }
    }
#endif
