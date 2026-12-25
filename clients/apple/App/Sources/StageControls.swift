import SwiftUI
import TerminalKit
import ThyraKit

struct StageMap: View {
    let rects: [String: CGRect]
    let active: String
    var body: some View {
        Canvas { context, size in
            for (id, unit) in rects {
                let frame = unit.applying(.init(scaleX: size.width, y: size.height)).insetBy(dx: 1, dy: 1)
                context.fill(Path(roundedRect: frame, cornerRadius: 2), with: .color(
                    id == active ? .terminalAccent : .secondary.opacity(0.5)))
            }
        }
        .frame(width: 34, height: 24)
        .accessibilityHidden(true)
    }
}

// The surface owns the recognizer. Activating a pane can reparent the
// header or change its accessibility identity while a finger is still down.
final class StagePress: UILongPressGestureRecognizer, UIGestureRecognizerDelegate {
    private weak var chip: StageHeaderHost?
    private weak var target: OpenTerminal?

    init() {
        super.init(target: nil, action: nil)
        minimumPressDuration = 0.3
        addTarget(self, action: #selector(press))
        delegate = self
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        chip = touch.view as? StageHeaderHost
        return chip != nil
    }

    @objc private func press() {
        switch state {
        case .began:
            guard let chip, let stage = chip.stage, stage.recording == nil,
                  let tab = stage.members[chip.paneID] else { return }
            target = tab
            stage.activate(chip.paneID)
            tab.recorder.handle(.down, tab: tab)
        case .ended, .cancelled, .failed:
            guard let tab = target else { return }
            target = nil
            tab.recorder.handle(state == .ended ? .stop : .reset, tab: tab)
        default: break
        }
    }
}

final class StageHeaderHost: UIControl {
    weak var stage: TabStage?
    let paneID: String

    init(stage: TabStage, paneID: String) {
        self.stage = stage
        self.paneID = paneID
        super.init(frame: .zero)
        isAccessibilityElement = false
        let header = UIHostingConfiguration {
            StageHeader(stage: stage, paneID: paneID)
        }.margins(.all, 0).background { Color.clear }.makeContentView()
        header.frame = bounds
        header.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        addSubview(header)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard let hit = super.hitTest(point, with: event) else { return nil }
        // The zoom and map controls are independent SwiftUI buttons.
        if stage?.layout?.zoomed == true || stage?.projection?.showsMiniMap == true {
            return point.x < 72 ? self : hit
        }
        return self
    }

