import SessionKit
import SwiftUI
import TerminalKit

/// Keep a stable snapshot so live terminal repaints can't move a selection or
/// change the text underneath Copy All. Refresh reads the local grid only.
struct TerminalMarkdownSheet: View {
    let tab: OpenTerminal
    @Environment(\.dismiss) private var dismiss
    @State private var output = ""

    var body: some View {
        NavigationStack {
            ScrollView {
                MarkdownView(output).equatable()
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding()
            }
            .overlay {
                if output.isEmpty {
                    ContentUnavailableView("No Recent Output", systemImage: "text.alignleft")
                }
            }
            .navigationTitle("Terminal Output")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { dismiss() }
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button("Refresh", systemImage: "arrow.clockwise", action: refresh)
                    MarkdownCopyButton(text: output, title: "Copy All")
                }
            }
        }
        .onAppear(perform: refresh)
    }

    private func refresh() {
        #if DEBUG
            if let fake = tab.session.backend as? FakeSession {
                output = PromptBoxDetector.extractRecentOutput(rows: fake.history, aboveBox: nil)
                return
            }
        #endif
        let summary: TerminalScreenSummary?
        if let controller = tab.controller as? TerminalViewController, controller.session === tab.session {
            summary = controller.currentScreenSummary()
        } else {
            summary = tab.screenSummary
        }
        guard let summary else { return }
        output = PromptBoxDetector.extractRecentOutput(rows: summary.rows, aboveBox: summary.promptBox)
    }
}
