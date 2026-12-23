import SwiftUI

/// What an agent's icon acts out, as on the web. The rest stand still.
enum AgentMood: Equatable {
    case working, background, blocked, done, idle, error, still

    init(_ activity: PaneActivity) {
        self = switch activity {
        case .working: .working
        case .background: .background
        case .blocked, .attention: .blocked
        case .done: .done
        case .idle: .idle
        case .error: .error
        case .sleeping, .unknown: .still
        }
    }
}

extension EnvironmentValues {
    /// Off while the window saves data or is in the background.
    @Entry var agentsMove = true
}

/// An agent's icon as a small creature that acts out its status, or the plain
/// mark of a terminal. AgentCharacterView moves it on the render server.
struct AgentCharacter: View {
    let brand: PaneBrand
    let activity: PaneActivity
    /// The pane, whose icon starts its loop apart from its neighbours'.
    let id: String
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.agentsMove) private var agentsMove
    @Environment(\.colorScheme) private var scheme
    @Environment(\.displayScale) private var scale
    @ScaledMetric(relativeTo: .subheadline) private var size = 17.0

    var body: some View {
        if brand == .shell {
            AgentMark(brand: brand)
        } else {
            // Claude's sixteen pixels each cover whole pixels of the display.
            let side = max(1, (size * scale / 16).rounded(.down)) * 16 / scale
            Creature(look: .init(brand: brand, dark: scheme == .dark, side: side, scale: scale),
                     mood: AgentMood(activity), id: id, moves: agentsMove && !reduced)
                .frame(width: side, height: side)
                .frame(width: size + 2, height: size + 2)
                .accessibilityHidden(true)
        }
    }
}

private struct Creature: UIViewRepresentable {
    let look: AgentCharacterView.Look
    let mood: AgentMood
    let id: String
    let moves: Bool

    func makeUIView(context: Context) -> AgentCharacterView { AgentCharacterView() }

    func updateUIView(_ view: AgentCharacterView, context: Context) {
        view.show(look, mood: mood, id: id, moves: moves)
    }
}
