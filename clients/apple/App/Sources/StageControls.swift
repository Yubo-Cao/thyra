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

struct StageHeader: View {
    let stage: TabStage
    let paneID: String
    @State private var held = false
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
                .gesture(LongPressGesture(minimumDuration: 0.3).sequenced(before: DragGesture(minimumDistance: 0))
                    .onChanged { phase in
                        guard case .second(true, _) = phase, !held, stage.recording == nil else { return }
                        stage.activate(paneID)
                        held = true
                        tab.recorder.handle(.down, tab: tab)
                    }.onEnded { _ in
                        if held { tab.recorder.handle(.stop, tab: tab); held = false }
                    })
                .onTapGesture { stage.activate(paneID) }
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

struct StageControls: View {
    let stage: TabStage
    let tab: OpenTerminal
    var body: some View {
        HStack(spacing: 12) {
            Button {
                stage.model?.paneController?.focusKeyboard()
            } label: {
                Label("Show Keyboard", systemImage: "keyboard").frame(width: 44, height: 44)
            }
            .buttonStyle(.plain).labelStyle(.iconOnly).glassEffect(.regular.interactive(), in: .circle)
            .accessibilityIdentifier("stage.keyboard")
            VoiceButton(tab: tab.voiceTarget, floating: true)
                .frame(width: 52, height: 52)
                .glassEffect(.regular.interactive(), in: .circle)
                .overlay(alignment: .topTrailing) {
                    AgentMark(brand: stage.model?.pane(for: tab.voiceTarget)?.brand ?? .shell)
                        .background(.regularMaterial, in: Circle()).allowsHitTesting(false)
                }
        }
        .padding(16)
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
