import SwiftUI
import ThyraKit

struct ConversationView: View {
    @State private var chat: Conversation
    @State private var draft = ""
    @State private var issue: String?
    @State private var retry = 0
    @State private var busy = false
    @State private var following = true

    init(tree: ThyraWorkspaceModel, pane: String) {
        _chat = State(initialValue: Conversation(tree: tree, pane: pane))
    }

    var body: some View {
        VStack(spacing: 0) {
            if let info = chat.info {
                HStack {
                    AgentMark(brand: .identify(info.kind))
                    Text(info.model ?? info.kind.capitalized)
                    Spacer()
                    Text(info.status.replacingOccurrences(of: "_", with: " ")).foregroundStyle(.secondary)
                    if info.status == "running" {
                        Button("Stop", systemImage: "stop.circle") { perform(.interrupt) }.labelStyle(.iconOnly)
                    }
                }.font(.subheadline).padding(.horizontal)
            } else if issue == nil { ProgressView("Connecting") }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    ForEach(chat.items, id: \.id) { item in
                        ConversationRow(item: item)
                    }
                    ForEach(chat.approvals, id: \.id) { question in
                        GroupBox {
                            VStack(alignment: .leading) {
                                Text(question.title).font(.headline)
                                if let detail = question.detail { Text(detail).textSelection(.enabled) }
                                ForEach(question.options, id: \.id) { option in
                                    Button(option.label) { perform(.approve(question.id, option.id)) }
                                        .buttonStyle(.bordered).disabled(busy)
                                }
                            }
                        }
                    }
                }.padding()
            }
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .defaultScrollAnchor(following ? .bottom : .top, for: .sizeChanges)
            .onScrollGeometryChange(for: Bool.self) {
                $0.visibleRect.maxY >= $0.contentSize.height - 32
            } action: { _, bottom in following = bottom }
            if let message = issue ?? chat.info?.error {
                HStack {
                    Text(message).font(.footnote).foregroundStyle(.secondary)
                    Button("Retry") { retry += 1 }
                }.padding()
            }
            HStack(alignment: .bottom) {
                TextField("Message", text: $draft, axis: .vertical).lineLimit(1...6)
                    .padding(12).background(.quaternary, in: .rect(cornerRadius: 18))
                Button("Send", systemImage: "arrow.up") { perform(.send(draft)) }
                    .labelStyle(.iconOnly).buttonStyle(.glassProminent)
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled(busy || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                              chat.info == nil || chat.info?.status == "exited" || chat.info?.status == "starting")
            }.padding()
        }
        .navigationTitle(chat.info?.kind == "claude" ? "Claude Code" : chat.info?.kind.capitalized ?? "Conversation")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: retry) {
            issue = nil
            do { try await chat.follow() }
            catch { if !Task.isCancelled { issue = error.localizedDescription } }
        }
    }

    private func perform(_ action: Conversation.Action) {
        guard !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                try await chat.perform(action)
                issue = nil
                if case .send(let sent) = action, draft == sent { draft = "" }
            } catch { issue = error.localizedDescription }
        }
    }
}

private struct ConversationRow: View {
    let item: ThyraRPC.ConversationItem
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let text = item.text {
                Text(text).textSelection(.enabled)
                    .foregroundStyle(item.type == "thinking" ? .secondary : .primary)
                    .padding(item.type == "user" ? 12 : 0)
                    .background(item.type == "user" ? Color.terminalAccent.opacity(0.12) : .clear, in: .rect(cornerRadius: 16))
                    .frame(maxWidth: .infinity, alignment: item.type == "user" ? .trailing : .leading)
            } else if let entries = item.entries {
                ForEach(entries.indices, id: \.self) { i in
                    Label(entries[i].text, systemImage: entries[i].status == "done" ? "checkmark.circle" : "circle")
                }
            } else {
                DisclosureGroup(item.title ?? item.type.capitalized) {
                    Text([item.status, item.command, item.output].compactMap { $0 }.joined(separator: "\n"))
                        .font(.footnote.monospaced()).textSelection(.enabled)
                }
            }
        }
    }
}
