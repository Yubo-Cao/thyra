import Foundation
import SwiftUI
import ThyraKit

/// The terminal stays mounted while focus moves between its grid and this
/// native field. Neither a keystroke nor a preview update sends terminal input.
struct AgentPromptComposer: View {
    @Bindable var tab: OpenTerminal
    @FocusState private var focused: Bool
    @State private var preview = false
    @Environment(\.verticalSizeClass) private var height

    var body: some View {
        VStack(spacing: 6) {
            if tab.outbox.pendingCount > 0 {
                OutboxStrip(tab: tab) { focused = true }
            }
            if tab.isComposerVisible {
                if preview && !tab.composerDraft.isEmpty {
                    ScrollView {
                        MarkdownView(tab.composerDraft, selectable: false)
                            .equatable()
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                    }
                    .frame(maxHeight: height == .compact ? 72 : 176)
                    .background(.regularMaterial, in: .rect(cornerRadius: 16))
                    .accessibilityIdentifier("composer.preview")
                }
                inputBar
                    .onAppear { if tab.composerOpen == true { focused = true } }
                    .onDisappear { tab.composerEditing = false }
            }
        }
        .padding(.horizontal, 8)
        .padding(.bottom, tab.isComposerVisible || tab.outbox.pendingCount > 0 ? 6 : 0)
        .onChange(of: focused) { tab.composerEditing = focused }
    }

    private var inputBar: some View {
        HStack(alignment: .bottom, spacing: 2) {
            Button {
                tab.composerOpen = false
                focused = false
            } label: {
                Label("Close Composer", systemImage: "chevron.down")
                    .frame(width: 34, height: 42).contentShape(Rectangle())
            }
            Button {
                preview.toggle()
            } label: {
                Label(preview ? "Hide Markdown Preview" : "Preview Markdown", systemImage: "doc.richtext")
                    .frame(width: 36, height: 42).contentShape(Rectangle())
                    .foregroundStyle(preview ? Color.terminalAccent : .secondary)
            }
            .accessibilityIdentifier("composer.togglePreview")
            TextField("Prompt", text: $tab.composerDraft, axis: .vertical)
                .lineLimit(1...5).textFieldStyle(.plain)
                .padding(.horizontal, 6).padding(.vertical, 10)
                .focused($focused).accessibilityIdentifier("composer.input")
            if tab.session.backend is ThyraSession {
                VoiceButton(tab: tab).frame(width: 36, height: 42)
                    .accessibilityIdentifier("composer.microphone")
            }
            Button {
                tab.submitDraft()
                focused = true
            } label: {
                Label("Send Prompt", systemImage: "arrow.up")
                    .font(.headline).frame(width: 36, height: 36)
                    .foregroundStyle(.white).background(Color.terminalAccent, in: Circle())
            }
            .keyboardShortcut(.return, modifiers: .command)
            .disabled(tab.composerDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .padding(3).accessibilityIdentifier("composer.send")
        }
        .buttonStyle(.plain).labelStyle(.iconOnly)
        .padding(4).glassEffect(.regular, in: .rect(cornerRadius: 25))
    }
}

struct ComposerLauncher: View {
    let tab: OpenTerminal

    var body: some View {
        if !tab.ended, tab.composerMode != .off, !tab.isComposerVisible,
           tab.composerMode == .manual || tab.promptAvailable || !tab.composerDraft.isEmpty {
            Button("Compose", systemImage: "square.and.pencil") { tab.composerOpen = true }
                .font(.subheadline.weight(.medium)).buttonStyle(.glass)
                .padding(8).accessibilityIdentifier("composer.open")
        }
    }
}

private struct OutboxStrip: View {
    let tab: OpenTerminal
    let focus: () -> Void

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(tab.outbox.entries, id: \.id) { entry in
                    if entry.state != .delivered {
                        HStack(spacing: 3) {
                            status(entry)
                            Text(entry.text).lineLimit(1).frame(maxWidth: 95, alignment: .leading)
                                .foregroundStyle(.secondary)
                                .padding(.leading, 5)
                            if case .failed = entry.state {
                                Button("Retry", systemImage: "arrow.clockwise") { tab.outbox.retry(entry.id) }
                                    .accessibilityLabel("Retry")
                            }
                            editButton(entry)
                            Button("Cancel", systemImage: "xmark", role: .destructive) {
                                tab.outbox.cancel(entry.id)
                            }.accessibilityLabel("Cancel")
                        }
                        .padding(.horizontal, 12).frame(minHeight: 38)
                        .background(.regularMaterial, in: Capsule())
                    }
                }
            }
            .font(.caption.weight(.medium))
            .buttonStyle(.borderless).labelStyle(OutboxIcon())
        }
        .fixedSize(horizontal: false, vertical: true)
        .scrollIndicators(.hidden)
        .accessibilityIdentifier("composer.outbox")
    }

    private struct OutboxIcon: LabelStyle {
        func makeBody(configuration: Configuration) -> some View {
            configuration.icon.font(.subheadline).frame(width: 34, height: 38).contentShape(Rectangle())
        }
    }

    @ViewBuilder private func editButton(_ entry: OutboxEntry) -> some View {
        switch entry.state {
        case .queued, .failed:
            if tab.composerMode != .off && !tab.ended {
                Button("Edit", systemImage: "pencil") {
                    guard let text = tab.outbox.takeForEdit(entry.id) else { return }
                    if !tab.composerDraft.isEmpty { tab.composerDraft += "\n" }
                    tab.composerDraft += text
                    tab.composerOpen = true
                    focus()
                }.accessibilityLabel("Edit")
            } else {
                MarkdownCopyButton(text: entry.text).accessibilityLabel("Copy")
            }
        case .sending, .delivered:
            EmptyView()
        }
    }

    @ViewBuilder private func status(_ entry: OutboxEntry) -> some View {
        switch entry.state {
        case .queued:
            Text("Queued")
        case .sending(let start):
            TimelineView(.periodic(from: start, by: 0.1)) { context in
                Text("Sending \(max(0, context.date.timeIntervalSince(start)), specifier: "%.1f")s")
                    .monospacedDigit()
            }
        case .failed(let reason):
            Text("Failed").foregroundStyle(.red).accessibilityValue(reason).help(reason)
        case .delivered:
            EmptyView()
        }
    }
}
