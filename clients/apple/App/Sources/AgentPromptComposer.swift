import SwiftUI
import TerminalKit
import ThyraKit

/// Controller coordinates and the overlay share the same origin. Nothing in
/// this layer contributes to the terminal's proposed size or keyboard guide.
struct AgentPromptComposer: View {
    let tab: OpenTerminal
    let model: AppEnvironment
    @State private var lines = 1
    @State private var preview = false

    var body: some View {
        GeometryReader { geometry in
            let bounds = CGRect(origin: .zero, size: geometry.size)
            let surface = tab.prompt.surface.isEmpty ? bounds : tab.prompt.surface
            let frame = tab.prompt.frame ?? CGRect(x: surface.minX, y: surface.maxY - 40, width: surface.width, height: 40)
            let inputRows = tab.prompt.box.map { $0.inputBottom - $0.inputTop + 1 } ?? 2
            let height = frame.height / CGFloat(inputRows)
            // Cursor can place its prompt on row zero in phone landscape.
            // Grow only into available rows, then let UITextView scroll.
            let above = max(0, frame.minY - surface.minY)
            let extra = min(above, height * CGFloat(max(0, lines - inputRows)))
            let rect = CGRect(x: frame.minX, y: frame.minY - extra, width: frame.width, height: frame.height + extra)
            // Keep the first responder mounted while the keyboard guide
            // moves ahead of the terminal's next painted frame.
            let visible = tab.isComposerVisible && (tab.composerEditing || frame.intersects(surface))
            if visible {
                PromptField(tab: tab, model: model, lineHeight: height, lines: $lines, preview: $preview)
                    .frame(width: rect.width, height: rect.height)
                    .overlay(alignment: .leading) {
                        Rectangle().fill(Color.terminalAccent.opacity(0.7)).frame(width: 1).allowsHitTesting(false)
                    }
                    .position(x: rect.midX, y: rect.midY)
                    .onAppear { Logger.log("composer.show", session: tab.session.id) }
                    .onDisappear {
                        tab.composing = false
                        tab.composerEditing = false
                        Logger.log("composer.hide", session: tab.session.id, reason: tab.hideReason)
                    }
            }
            let bottom = min(surface.maxY, visible ? rect.minY : frame.minY)
            let below = bottom - surface.minY < 48 && surface.maxY - frame.maxY >= 48
            let space = max(0, below ? surface.maxY - frame.maxY : bottom - surface.minY)
            VStack(alignment: .trailing, spacing: 4) {
                if tab.outbox.pendingCount > 0 { OutboxStrip(tab: tab) }
                if visible {
                    if preview && !tab.composerDraft.isEmpty {
                        ScrollView {
                            MarkdownView(tab.composerDraft, selectable: false).equatable()
                                .frame(maxWidth: .infinity, alignment: .leading).padding(12)
                        }
                        .frame(maxHeight: min(176, max(0, space - 48)))
                        .background(.regularMaterial, in: .rect(cornerRadius: 16))
                        .accessibilityIdentifier("composer.preview")
                    }
                    DraftThumbnails(tab: tab)
                    if !tab.composerDraft.isEmpty && (!tab.composerEditing || !tab.composerHasTools) {
                        HStack {
                            Button("Preview Markdown", systemImage: "doc.richtext") { preview.toggle() }
                                .accessibilityIdentifier("composer.togglePreview")
                            Button("Send Prompt", systemImage: "arrow.up.circle.fill") { tab.submitDraft() }
                                .accessibilityIdentifier("composer.send")
                        }.labelStyle(.iconOnly).buttonStyle(.glass)
                    }
                } else if tab.canCompose && !tab.dictatingToPane && frame.intersects(surface)
                            && (tab.prompt.box != nil || tab.composerMode == .manual || !tab.composerDraft.isEmpty) {
                    Button("Compose", systemImage: "square.and.pencil") { tab.compose() }
                        .font(.subheadline.weight(.medium)).buttonStyle(.glass)
                        .accessibilityIdentifier("composer.open")
                }
            }
            .padding(.horizontal, 8).padding(below ? .top : .bottom, 4)
            .frame(width: surface.width, height: space, alignment: below ? .topTrailing : .bottomTrailing)
            .offset(x: surface.minX, y: below ? frame.maxY : surface.minY)
        }
        .clipped()
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { note in
            let duration = note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double ?? 0
            tab.keyboardTransitionUntil = .now + .seconds(duration) + .milliseconds(500)
        }
        .transaction { $0.animation = nil }
    }
}

private struct DraftThumbnails: View {
    let tab: OpenTerminal

    var body: some View {
        let paths = tab.draftSync?.content.visiblePaths ?? []
        HStack {
            ForEach(tab.thumbnails) { item in
                Image(uiImage: item.image).resizable().scaledToFill()
                    .frame(width: 36, height: 36).clipShape(.rect(cornerRadius: 6))
                    .accessibilityLabel("Inserted image")
            }
        }
        .allowsHitTesting(false)
        .task(id: paths) {
            guard let draft = tab.draftSync else { return }
            let visible = Set(paths.map(PaneImage.quote))
            tab.thumbnails.removeAll { !visible.contains($0.path) }
            for path in paths {
                guard !Task.isCancelled else { return }
                let quoted = PaneImage.quote(path)
                guard !tab.thumbnails.contains(where: { $0.path == quoted }),
                      let data = try? await draft.previewImage(path),
                      let thumbnail = await PaneImage.thumbnail(data),
                      !Task.isCancelled, draft === tab.draftSync else { continue }
                tab.thumbnails.append(.init(path: quoted, image: thumbnail))
            }
        }
    }
}

private struct OutboxStrip: View {
    let tab: OpenTerminal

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
            if tab.canCompose {
                Button("Edit", systemImage: "pencil") {
                    guard let text = tab.outbox.takeForEdit(entry.id) else { return }
                    if !tab.composerDraft.isEmpty { tab.composerDraft += "\n" }
                    tab.composerDraft += text
                    tab.compose()
                }.accessibilityLabel("Edit")
            } else {
                MarkdownCopyButton(text: entry.text).accessibilityLabel("Copy")
            }
        case .partial:
            MarkdownCopyButton(text: entry.text).accessibilityLabel("Copy")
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
        case .partial:
            Text("Text inserted. Check terminal.").foregroundStyle(.orange)
        case .failed(let reason):
            Text("Failed").foregroundStyle(.red).accessibilityValue(reason).help(reason)
        case .delivered:
            EmptyView()
        }
    }
}
