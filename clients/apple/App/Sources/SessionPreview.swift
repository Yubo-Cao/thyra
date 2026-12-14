import SwiftUI
import TerminalKit
import ThyraKit

@MainActor
struct SessionPreview {
    let title: String
    let brand: PaneBrand
    let tab: UUID?
    var workspace: WorkspaceDestination?
    var pane: ThyraWorkspaceModel.Pane?

    init(_ tab: OpenTerminal, model: AppEnvironment) {
        title = sidebarText(tab.title)
        brand = model.pane(for: tab)?.brand ?? .shell
        self.tab = tab.id
    }

    init(_ item: WorkspaceDestination, model: AppEnvironment) {
        let pane = item.destination(recent: model.recent.map(model.routingDescriptor))
        self.pane = pane
        workspace = item
        tab = pane.flatMap { model.openSession(for: $0, on: item.server)?.id }
        title = sidebarText(item.workspace.title)
        brand = pane?.brand ?? .shell
    }

    func enter(_ model: AppEnvironment) {
        if let workspace {
            guard let live = model.destinations.first(where: { $0.id == workspace.id }) else { return }
            guard let pane, let match = live.panes.first(where: { $0.paneID == pane.paneID }) else { return }
            if model.openSession(for: match, on: live.server) === model.current, model.current != nil {
                model.overview = false
                model.showTerminal = true
            } else { model.showPane(match, on: live.server) }
        } else if let tab { model.select(tab) }
    }
}

@MainActor
final class PreviewCache {
    private let snapshots = NSCache<NSUUID, UIView>()

    init() { snapshots.totalCostLimit = 48 * 1024 * 1024 }

    @discardableResult func remember(_ tab: OpenTerminal?) -> UIView? {
        guard let tab, let view = tab.controller?.viewIfLoaded, view.window != nil,
              view.bounds.width > 1, view.bounds.height > 1,
              let snapshot = view.snapshotView(afterScreenUpdates: false) else { return nil }
        let scale = view.traitCollection.displayScale
        snapshots.setObject(snapshot, forKey: tab.id as NSUUID,
                            cost: Int(view.bounds.width * view.bounds.height * scale * scale * 4))
        return snapshot
    }

    func snapshot(_ id: UUID?) -> UIView? { id.flatMap { snapshots.object(forKey: $0 as NSUUID) } }
}

struct PreviewImage: View {
    let model: AppEnvironment
    let preview: SessionPreview
    @State private var text = ""
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let theme = TerminalTheme.resolve(model.settings.value.appearance.theme, dark: scheme == .dark)
        theme.paper.overlay {
            if !text.isEmpty {
                GeometryReader { geometry in
                    Text(text).font(.system(size: max(5, geometry.size.width / 49), design: .monospaced))
                        .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
                        .foregroundStyle(theme.isDark ? Color.white : .black).padding(6)
                }
            } else {
                GeometryReader { geometry in
                    AgentMark(brand: preview.brand).scaleEffect(1.8)
                        .position(x: geometry.size.width / 2, y: min(geometry.size.height / 2, geometry.size.width * 0.38))
                }
            }
        }.clipped().accessibilityHidden(true)
        .task(id: preview.pane?.id) {
            #if DEBUG
            if model.fake, let session = model.tabs.first(where: { $0.id == preview.tab })?.session.backend as? FakeSession {
                text = session.history.joined(separator: "\n")
                return
            }
            #endif
            guard !model.fake, let item = preview.workspace, let pane = preview.pane,
                  let tree = model.workspaces[item.server.id], item.contains(model.current?.session.descriptor) == false,
                  let value = try? await tree.thumbnail(pane), !Task.isCancelled else { return }
            text = value
        }
    }
}
