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
        let pane = item.destination(recent: model.recent.map { $0.session.descriptor })
        self.pane = pane
        workspace = item
        tab = pane.flatMap { model.openSession(for: $0, on: item.server)?.id }
        title = sidebarText(item.workspace.title)
        brand = pane?.brand ?? .shell
    }

    func enter(_ model: AppEnvironment) {
        if let workspace {
            guard let live = model.destinations.first(where: { $0.id == workspace.id }) else { return }
            guard let pane, let match = live.panes.first(where: { $0.id == pane.id }) else { return }
            if model.openSession(for: match, on: live.server) === model.current, model.current != nil {
                model.overview = false
                model.showTerminal = true
            } else { model.showPane(match, on: live.server) }
        } else if let tab { model.select(tab) }
    }
}

@MainActor
final class PreviewCache {
    private let images = NSCache<NSUUID, UIImage>()

    init() { images.totalCostLimit = 24 * 1024 * 1024 }

    func remember(_ tab: OpenTerminal?) {
        guard let tab, let view = tab.controller?.viewIfLoaded, view.window != nil,
              view.bounds.width > 1, view.bounds.height > 1 else { return }
        let format = UIGraphicsImageRendererFormat()
        format.scale = min(1, 720 / max(view.bounds.width, view.bounds.height))
        let image = UIGraphicsImageRenderer(bounds: view.bounds, format: format).image { context in
            if !view.drawHierarchy(in: view.bounds, afterScreenUpdates: false) {
                view.layer.render(in: context.cgContext)
            }
        }
        images.setObject(image, forKey: tab.id as NSUUID, cost: (image.cgImage?.bytesPerRow ?? 0) * (image.cgImage?.height ?? 0))
    }

    func image(_ id: UUID?) -> UIImage? { id.flatMap { images.object(forKey: $0 as NSUUID) } }
}

struct PreviewImage: View {
    let model: AppEnvironment
    let preview: SessionPreview
    @State private var text = ""
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let theme = TerminalTheme.resolve(model.settings.value.appearance.theme, dark: scheme == .dark)
        theme.paper.overlay {
            if let image = model.previews.image(preview.tab), text.isEmpty {
                GeometryReader { area in
                    Image(uiImage: image).resizable().frame(width: area.size.width,
                        height: area.size.width * image.size.height / max(1, image.size.width))
                }
            } else if !text.isEmpty {
                GeometryReader { geometry in
                    Text(text).font(.system(size: max(5, geometry.size.width / 64), design: .monospaced))
                        .foregroundStyle(theme.isDark ? Color.white : .black).padding(6)
                }
            } else { AgentMark(brand: preview.brand).scaleEffect(1.5) }
        }.clipped().accessibilityHidden(true)
        .task(id: preview.pane?.id) {
            guard let item = preview.workspace, let pane = preview.pane,
                  let tree = model.workspaces[item.server.id], item.contains(model.current?.session.descriptor) == false,
                  let value = try? await tree.thumbnail(pane), !Task.isCancelled else { return }
            text = value
        }
    }
}
