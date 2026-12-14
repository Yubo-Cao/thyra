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
    }
}

private final class NavigationContainer: UIViewController {
    override var editingInteractionConfiguration: UIEditingInteractionConfiguration { .none }
}

private final class NavigationHost<Content: View>: UIHostingController<Content> {
    override var editingInteractionConfiguration: UIEditingInteractionConfiguration { .none }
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
        let extra = progress - p
        let width = (pane.width + (card.width - pane.width) * p) * (1 - extra)
        let height = (pane.height + (card.height - pane.height) * p) * (1 - extra)
        return CGRect(x: pane.midX + (card.midX - pane.midX) * p - width / 2,
                      y: pane.midY + (card.midY - pane.midY) * p - height / 2 - extra * 80,
                      width: width, height: height)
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

    func mount(_ view: UIView) {
        if content !== view {
            content?.removeFromSuperview()
            insertSubview(view, at: 0)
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
    var preview: SessionPreview?
    var text = ""

    func makeUIView(context: Context) -> PreviewSlot { PreviewSlot() }

    func updateUIView(_ slot: PreviewSlot, context: Context) {
        driver.register(slot, id: id, route: route)
        guard let preview, let model = driver.model, !model.switching else { return }
        let layout = preview.layout(in: model)
        slot.showMap(layout.map { StageLayout($0).rects } ?? [:], active: preview.pane?.paneID)
        if let saved = model.previews.snapshot(preview.tab, route: route),
           preview.tab == model.selected || text.isEmpty {
            slot.terminal = preview.pane?.paneID
            slot.text = nil
            if slot.content !== saved { slot.mount(saved) }
            return
        }
        let measured = model.paneSize
        let size = measured.width > 0 && measured.height > 0 ? measured : CGSize(width: 390, height: 700)
        guard slot.terminal != preview.pane?.paneID || slot.text != text || slot.content?.bounds.size != size else { return }
        slot.terminal = preview.pane?.paneID
        slot.text = text
        let image = UIHostingConfiguration {
            PreviewImage(model: model, preview: preview, text: text)
        }.margins(.all, 0).makeContentView()
        image.bounds.size = size
        slot.mount(image)
    }
}
