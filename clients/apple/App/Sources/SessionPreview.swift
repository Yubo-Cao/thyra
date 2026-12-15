import SwiftUI
import TerminalKit
import ThyraKit

struct PreviewRead: Equatable {
    let pane: String?
    let activity: Date?
    let ready: Bool
}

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

    init(_ item: WorkspaceDestination, model: AppEnvironment, pane requested: ThyraWorkspaceModel.Pane? = nil) {
        let pane = requested ?? item.destination(recent: model.recent.map(model.routingDescriptor))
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
    typealias Route = NavigationMotion.Route
    private let snapshots = NSCache<NSString, UIView>()
    private var lastRead: [AnchorKey: ContinuousClock.Instant] = [:]
    var costLimit: Int { snapshots.totalCostLimit }

    private func key(_ id: UUID, _ route: Route) -> NSString {
        (id.uuidString + "." + route.rawValue) as NSString
    }

    @discardableResult func remember(_ tab: OpenTerminal?, route: Route = .overview) -> UIView? {
        guard let tab, tab.binding?.hasRepaint != false, let view = tab.controller?.viewIfLoaded, let window = view.window,
              view.bounds.width > 1, view.bounds.height > 1 else { return nil }
        let scale = view.traitCollection.displayScale
        func cost(_ size: CGSize) -> Int { Int(size.width * size.height * scale * scale * 4) }
        snapshots.totalCostLimit = 12 * cost(window.bounds.size)
        // Both destinations stay mounted. A snapshot view has only one parent.
        for destination in [Route.home, .overview] {
            if let snapshot = view.snapshotView(afterScreenUpdates: false) {
                snapshots.setObject(snapshot, forKey: key(tab.id, destination), cost: cost(view.bounds.size))
            }
        }
        return snapshot(tab.id, route: route)
    }

    func snapshot(_ id: UUID?, route: Route) -> UIView? {
        id.flatMap { snapshots.object(forKey: key($0, route)) }
    }

    func forget(_ id: UUID) {
        for route in Route.allCases { snapshots.removeObject(forKey: key(id, route)) }
    }

    // Share the deadline across scroll eviction, search, and route changes.
    // A cancelled task cannot reserve the next read.
    func deadline(for id: AnchorKey) -> ContinuousClock.Instant? {
        lastRead[id].map { $0 + .seconds(5) }
    }

    func waitForRead(_ id: AnchorKey) async throws {
        while let next = deadline(for: id), next > .now {
            try await Task.sleep(until: next, clock: .continuous)
        }
        try Task.checkCancellation()
        let now = ContinuousClock.now
        lastRead = lastRead.filter { now - $0.value < .seconds(5) }
        lastRead[id] = now
    }
}

extension SessionPreview {
    func text(in model: AppEnvironment) async -> String? {
        #if DEBUG
        if model.fake, let session = model.tabs.first(where: { $0.id == tab })?.session.backend as? FakeSession {
            return session.history.joined(separator: "\n")
        }
        #endif
        guard !model.fake, let item = workspace, let pane, let tree = model.workspaces[item.server.id],
              model.sceneActive, !Task.isCancelled else { return nil }
        let font = PreviewImage.font(model.settings.value.appearance)
        let lines = Int(model.paneSize.height / font.lineHeight)
        return try? await tree.thumbnail(pane, lines: lines > 0 ? lines : 28)
    }
}

struct PreviewImage: View {
    let model: AppEnvironment
    let preview: SessionPreview
    var text = ""
    @Environment(\.colorScheme) private var scheme

    static func font(_ appearance: TerminalAppearance) -> UIFont {
        TerminalFonts.register()
        let size = min(48, max(8, appearance.fontSize))
        let name = switch appearance.fontName {
        case TerminalFonts.defaultName, "Maple Mono NF CN": "MapleMono-NF-Regular"
        case "Courier New": "CourierNewPSMT"
        default: appearance.fontName
        }
        // Match TerminalFontSet, including Maple's contextual coding ligatures.
        let face = UIFont(name: name, size: size).flatMap { font in
            name == "MapleMono-NF-Regular" || (name != "SF Mono" && font.fontDescriptor.symbolicTraits.contains(.traitMonoSpace))
                ? font : nil
        } ?? .monospacedSystemFont(ofSize: size, weight: .regular)
        let features = ["calt", "liga", "dlig", "clig"].map {
            [kCTFontOpenTypeFeatureTag: $0, kCTFontOpenTypeFeatureValue: 0] as CFDictionary
        }
        let descriptor = CTFontDescriptorCreateWithAttributes([kCTFontFeatureSettingsAttribute: features] as CFDictionary)
        return CTFontCreateCopyWithAttributes(face, 0, nil, descriptor) as UIFont
    }

