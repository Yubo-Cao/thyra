import SwiftUI

/// Keep the stack at the same structural position even when a panel is pinned.
/// The dock also reserves its width behind home so the placeholder stays exact.
struct TerminalBase: View {
    let model: AppEnvironment
    @Environment(\.windowLayout) private var layout
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        HStack(spacing: 0) {
            if model.docked {
                SidebarPanel(model: model).frame(width: 320)
                Divider()
            }
            NavigationStack {
                // UIKit sizes the bare grid with its keyboard guide. SwiftUI
                // must keep the native composer and outbox above the keyboard.
                let showInput = model.showTerminal && model.current.map {
                    $0.isComposerVisible || $0.outbox.pendingCount > 0
                } == true
                TerminalDetail(model: model)
                    .ignoresSafeArea(.keyboard, edges: showInput ? [] : .bottom)
            }
            .accessibilityHidden(model.sidebarOverlay)
        }
        .overlay(alignment: .leading) {
            ZStack(alignment: .leading) {
                if model.sidebarOverlay {
                    Color.black.opacity(0.12).ignoresSafeArea()
                        .onTapGesture { model.dismissSidebarOverlay() }
                        .accessibilityHidden(true)
                    SidebarPanel(model: model)
                        .frame(width: min(340, layout.width * 0.42))
                        .background(.regularMaterial)
                        .clipShape(.rect(cornerRadius: 24))
                        .shadow(color: .black.opacity(0.18), radius: 18, y: 4)
                        .padding(8)
                        .accessibilityAddTraits(.isModal)
                        .accessibilityAction(.escape) { model.dismissSidebarOverlay() }
                        .transition(reduced ? .opacity : .move(edge: .leading))
                }
            }
            .animation(reduced ? .easeOut(duration: 0.16) : .snappy(duration: 0.28), value: model.sidebarOverlay)
        }
    }
}

private struct SidebarPanel: View {
    let model: AppEnvironment
    @Environment(\.windowLayout) private var layout

    var body: some View {
        NavigationStack {
            Sidebar(model: model)
                .toolbar {
                    ToolbarItemGroup(placement: .topBarLeading) {
                        Button("Close Sidebar", systemImage: "xmark") { model.sidebarShown = false }
                            .accessibilityIdentifier("sidebar.close")
                            .keyboardShortcut(model.sidebarOverlay ? .cancelAction : nil)
                        if layout.canPinSidebar {
                            Button(model.docked ? "Unpin Sidebar" : "Pin Sidebar",
                                   systemImage: model.docked ? "pin.slash" : "pin") {
                                model.sidebarPinned.toggle()
                            }
                            .accessibilityIdentifier("sidebar.pin")
                        }
                    }
                }
        }
    }
}
