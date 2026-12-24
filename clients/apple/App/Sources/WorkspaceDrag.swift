import SessionKit
import SwiftUI
import ThyraKit
import UniformTypeIdentifiers

/// The workspace, folder or session being dragged in the workspace lists, and
/// where it would land. Drags stay in this window and on their own server.
@MainActor @Observable
final class WorkspaceDrag {
    enum Item: Equatable {
        case tree(WorkspaceTreeItem)
        case pane(String, workspace: String)
    }
    struct Mark: Equatable {
        let row: String
        let position: WorkspaceDropPosition
    }
    struct Naming: Equatable {
        let server: UUID
        let folder: WorkspaceFolder
    }

    static let type = UTType(exportedAs: "fun.yubo.thyra.workspace-item")

    private(set) var item: Item?
    private(set) var server: UUID?
    var mark: Mark? { didSet { if mark != nil, !moving { moving = true } } }
    /// A long press lifts the row for its menu first; only then may it move.
    private(set) var moving = false
    /// A folder just made by a drop, whose name is offered for editing.
    var naming: Naming?
    @ObservationIgnored fileprivate let spots = NSHashTable<WorkspaceDropSpot>.weakObjects()
    @ObservationIgnored private weak var surface: WorkspaceDropSurface?
    @ObservationIgnored private var offers: [String: (Item, UUID)] = [:]
    @ObservationIgnored private var resting: String?
    @ObservationIgnored private var opening: Task<Void, Never>?

    /// A List also asks rows the finger passes, so an offer only becomes the
    /// drag when a session brings its token.
    func offer(_ item: Item, on server: UUID) -> NSItemProvider {
        let token = UUID().uuidString
        offers[token] = (item, server)
        if surface?.superview == nil, let window = spots.allObjects.lazy.compactMap(\.window).first {
            surface = .init(self, over: window)
        }
        let provider = NSItemProvider()
        provider.suggestedName = token
        provider.registerDataRepresentation(forTypeIdentifier: Self.type.identifier, visibility: .ownProcess) { done in
            done(Data(), nil)
            return nil
        }
        return provider
    }

    func begin(_ session: any UIDropSession) {
        guard item == nil, let token = session.items.first?.itemProvider.suggestedName,
              let offer = offers[token] else { return }
        (item, server) = offer
    }

    func end() {
        offers = [:]
        item = nil
        server = nil
        mark = nil
        moving = false
        rest(on: nil) {}
    }

    /// Open a folder that a drag rests on; any other row calls that off.
    func rest(on row: String?, _ open: @escaping @MainActor () -> Void) {
        guard row != resting else { return }
        resting = row
        opening?.cancel()
        guard row != nil else { return }
        opening = Task {
            do { try await Task.sleep(for: .milliseconds(700)) } catch { return }
            open()
        }
    }
}

/// What a row stands for when something is dropped on it.
enum WorkspaceDropTarget: Equatable {
    case row(WorkspaceTreeItem)
    /// The sessions listed under a workspace.
    case sessions(String)
    /// The end of the top level.
    case end

    var id: String {
        switch self {
        case .row(.workspace(let id)): "workspace:" + id
        case .row(.folder(let path)): "folder:" + path
        // Their marks show on the workspace itself.
        case .sessions(let id): "workspace:" + id
        case .end: "end"
        }
    }

    /// A row's edges insert beside it and its middle takes the item in. A
    /// folder is only entered or preceded: the next row stands after it.
    func position(_ point: CGFloat, of length: CGFloat, for item: WorkspaceDrag.Item,
                  nests: Bool) -> WorkspaceDropPosition {
        switch (self, item) {
        // A folder goes beside a workspace, never inside one.
        case (.row(.workspace), .tree(.folder)) where nests: point < length / 2 ? .before : .after
        case (_, .pane), (.end, _): .into
        case (.sessions, _): .after
        case (.row(.folder), _): point < length * 0.3 ? .before : .into
        case (.row(.workspace), _): point < length * 0.3 ? .before : point > length * 0.7 ? .after : .into
        }
    }
}

