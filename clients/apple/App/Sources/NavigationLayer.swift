import SwiftUI
import ThyraKit

final class TerminalScene: UIWindowScene {
    override var editingInteractionConfiguration: UIEditingInteractionConfiguration { .none }
}

// Let SwiftUI supply the scene delegate while opting out of
// the system three-finger editing panel in every terminal window.
extension NotificationDelegate {
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        configuration.delegateClass = nil
        if session.role == .windowApplication { configuration.sceneClass = TerminalScene.self }
        return configuration
    }
}

/// Keep both destinations measured in their real window, including safe areas,
/// split columns and scroll offsets. Only UIKit properties change during tracking.
struct NavigationLayer<Content: View>: UIViewControllerRepresentable {
    let driver: NavigationDriver
    let route: NavigationMotion.Route
    let visible: Bool
    @ViewBuilder let content: () -> Content

    func makeUIViewController(context: Context) -> UIViewController {
        let host = NavigationHost(rootView: LayerContent(driver: driver, content: content()))
        host.view.backgroundColor = .systemBackground
        let container = NavigationContainer()
        container.view.backgroundColor = route == .overview ? .systemGroupedBackground : .systemBackground
        container.addChild(host)
        host.view.frame = container.view.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        container.view.addSubview(host.view)
        host.didMove(toParent: container)
        driver.install(layer: container.view, route: route)
        return container
    }

    func updateUIViewController(_ host: UIViewController, context: Context) {
        driver.sync(host.view, visible: visible)
    }
}

// Each layer owns a separate SwiftUI root. Observe the same window value
// across that UIKit boundary without replacing the host or resetting scroll.
private struct LayerContent<Content: View>: View {
    let driver: NavigationDriver
    let content: Content
    var body: some View {
        content.tint(.terminalAccent).environment(\.windowLayout, driver.model?.layout ?? WindowLayout())
            .environment(\.agentsMove, driver.model?.agentsMove ?? false)
    }
}

private final class NavigationContainer: UIViewController {
    override var editingInteractionConfiguration: UIEditingInteractionConfiguration { .none }
}

private final class NavigationHost<Content: View>: UIHostingController<Content> {
    override var editingInteractionConfiguration: UIEditingInteractionConfiguration { .none }
}

/// When no text input owns focus the moving stage is the responder.
/// A focused terminal keeps its IME and routes cancellation via ShortcutHost.
final class NavigationStage: UIView {
    weak var driver: NavigationDriver?
    override var canBecomeFirstResponder: Bool { true }
    override var keyCommands: [UIKeyCommand]? {
        [UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(reverse)),
         UIKeyCommand(input: ".", modifierFlags: .command, action: #selector(reverse))].map {
            $0.wantsPriorityOverSystemBehavior = true
            $0.repeatBehavior = .nonRepeatable
            return $0
        }
    }
    // Some keyboards deliver Escape as a raw press instead of a command.
    // Both routes cancel to the same origin even if UIKit delivers both.
    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let remaining = presses.filter { $0.key?.keyCode != .keyboardEscape }
        if remaining.count != presses.count { reverse() }
        if !remaining.isEmpty { super.pressesBegan(remaining, with: event) }
    }
    @objc private func reverse() { driver?.reverse() }
}

struct ZoomGeometry {
    static let radius: CGFloat = 10
    let pane: CGRect
    let card: CGRect

    func frame(at progress: CGFloat) -> CGRect {
        if progress == 0 { return pane }
        if progress == 1 { return card }
        // Past the card, resist further movement without inverting a tiny row.
        let p = min(1, max(0, progress))
        let extra = max(-0.25, min(0.25, progress - p))
        let width = (pane.width + (card.width - pane.width) * p) * (1 - extra)
        let height = (pane.height + (card.height - pane.height) * p) * (1 - extra)
        return CGRect(x: pane.midX + (card.midX - pane.midX) * p - width / 2,
                      y: pane.midY + (card.midY - pane.midY) * p - height / 2 - extra * 80,
                      width: width, height: height)
    }

    var travel: CGFloat {
        let x = max(abs(pane.minX - card.minX), abs(pane.maxX - card.maxX))
        let y = max(abs(pane.minY - card.minY), abs(pane.maxY - card.maxY))
        return max(1, hypot(x, y))
    }

    static func fill(_ size: CGSize, in bounds: CGRect) -> CGRect {
        let scale = max(bounds.width / max(1, size.width), bounds.height / max(1, size.height))
        let width = size.width * scale
        return CGRect(x: bounds.minX, y: bounds.minY, width: width, height: size.height * scale)
    }
}