    override func endTracking(_ touch: UITouch?, with event: UIEvent?) {
        if let touch, bounds.contains(touch.location(in: self)) { stage?.activate(paneID) }
    }
}

struct StageHeader: View {
    let stage: TabStage
    let paneID: String
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        if let tab = stage.members[paneID] {
            let active = stage.active == paneID
            let recording = tab.recorder.phase != .idle
            HStack(spacing: 6) {
                HStack(spacing: 4) {
                    if recording { Image(systemName: "mic.fill") }
                    else { AgentMark(brand: stage.model?.pane(for: tab)?.brand ?? .shell) }
                    Text(tab.stageLabel).lineLimit(1)
                    if !active && stage.layout?.focused_pane_id == paneID {
                        Circle().fill(Color.terminalAccent).frame(width: 5, height: 5)
                    }
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(active || recording ? Color.white : Color.primary)
                .padding(.horizontal, 8).frame(height: 24)
                .background(recording ? Color.red : active ? Color.terminalAccent : Color.secondary.opacity(0.14),
                            in: Capsule())
                .contentShape(Rectangle())
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(tab.stageLabel)
                .accessibilityIdentifier(active ? "pane.active" : "pane.chip." + paneID)
                .accessibilityAddTraits(.isButton)
                .accessibilityAction { stage.activate(paneID) }
                .accessibilityAction(named: "Dictate") {
                    stage.activate(paneID)
                    tab.recorder.handle(.toggle, tab: tab)
                }
                if stage.layout?.zoomed == true {
                    Button("Zoomed", systemImage: "arrow.down.right.and.arrow.up.left") {
                        Task {
                            do { try await stage.tree?.zoomPane(paneID) }
                            catch { stage.model?.error = error.localizedDescription }
                        }
                    }.accessibilityHint("Unzoom pane").accessibilityIdentifier("stage.zoomed")
                } else if stage.projection?.showsMiniMap == true, let layout = stage.layout {
                    Menu {
                        ForEach(stage.members.keys.sorted(), id: \.self) { id in
                            Button(stage.members[id]?.stageLabel ?? "") { stage.activate(id) }
                        }
                    } label: {
                        HStack(spacing: 3) {
                            StageMap(rects: StageLayout(layout).rects, active: paneID)
                            Text("+\(stage.members.count - 1)")
                        }
                    }.accessibilityLabel("Switch pane")
                }
                Spacer(minLength: 0)
            }
            .font(.caption.weight(.semibold)).padding(.horizontal, 6).padding(.top, 2)
            .overlay(alignment: .top) {
                Rectangle().fill(recording ? Color.red : Color.terminalAccent)
                    .frame(height: 2)
                    .opacity(recording ? (reduced ? 1 : 0.65 + 0.35 * Double(tab.recorder.level)) : active ? 1 : 0)
            }
            .animation(.easeOut(duration: 0.12), value: active)
            .animation(.easeOut(duration: 0.12), value: recording)
        }
    }
}

struct TerminalKeyboardButton: View {
    let action: () -> Void
    var identifier = "terminal.keyboard"
    var body: some View {
        Button(action: action) {
            Label("Terminal Keyboard", systemImage: "keyboard").frame(width: 44, height: 44)
        }
        .buttonStyle(.plain)
        .labelStyle(.iconOnly)
        .glassEffect(.regular.interactive(), in: .circle)
        .accessibilityIdentifier(identifier)
    }
}

struct StageControls: View {
    @Environment(\.windowLayout) private var layout
    let stage: TabStage
    let tab: OpenTerminal
    var body: some View {
        HStack(spacing: 12) {
            TerminalKeyboardButton(
                action: { stage.model?.focusTerminalKeyboard(showAccessory: true) },
                identifier: "stage.keyboard"
            )
            VoiceButton(tab: tab.voiceTarget, floating: true)
                .frame(width: 52, height: 52)
                .glassEffect(.regular.interactive(), in: .circle)
                .overlay(alignment: .topTrailing) {
                    AgentMark(brand: stage.model?.pane(for: tab.voiceTarget)?.brand ?? .shell)
                        .background(.regularMaterial, in: Circle()).allowsHitTesting(false)
                }
        }
        .padding(16)
        // Keep the circular hit region clear of the iPad window handle.
        .padding(.trailing, layout.phone ? 0 : 16)
    }
}

struct StageMeasurement: ViewModifier {
    let stage: TabStage?
    let appearance: TerminalAppearance
    @Environment(\.displayScale) private var scale
    @State private var size = CGSize.zero

    private struct Input: Equatable {
        let stageID: UUID?
        let size: CGSize
        let appearance: TerminalAppearance
        let zoomed: Bool?
        let focus: String?
        let rects: [String: CGRect]?
    }

    func body(content: Content) -> some View {
        let layout = stage.flatMap { $0.tree?.layout(forTab: $0.key.tab) }
        let input = Input(stageID: stage?.id, size: size, appearance: appearance, zoomed: layout?.zoomed,
                          focus: layout?.focused_pane_id, rects: layout.map { StageLayout($0).rects })
        content
            .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0 }
            .onChange(of: input, initial: true) {
                guard let stage else { return }
                if let layout { stage.update(layout) }
                stage.measure(size, cell: TerminalViewController.cellSize(appearance, scale: scale))
            }
            .task(id: stage?.recording?.session.id) { await stage?.throttle() }
    }
}