extension AppEnvironment {
    /// What dropping the dragged item there does; nil when it cannot go there.
    fileprivate func drop(_ item: WorkspaceDrag.Item, _ position: WorkspaceDropPosition, _ target: WorkspaceDropTarget,
                          on server: ThyraServerProfile) -> (@MainActor () -> Void)? {
        guard let tree = workspaces[server.id] else { return nil }
        switch item {
        case .tree(let item):
            let row: WorkspaceTreeItem? = switch target {
            case .row(let row): row
            case .sessions(let id): .workspace(id)
            case .end: nil
            }
            guard tree.canArrange || fake, let plan = tree.plan(dropping: item, position, row) else { return nil }
            return { [self] in
                arrange(tree) { [self] in
                    if let folder = plan.newFolder { drag.naming = .init(server: server.id, folder: folder) }
                    try await tree.arrange(plan.request)
                }
            }
        case .pane(let pane, let from):
            let to: String? = switch target {
            case .row(.workspace(let id)), .sessions(let id): id
            default: nil
            }
            guard tree.canMovePanes || fake, let to, to != from, to != WorkspaceDropPlan.standalone else { return nil }
            return { [self] in arrange(tree) { try await tree.movePane(pane, to: to) } }
        }
    }
}

/// Where a row is, for `WorkspaceDropSurface`. Never hit itself.
private struct WorkspaceDropArea: UIViewRepresentable {
    let model: AppEnvironment
    let server: ThyraServerProfile
    let target: WorkspaceDropTarget
    /// Cards stand side by side, rows below each other.
    let sideways: Bool

    func makeUIView(context: Context) -> WorkspaceDropSpot {
        let view = WorkspaceDropSpot(row: self)
        view.isUserInteractionEnabled = false
        model.drag.spots.add(view)
        return view
    }
    func updateUIView(_ view: WorkspaceDropSpot, context: Context) { view.row = self }
}

final class WorkspaceDropSpot: UIView {
    fileprivate var row: WorkspaceDropArea
    fileprivate init(row: WorkspaceDropArea) {
        self.row = row
        super.init(frame: .zero)
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// Shown under this window point: not in a hidden list or scrolled away.
    fileprivate func shows(_ point: CGPoint) -> Bool {
        var view: UIView? = self
        while let each = view {
            if each.isHidden || (each === self || each.clipsToBounds) && !each.bounds.contains(each.convert(point, from: nil)) {
                return false
            }
            view = each.superview
        }
        return true
    }
    var scroller: UIScrollView? {
        sequence(first: self as UIView, next: \.superview).lazy.compactMap { $0 as? UIScrollView }.first
    }
}

/// One drop interaction in front of the window for the length of a drag. A List
/// keeps drags over its rows from SwiftUI's `onDrop`, and this one outlives the
/// rows it moves. Only drags hit it; touches pass through.
final class WorkspaceDropSurface: UIView, UIDropInteractionDelegate {
    private let drag: WorkspaceDrag
    private var clock: CADisplayLink?
    private var last: CGPoint?
    private weak var scroller: UIScrollView?

    init(_ drag: WorkspaceDrag, over window: UIWindow) {
        self.drag = drag
        super.init(frame: window.bounds)
        autoresizingMask = [.flexibleWidth, .flexibleHeight]
        addInteraction(UIDropInteraction(delegate: self))
        window.addSubview(self)
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
        guard let event, ![.touches, .hover, .scroll, .transform, .presses, .motion].contains(event.type) else { return false }
        return true
    }

    private struct Landing {
        let row: String
        let position: WorkspaceDropPosition
        let action: @MainActor () -> Void
    }

    private func spot(at point: CGPoint) -> WorkspaceDropSpot? {
        drag.spots.allObjects.first { $0.window === window && $0.shows(point) }
    }