    static func rows(_ text: String, height: CGFloat, lineHeight: CGFloat) -> ArraySlice<Substring> {
        text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
            .suffix(max(1, Int(height / lineHeight)))
    }

    var body: some View {
        let appearance = model.settings.value.appearance
        let theme = TerminalTheme.resolve(appearance.theme, dark: scheme == .dark)
        theme.paper.overlay(alignment: .topLeading) {
            if !text.isEmpty {
                let font = Self.font(appearance)
                Canvas { context, size in
                    let rows = Self.rows(text, height: size.height, lineHeight: font.lineHeight)
                    for (index, row) in rows.enumerated() {
                        let line = Text(verbatim: String(row)).font(Font(font)).foregroundColor(theme.isDark ? .white : .black)
                        context.draw(line, at: CGPoint(x: 0, y: CGFloat(index) * font.lineHeight), anchor: .topLeading)
                    }
                }
            } else {
                AgentMark(brand: preview.brand).scaleEffect(1.8).padding(24)
            }
        }.clipped().accessibilityHidden(true)
    }
}

/// Swiping to a neighbor may have no mounted card to borrow.
struct NeighborPreview: View {
    let model: AppEnvironment
    let preview: SessionPreview
    @State private var text = ""

    var body: some View {
        if let row = preview.split(in: model) {
            SplitNeighbor(model: model, preview: preview, row: row)
        } else {
            ZStack {
                PreviewImage(model: model, preview: preview, text: text).id(text).transition(.opacity)
            }
            .animation(.smooth(duration: 0.2), value: text)
            .task { text = await preview.text(in: model) ?? "" }
        }
    }
}

extension SessionPreview {
    func split(in model: AppEnvironment) -> ThyraWorkspaceModel.Tab? {
        guard let item = workspace, let pane else { return nil }
        return item.workspace.tabs.first { $0.panes.count > 1 && $0.panes.contains(pane) }
    }

    func layout(in model: AppEnvironment) -> ThyraRPC.PaneLayout? {
        guard let item = workspace, let row = split(in: model) else { return nil }
        let key = TabStage.Key(server: item.server.id, tab: row.id)
        return model.stages[key]?.layout ?? model.workspaces[item.server.id]?.layout(forTab: row.id)
    }
}

private struct SplitNeighbor: View {
    let model: AppEnvironment
    let preview: SessionPreview
    let row: ThyraWorkspaceModel.Tab
    @State private var texts: [String: String] = [:]

    var body: some View {
        GeometryReader { geometry in
            if let layout = preview.layout(in: model), !layout.zoomed {
                let rects = StageLayout(layout).rects
                ZStack(alignment: .topLeading) {
                    Color.secondary.opacity(0.3)
                    ForEach(row.panes) { pane in
                        if let rect = rects[pane.paneID] {
                            let frame = rect.applying(.init(scaleX: geometry.size.width, y: geometry.size.height))
                            PreviewImage(model: model, preview: preview, text: texts[pane.paneID] ?? "")
                                .frame(width: max(1, frame.width - 1), height: max(1, frame.height - 1))
                                .offset(x: frame.minX, y: frame.minY)
                        }
                    }
                }
            } else {
                PreviewImage(model: model, preview: preview, text: texts[preview.pane?.paneID ?? ""] ?? "")
            }
        }
        .task {
            guard let item = preview.workspace, let pane = preview.pane, !model.fake,
                  let tree = model.workspaces[item.server.id] else { return }
            if preview.layout(in: model) == nil { _ = try? await tree.fetchLayout(pane.paneID) }
            for sibling in row.panes {
                guard !Task.isCancelled, model.sceneActive else { return }
                var single = preview
                single.pane = sibling
                texts[sibling.paneID] = await single.text(in: model)
            }
        }
    }
}
