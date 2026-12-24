#if DEBUG
    import Foundation
    import SessionKit
    import SwiftUI
    import Synchronization
    import TerminalKit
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
        /// Like a herdr-core pane: SwiftTerm keeps and scrolls a seeded history.
        nonisolated static let localHistory = ProcessInfo.processInfo.arguments.contains("--local-history")
        nonisolated var keepsLocalHistory: Bool { Self.localHistory }
        nonisolated var prefersSemanticKeys: Bool { Self.localHistory }
        /// Older output for the engine to keep, ahead of each fixture's own lines.
        nonisolated static let seededHistory = localHistory ? (1...200).map { "history \($0)" } : []
        var history = seededHistory + ["$ pwd", "~/Documents", "$ ls", "settings.json"]
        var input = ""
        var onExit: (() -> Void)?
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
        let suggestion = UserDefaults.standard.string(forKey: "test.suggestion") ?? ""
        let composerTest = ProcessInfo.processInfo.arguments.contains("--composer-test")
        var lastSize: TerminalSize?
        var submissions: [String] = []
        var failNext = ProcessInfo.processInfo.arguments.contains("--fail-prompt")
        func checkSubmission() throws {
            if failNext {
                failNext = false
                throw ThyraClient.Failure.invalidTerminal
            }
        }
        var inspectorTest = ProcessInfo.processInfo.arguments.contains("--inspector-test")
        /// A full-screen app like Claude Code: a transcript band over a pinned
        /// prompt box, on the alternate screen with mouse reporting. A wheel
        /// scrolls the transcript one line after a simulated round trip.
        nonisolated static let appScroll = ProcessInfo.processInfo.arguments.contains("--app-scroll")
        nonisolated static let slowEcho = ProcessInfo.processInfo.arguments.contains("--slow-echo")
        /// The full-screen app also tracks drags and copies what they cover as
        /// Markdown, as Claude Code does, while a timer keeps repainting it.
        nonisolated static let agentCopy = ProcessInfo.processInfo.arguments.contains("--agent-copy")
        private var clock = 0
        private var press: Int?
        private(set) var drags = 0
        private let wrapPrompt = ProcessInfo.processInfo.arguments.contains("--wrap-prompt")
        static let appDelay = slowEcho ? 1200 : agentCopy ? 200 : 90
        private nonisolated let inputNumber = Mutex(0)
        nonisolated func nextInputSequence() -> Int? {
            guard Self.appScroll && Self.slowEcho else { return nil }
            return inputNumber.withLock {
                $0 += 1
                return $0
            }
        }
        var appTop = agentCopy ? 3000 : 120
        /// The last transcript line; the app stays at the end until scrolled.
        private var bottom = agentCopy ? 3000 : Int.max
        /// The app's memory in MB, as jetsam counts it.
        static var footprint: Int {
            var info = task_vm_info_data_t()
            var count = mach_msg_type_number_t(MemoryLayout.size(ofValue: info) / MemoryLayout<integer_t>.size)
            _ = withUnsafeMutablePointer(to: &info) {
                $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                    task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
                }
            }
            return Int(info.phys_footprint >> 20)
        }
        func start(size: TerminalSize) async throws {
            output.yield(.status(nil))
            if Self.appScroll {
                // A renderer waits for a complete repaint before any delta.
                lastSize = size
                repaint()
                if Self.agentCopy { tick() }
            } else if composerTest { paint(size) }
            else if inspectorTest {
                output.yield(.output(Data("Sources/App.swift:12:5  Guide.pdf\r\n".utf8)))
            } else {
                repaint()
            }
        }
        func repaint() {
            output.yield(.reset)
            if Self.appScroll { paintApp(); return }
            output.yield(.output(Data((history.joined(separator: "\r\n") + "\r\n$ " + input).utf8)))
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
        func resize(_ size: TerminalSize) async {
            if Self.appScroll {
                // A renderer waits for a complete repaint before any delta.
                lastSize = size
                repaint()
            } else if composerTest { paint(size) }
        }

        private var lastRedraw: Task<Void, Never>?
        /// Claude Code's label over the last line. It comes a moment after the scroll.
        private static let labels = ProcessInfo.processInfo.arguments.contains("--float-label")
        private var labelled = false

        func scroll(lines: Int, target: TerminalScrollTarget) async {
            guard Self.appScroll, lines != 0 else { return }
            var remaining = lines.magnitude
            while remaining > 0 {
                let count = min(remaining, 8)
                remaining -= count
                let due = ContinuousClock.now + .milliseconds(Self.appDelay)
                lastRedraw = Task { [weak self, lastRedraw] in
                    await lastRedraw?.value
                    try? await ContinuousClock().sleep(until: due)
                    guard let self else { return }
                    appTop = min(bottom, max(0, appTop - lines.signum() * Int(min(count, 6))))
                    paintApp()
                    if count > 6 {
                        try? await ContinuousClock().sleep(until: due + .milliseconds(2))
                        appTop = min(bottom, max(0, appTop - lines.signum() * Int(count - 6)))
                        paintApp()
                    }
                }
            }
        }

        private func tick() {
            Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(150))
                    guard let self else { return }
                    clock += 1
                    labelled = Self.labels && appTop < bottom
                    paintApp()
                }
            }
        }

        private func transcript(_ n: Int) -> String {
            guard Self.agentCopy else {
                return n % 4 == 3 ? "" : n % 2 == 0 ? "\u{1b}[1m\u{25cf} line \(n)\u{1b}[0m" : "  line \(n) of the transcript"
            }
            return switch n % 4 {
            case 0: "\u{1b}[1m\u{25cf} \u{4fee}\u{590d} scroll \u{7b2c} \(n) \u{6b21}\u{8fd0}\u{884c}\u{ff0c}tests pass\u{1b}[0m"
            case 1: "  \u{4ee3}\u{7406}\u{5148}\u{8bfb} files \u{518d}\u{8fd0}\u{884c} tests\u{ff0c}\u{7136}\u{540e}\u{56de}\u{7b54}\u{3002}"
            case 2: "  The agent reads \u{6587}\u{4ef6} and runs \u{6d4b}\u{8bd5}."
            default: "  https://example.com/guide/\(n)"
            }
        }

        /// A drag's reports, whole in one sequence each: press, motion, release.
        private func mouse(_ report: String) {
            let fields = report.dropFirst(3).dropLast().split(separator: ";").compactMap { Int($0) }
            guard fields.count == 3 else { return }
            let row = fields[2] - 1
            if report.last == "M" {
                if fields[0] == 0 { press = row }
                return
            }
            guard let start = press, start != row else { press = nil; return }
            press = nil
            drags += 1
            let text = (min(start, row)...max(start, row)).map {
                transcript(appTop + $0).replacing("\u{1b}[1m", with: "**").replacing("\u{1b}[0m", with: "**")
            }.joined(separator: "\n")
            Task {
                try? await Task.sleep(for: .milliseconds(Self.appDelay * 3))
                output.yield(.output(Data("\u{1b}]52;c;\(Data(text.utf8).base64EncodedString())\u{7}".utf8)))
            }
        }

        private func paintApp() {
            let size = lastSize ?? .default
            // The wrap fixture types one long ASCII word, then a hard break.
            let columns = max(1, size.columns - 4)
            let seed = wrapPrompt ? String(repeating: "x", count: columns) : ""
            var lines = [""]
            for ch in seed + input {
                if ch == "\n" { lines.append(""); continue }
                if lines[lines.count - 1].count == columns { lines.append("") }
                lines[lines.count - 1].append(ch)
            }
            let band = max(4, size.rows - 3 - lines.count)
            let width = max(8, size.columns - 1)
            var screen = "\u{1b}[?1049h\u{1b}[?\(Self.agentCopy ? 1002 : 1000)h\u{1b}[?1006h\u{1b}[?25l"
            for row in 0..<band {
                screen += "\u{1b}[\(row + 1);1H\u{1b}[2K" + transcript(appTop + row)
            }
            if labelled && appTop < bottom {
                screen += "\u{1b}[\(band);\(max(1, width / 2 - 8))H\u{1b}[7m Jump to bottom (ctrl+end) \u{2193} \u{1b}[0m"
            }
            let rule = String(repeating: "\u{2500}", count: width)
            screen += "\u{1b}[\(band + 1);1H\u{1b}[2K" + rule
            screen += "\u{1b}[\(band + lines.count + 2);1H\u{1b}[2K" + rule
            screen += "\u{1b}[\(band + lines.count + 3);1H\u{1b}[2K  ? for shortcuts" + (Self.agentCopy ? "  \(clock)" : "")
            for (i, line) in lines.enumerated() {
                screen += "\u{1b}[\(band + 2 + i);1H\u{1b}[2K" + (i == 0 ? "\u{276f}\u{a0}" : "  ") + line
            }
            // Leave the hidden terminal cursor on Claude's inverse space.
            screen += "\u{1b}[7m \u{1b}[0m\u{1b}[D"
            output.yield(.output(Data(screen.utf8)))
        }

        private func paint(_ size: TerminalSize) {
            lastSize = size
            let rule = String(repeating: "\u{2500}", count: size.columns - 1)
            let row = max(3, size.rows - 4)
            // As Claude draws it: the cursor over the first letter, the rest dim.
            let shown = input.isEmpty && !suggestion.isEmpty
                ? "\u{1b}[7m\(suggestion.prefix(1))\u{1b}[0;2m\(suggestion.dropFirst())\u{1b}[0m" : input
            let screen = "\u{1b}[2J\u{1b}[\(row - 1);1H" + rule + "\r\n\u{276f} " + shown + "\r\n" + rule + "\u{1b}[\(row);3H"
            output.yield(.output(Data(screen.utf8)))
        }
        func send(_ data: Data) async {
            await send(data, seq: nextInputSequence())
        }
        func send(key: TerminalKey, seq: Int?) async {
            if Self.appScroll, key.key == "Enter", key.modifiers == .shift || key.modifiers == .option {
                await send(Data([10]), seq: seq)
            } else {
                await send(Data(KeyEncoder.xterm(key).utf8), seq: seq)
            }
        }
        func send(_ data: Data, seq: Int?) async {
            let text = String(decoding: data, as: UTF8.self)
            if Self.appScroll {
                if Self.agentCopy, text.hasPrefix("\u{1b}[<") { mouse(text) }
                guard !text.hasPrefix("\u{1b}") else { return }
                // Uneven replies can bunch up but never overtake an earlier edit.
                let jitter = seq.map { [0, 1200, 120, 380][($0 - 1) % 4] } ?? 0
                let due = ContinuousClock.now + .milliseconds(Self.appDelay + jitter)
                lastRedraw = Task { [weak self, lastRedraw] in
                    await lastRedraw?.value
                    try? await ContinuousClock().sleep(until: due)
                    guard let self else { return }
                    if Self.slowEcho {
                        // Erase the prompt before the redraw that restores the inverse cursor.
                        let row = max(4, (lastSize ?? .default).rows - 4) + 2
                        output.yield(.output(Data("\u{1b}[\(row);1H\u{1b}[2K".utf8)))
                        try? await Task.sleep(for: .milliseconds(65))
                    }
                    for ch in text {
                        if ch == "\r" { input = "" }
                        else if ch == "\u{7f}" || ch == "\u{8}" { _ = input.popLast() }
                        else { input.append(ch) }
                    }
                    paintApp()
                    if let seq { output.yield(.inputEcho(seq)) }
                }
                return
            }
            if composerTest, let lastSize {
                if text == "\t" || text == "\u{1b}[C", input.isEmpty { input = suggestion; paint(lastSize); return }
                if text.hasPrefix("\u{1b}[200~"), text.hasSuffix("\u{1b}[201~\r") {
                    submissions.append(String(text.dropFirst(6).dropLast(7)))
                    input = ""
                } else if text.hasSuffix("\r") {
                    submissions.append(input + text.dropLast())
                    input = ""
                } else if !text.hasPrefix("\u{1b}") { input += text }
                paint(lastSize)
                return
            }
            for ch in text {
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

#if DEBUG
/// Only installed by the explicit UI-test launch argument. Observe the grid
/// negotiated with the backend independently of the SwiftUI overlay's size.
struct ComposerProbe: View {
    let tab: OpenTerminal
    @State private var evidence = ""

    var body: some View {
        let fake = tab.session.backend as? FakeSession
        let size = fake?.lastSize ?? tab.remotePaneSize
        let rect = tab.grid?.gridFrameInWindow ?? .zero
        let frame = [rect.minX, rect.minY, rect.width, rect.height].map { String(Double($0)) }.joined(separator: ",")
        let focus = tab.gridFocused ? "grid" : tab.composerEditing ? "field" : "idle"
        let info = "\(size?.columns ?? 0)x\(size?.rows ?? 0)|\(frame)|\(focus)|\(fake?.submissions.count ?? 0)|\(fake?.input ?? "")|\(tab.promptSuggestion)"
        Button {
            let draft = tab.beginDictation()
            Task { try? await tab.insertTranscript("voice fixture", forDraft: draft) }
        } label: {
            Color.clear.frame(width: 40, height: 36).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("composer.probe")
        .accessibilityLabel("Insert test transcript")
        .accessibilityValue(info + "|" + evidence)
        .task {
            let args = ProcessInfo.processInfo.arguments
            guard args.contains("--composer-live-probe") else { return }
            if args.contains("--composer-test-image") {
                UIPasteboard.general.image = UIGraphicsImageRenderer(size: CGSize(width: 20, height: 20)).image {
                    UIColor.systemBlue.setFill()
                    $0.fill(CGRect(x: 0, y: 0, width: 20, height: 20))
                }
            }
            while !Task.isCancelled {
                let rows = tab.screenSummary?.rows ?? []
                let images = rows.joined().components(separatedBy: ".png").count - 1
                let row = rows.lastIndex { $0.hasPrefix("❯") || $0.hasPrefix("›") || $0.hasPrefix("  →") }
                let inset = row.map { rows[$0].hasPrefix("  →") ? 1 : 0 } ?? 0
                let menu = PromptBoxDetector.screenShowsSelection(rows: rows, belowRow: nil)
                evidence = "row=\(row ?? -1),\(inset)|images=\(images)|menu=\(menu)"
                do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
            }
        }
    }
}
#endif