    private func landing(at point: CGPoint) -> Landing? {
        guard let item = drag.item, let spot = spot(at: point), spot.row.server.id == drag.server else { return nil }
        let row = spot.row, local = spot.convert(point, from: nil), size = spot.bounds
        let position = row.target.position(row.sideways ? local.x : local.y, of: row.sideways ? size.width : size.height, for: item,
                                           nests: row.model.workspaces[row.server.id]?.nests == true)
        return row.model.drop(item, position, row.target, on: row.server).map {
            Landing(row: row.server.id.uuidString + row.target.id, position: position, action: $0)
        }
    }

    private func track(_ point: CGPoint) {
        last = point
        let landing = landing(at: point)
        let mark = landing.map { WorkspaceDrag.Mark(row: $0.row, position: $0.position) }
        if drag.mark != mark {
            drag.mark = mark
            if mark != nil { UISelectionFeedbackGenerator().selectionChanged() }
        }
        let spot = spot(at: point)
        if let found = spot?.scroller { scroller = found }
        guard let row = spot?.row, case .row(.folder(let path)) = row.target, row.server.id == drag.server,
              drag.item != .tree(.folder(path)), row.model.collapsedFolders(on: row.server).contains(path) else {
            return drag.rest(on: nil) {}
        }
        drag.rest(on: row.target.id) { row.model.toggle(.init(path: path), on: row.server) }
    }

    /// Near the list's top or bottom edge the list moves on.
    @objc private func scroll(_ clock: CADisplayLink) {
        guard let point = last, let scroller, scroller.window != nil else { return }
        let frame = scroller.convert(scroller.bounds.inset(by: scroller.safeAreaInsets), to: nil)
        let edge: CGFloat = 56
        let push = point.y < frame.minY + edge ? point.y - frame.minY - edge : max(0, point.y - frame.maxY + edge)
        guard push != 0 else { return }
        let inset = scroller.adjustedContentInset
        let lowest = max(-inset.top, scroller.contentSize.height + inset.bottom - scroller.bounds.height)
        let step = max(-1, min(1, push / edge)) * 640 * (clock.targetTimestamp - clock.timestamp)
        let y = min(lowest, max(-inset.top, scroller.contentOffset.y + step))
        guard y != scroller.contentOffset.y else { return }
        scroller.contentOffset.y = y
        track(point)
    }

    /// A drop ends the drag before its session does.
    private func finish() {
        guard superview != nil else { return }
        clock?.invalidate()
        clock = nil
        last = nil
        drag.end()
        removeFromSuperview()
    }

    func dropInteraction(_ interaction: UIDropInteraction, canHandle session: any UIDropSession) -> Bool {
        return session.hasItemsConforming(toTypeIdentifiers: [WorkspaceDrag.type.identifier])
    }

    func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnter session: any UIDropSession) {
        drag.begin(session)
        guard clock == nil else { return }
        let clock = CADisplayLink(target: self, selector: #selector(scroll))
        clock.add(to: .main, forMode: .common)
        self.clock = clock
    }

    func dropInteraction(_ interaction: UIDropInteraction, sessionDidUpdate session: any UIDropSession) -> UIDropProposal {
        track(session.location(in: self))
        return UIDropProposal(operation: drag.mark == nil ? .cancel : .move)
    }

    func dropInteraction(_ interaction: UIDropInteraction, sessionDidExit session: any UIDropSession) {
        last = nil
        drag.mark = nil
        drag.rest(on: nil) {}
    }

    func dropInteraction(_ interaction: UIDropInteraction, performDrop session: any UIDropSession) {
        guard let landing = landing(at: session.location(in: self)) else { return }
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        finish()
        landing.action()
    }

    func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnd session: any UIDropSession) { finish() }
}

/// Its own view, so a moving drag redraws marks and not rows.
private struct DropMark: View {
    let drag: WorkspaceDrag
    let row: String
    let sideways: Bool

