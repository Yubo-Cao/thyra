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
    private var capturedAt: [NSString: Date] = [:]
    private var capturedPane: [NSString: String] = [:]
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
        let now = Date()
        let paneID = tab.voiceTarget.paneID ?? tab.paneID
        // Both destinations stay mounted. A snapshot view has only one parent.
        for destination in [Route.home, .overview] {
            if let snapshot = view.snapshotView(afterScreenUpdates: false) {
                store(snapshot, for: tab.id, paneID: paneID, capturedAt: now, route: destination,
                      cost: cost(view.bounds.size))
            }
        }
        return snapshot(tab.id, route: route)
    }

    func store(_ snapshot: UIView, for id: UUID, paneID: String?, capturedAt date: Date = Date(),
               route: Route, cost: Int = 0) {
        let k = key(id, route)
        snapshots.setObject(snapshot, forKey: k, cost: cost)
        capturedAt[k] = date
        if let paneID { capturedPane[k] = paneID }
        else { capturedPane.removeValue(forKey: k) }
    }

    func snapshot(_ id: UUID?, route: Route) -> UIView? {
        id.flatMap { snapshots.object(forKey: key($0, route)) }
    }

    /// True when a cached live snapshot for this route is still current for the pane
    /// (avoiding downgrading a crisp full-color terminal snapshot into monochrome text).
    func isFresh(_ id: UUID?, pane: ThyraWorkspaceModel.Pane?, route: Route, selected: UUID?,
                 activity: Date? = nil) -> Bool {
        guard let id, snapshot(id, route: route) != nil else { return false }
        if id == selected { return true }
        let k = key(id, route)
        if let paneID = pane?.paneID, let saved = capturedPane[k], saved != paneID { return false }
        guard let captured = capturedAt[k] else { return false }
        if let latest = activity ?? pane?.lastActivity { return latest <= captured.addingTimeInterval(1) }
        return true
    }

    func forget(_ id: UUID) {
        for route in Route.allCases {
            let k = key(id, route)
            snapshots.removeObject(forKey: k)
            capturedAt.removeValue(forKey: k)
            capturedPane.removeValue(forKey: k)
        }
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
    func withPane(_ next: ThyraWorkspaceModel.Pane) -> SessionPreview {
        var copy = self
        copy.pane = next
        return copy
    }

    func text(in model: AppEnvironment) async -> String? {
        #if DEBUG
        if model.fake, let session = model.tabs.first(where: { $0.id == tab })?.session.backend as? FakeSession {
            return session.history.joined(separator: "\n")
        }
        #endif
        guard !model.fake, let item = workspace, let pane, let tree = model.workspaces[item.server.id],
              model.sceneActive, !Task.isCancelled else { return nil }
        let font = PreviewImage.font(model.settings.value.appearance)
        let lines = Int(model.previewCanvasSize.height / font.lineHeight)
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
        var lines = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        while lines.last?.allSatisfy(\.isWhitespace) == true { lines.removeLast() }
        return lines.suffix(max(1, Int(height / lineHeight)))
    }

    var body: some View {
        let appearance = model.settings.value.appearance
        let theme = TerminalTheme.resolve(appearance.theme, dark: scheme == .dark)
        theme.paper.overlay(alignment: .topLeading) {
            if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let font = Self.font(appearance)
                let insetX = max(8, font.lineHeight * 0.55)
                let insetY = max(6, font.lineHeight * 0.35)
                Canvas { context, size in
                    let available = max(font.lineHeight, size.height - insetY * 2)
                    let rows = Self.rows(text, height: available, lineHeight: font.lineHeight)
                    for (index, row) in rows.enumerated() {
                        let line = Text(verbatim: String(row)).font(Font(font)).foregroundColor(theme.ink)
                        context.draw(line, at: CGPoint(x: insetX, y: insetY + CGFloat(index) * font.lineHeight), anchor: .topLeading)
                    }
                }
            } else {
                GeometryReader { proxy in
                    let side = min(proxy.size.width, proxy.size.height)
                    let scale = max(1.6, min(6, side / 96))
                    ZStack {
                        RoundedRectangle(cornerRadius: scale * 8, style: .continuous)
                            .fill((theme.isDark ? Color.white : Color.black).opacity(0.06))
                            .frame(width: scale * 32, height: scale * 32)
                        AgentMark(brand: preview.brand).scaleEffect(scale)
                    }
                    .frame(width: proxy.size.width, height: proxy.size.height)
                }
            }
        }.clipped().accessibilityHidden(true)
    }
}

struct SplitPreviewImage: View {
    let model: AppEnvironment
    let preview: SessionPreview
    let row: ThyraWorkspaceModel.Tab
    let layout: ThyraRPC.PaneLayout
    let texts: [String: String]

    var body: some View {
        GeometryReader { geometry in
            let rects = StageLayout(layout).rects
            let gap = max(2, min(4, geometry.size.width * 0.0025))
            ZStack(alignment: .topLeading) {
                Color.secondary.opacity(0.28)
                ForEach(row.panes) { pane in
                    if let rect = rects[pane.paneID] {
                        let frame = rect.applying(.init(scaleX: geometry.size.width, y: geometry.size.height))
                        PreviewImage(model: model, preview: preview.withPane(pane), text: texts[pane.paneID] ?? "")
                            .overlay(alignment: .top) {
                                if pane.paneID == preview.pane?.paneID {
                                    Rectangle().fill(Color.terminalAccent).frame(height: max(2, gap))
                                }
                            }
                            .frame(width: max(1, frame.width - (rect.maxX < 0.99999 ? gap : 0)),
                                   height: max(1, frame.height - (rect.maxY < 0.99999 ? gap : 0)))
                            .offset(x: frame.minX, y: frame.minY)
                    }
                }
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