/// The same composited view moves between its measured slot and the window.
/// Keep the backing view at native size. Changing its bounds would reflow text.
final class PreviewSlot: UIView {
    override var editingInteractionConfiguration: UIEditingInteractionConfiguration { .none }
    var terminal: String?
    var text: String?
    var splitTexts: [String: String] = [:]
    var showsSplit = false
    var hasPreview: Bool { content != nil }
    var content: UIView? { subviews.first { $0 !== map } }
    private var map: UIView?
    private var mapState: [String: CGRect] = [:]
    private var active: String?

    func showMap(_ rects: [String: CGRect], active: String?) {
        guard mapState != rects || self.active != active else { return }
        self.active = active
        mapState = rects
        map?.removeFromSuperview()
        guard rects.count > 1 else { map = nil; return }
        let badge = UIHostingConfiguration {
            StageMap(rects: rects, active: active ?? "")
                .padding(4).background(.regularMaterial, in: .rect(cornerRadius: 7))
        }.margins(.all, 0).makeContentView()
        map = badge
        addSubview(badge)
        setNeedsLayout()
    }

    func mount(_ view: UIView, animated: Bool = false) {
        if content !== view {
            let changes = {
                self.content?.removeFromSuperview()
                self.insertSubview(view, at: 0)
                self.setNeedsLayout()
                self.layoutIfNeeded()
            }
            if animated, content != nil, window != nil {
                UIView.transition(with: self, duration: 0.2,
                                  options: [.transitionCrossDissolve, .beginFromCurrentState], animations: changes)
            } else { changes() }
        }
        clipsToBounds = true
        layer.cornerCurve = .continuous
        layer.cornerRadius = ZoomGeometry.radius
        isUserInteractionEnabled = false
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        map?.frame = CGRect(x: bounds.width - 52, y: 10, width: 42, height: 32)
        // A split badge sized for cards would cover a small slot entirely.
        map?.isHidden = bounds.width < 160 || bounds.height < 100
        guard let content else { return }
        let rect = ZoomGeometry.fill(content.bounds.size, in: bounds)
        let scale = rect.width / max(1, content.bounds.width)
        content.transform = CGAffineTransform(scaleX: scale, y: scale)
        content.center = CGPoint(x: rect.midX, y: rect.midY)
    }
}

struct ZoomAnchor: UIViewRepresentable {
    let driver: NavigationDriver
    let id: WorkspaceDestination.ID
    let route: NavigationMotion.Route
    var key: AnchorKey?
    var preview: SessionPreview?
    var text = ""
    var splitTexts: [String: String] = [:]

    func makeUIView(context: Context) -> PreviewSlot { PreviewSlot() }

    func updateUIView(_ slot: PreviewSlot, context: Context) {
        driver.register(slot, id: id, route: route, key: key)
        guard let preview, let model = driver.model, !model.switching else { return }
        let layout = preview.layout(in: model)
        let splitRow = preview.split(in: model)
        let latestActivity = splitRow?.panes.compactMap(\.lastActivity).max() ?? preview.pane?.lastActivity
        slot.showMap(layout.map { StageLayout($0).rects } ?? [:], active: preview.pane?.paneID)
        if key == nil, let saved = model.previews.snapshot(preview.tab, route: route),
           model.previews.isFresh(preview.tab, pane: preview.pane, route: route, selected: model.selected,
                                  activity: latestActivity) ||
               (text.isEmpty && splitTexts.isEmpty) {
            slot.terminal = preview.pane?.paneID
            slot.text = nil
            slot.splitTexts = [:]
            slot.showsSplit = false
            if slot.content !== saved { slot.mount(saved, animated: true) }
            return
        }
        let size = model.previewCanvasSize
        let wantsSplit = !splitTexts.isEmpty && splitRow != nil && layout != nil && layout?.zoomed != true
        guard slot.terminal != preview.pane?.paneID || slot.text != text || slot.splitTexts != splitTexts ||
              slot.showsSplit != wantsSplit || slot.content?.bounds.size != size else { return }
        slot.terminal = preview.pane?.paneID
        slot.text = text
        slot.splitTexts = splitTexts
        slot.showsSplit = wantsSplit
        let image: UIView
        if wantsSplit, let row = splitRow, let layout {
            image = UIHostingConfiguration {
                SplitPreviewImage(model: model, preview: preview, row: row, layout: layout, texts: splitTexts)
            }.margins(.all, 0).makeContentView()
        } else {
            image = UIHostingConfiguration {
                PreviewImage(model: model, preview: preview, text: text)
            }.margins(.all, 0).makeContentView()
        }
        image.bounds.size = size
        slot.mount(image, animated: true)
    }
}

enum AnchorKey: Hashable {
    case workspace(WorkspaceDestination.ID)
    case pane(UUID, String)
    case tab(UUID)
}

extension AnyTransition {
    static func workspace(removal: AnyTransition = .opacity) -> AnyTransition {
        .asymmetric(insertion: .scale(scale: 0.92).combined(with: .opacity), removal: removal)
    }
}