    var body: some View {
        if let mark = drag.mark, mark.row == row {
            Group {
                if mark.position == .into {
                    RoundedRectangle(cornerRadius: 8).fill(Color.terminalAccent.opacity(0.16))
                        .strokeBorder(Color.terminalAccent, lineWidth: 2)
                } else {
                    let first = mark.position == .before
                    Capsule().fill(Color.terminalAccent)
                        .frame(width: sideways ? 3 : nil, height: sideways ? nil : 3)
                        .frame(maxWidth: .infinity, maxHeight: .infinity,
                               alignment: sideways ? (first ? .leading : .trailing) : (first ? .top : .bottom))
                }
            }
            .allowsHitTesting(false).accessibilityHidden(true)
        }
    }
}

/// Shown under a server's workspaces while one is dragged.
struct WorkspaceDropEnd: View {
    let model: AppEnvironment
    let server: ThyraServerProfile

    var body: some View {
        if model.drag.moving, model.drag.server == server.id, case .tree = model.drag.item {
            Text("Move to Top Level").font(.footnote).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, minHeight: 44)
                .contentShape(Rectangle())
                .workspaceDrop(model, server, .end)
        }
    }
}

extension View {
    func workspaceDrop(_ model: AppEnvironment, _ server: ThyraServerProfile, _ target: WorkspaceDropTarget,
                       sideways: Bool = false) -> some View {
        let marked = if case .sessions = target { false } else { true }
        return background { WorkspaceDropArea(model: model, server: server, target: target, sideways: sideways) }
            .overlay { if marked { DropMark(drag: model.drag, row: server.id.uuidString + target.id, sideways: sideways) } }
    }

    /// Dragging lifts the row's context menu first, as in the system's own lists.
    func workspaceDrag(_ model: AppEnvironment, _ server: ThyraServerProfile, _ item: WorkspaceDrag.Item) -> some View {
        onDrag {
            let tree = model.workspaces[server.id]
            let allowed = switch item {
            case .tree(let row): tree?.canArrange == true && row != .workspace(WorkspaceDropPlan.standalone)
            case .pane: tree?.canMovePanes == true
            }
            // An empty provider starts no drag.
            return allowed || model.fake ? model.drag.offer(item, on: server.id) : NSItemProvider()
        }
    }

    func workspaceRow(_ model: AppEnvironment, _ server: ThyraServerProfile, _ item: WorkspaceTreeItem,
                      sideways: Bool = false) -> some View {
        workspaceDrag(model, server, .tree(item)).workspaceDrop(model, server, .row(item), sideways: sideways)
    }
}

/// Offers the name of a folder that a drop just made.
struct FolderNamePresenter: ViewModifier {
    let model: AppEnvironment
    @State private var draft = ""

    func body(content: Content) -> some View {
        let naming = model.drag.naming
        content.alert("Name This Folder", isPresented: Binding(
            get: { model.drag.naming != nil }, set: { if !$0 { model.drag.naming = nil } }
        ), presenting: naming) { naming in
            TextField("Folder name", text: $draft)
            Button("Cancel", role: .cancel) {}
            Button("Save") {
                let name = WorkspaceFolder.normalize(draft)
                guard !name.isEmpty, name != naming.folder.name, let tree = model.workspaces[naming.server] else { return }
                model.arrange(tree) { try await tree.moveFolder(naming.folder, to: naming.folder.parent + "/" + name) }
            }
        }
        .onChange(of: naming) { if let naming { draft = naming.folder.name } }
    }
}

/// The other workspaces a session can move to, for those who do not drag.
struct MoveToWorkspace: View {
    let model: AppEnvironment
    let tree: ThyraWorkspaceModel
    let paneID: String

    var body: some View {
        if tree.canMovePanes || model.fake {
            let targets = tree.workspaces.filter { workspace in
                workspace.id != WorkspaceDropPlan.standalone
                    && !workspace.tabs.contains { $0.panes.contains { $0.paneID == paneID } }
            }
            if !targets.isEmpty {
                Menu("Move to Workspace", systemImage: "rectangle.portrait.and.arrow.forward") {
                    ForEach(targets) { workspace in
                        Button(sidebarText(workspace.title)) {
                            model.arrange(tree) { try await tree.movePane(paneID, to: workspace.id) }
                        }
                    }
                }
            }
        }
    }
}
