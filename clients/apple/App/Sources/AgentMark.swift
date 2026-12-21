import SwiftUI

struct AgentMark: View {
    let brand: PaneBrand
    @Environment(\.colorScheme) private var scheme
    @ScaledMetric(relativeTo: .subheadline) private var size = 17.0

    var body: some View {
        Group {
            switch brand {
            case .shell: Image(systemName: "apple.terminal").foregroundStyle(.secondary)
            case .unknown: Image(systemName: "cpu").foregroundStyle(.secondary)
            case .omp: Image(systemName: "o.square.fill").foregroundStyle(.teal)
            case .hermes: Image(systemName: "h.square.fill").foregroundStyle(.orange)
            case .droid: Image(systemName: "d.square.fill").foregroundStyle(.green)
            case .kimi:
                // The source mark is white on transparent.
                artwork.background(Color(red: 0.08, green: 0.12, blue: 0.22), in: .rect(cornerRadius: 3))
            case .claude:
                artwork.foregroundStyle(
                    scheme == .dark
                        ? Color(red: 1, green: 0.57, blue: 0.4)
                        : Color(red: 0.78, green: 0.31, blue: 0.16))
            case .codex: artwork.foregroundStyle(.primary)
            default: artwork
            }
        }
        .font(.system(size: size - 2, weight: .medium))
        .frame(width: size + 2, height: size + 2)
        .accessibilityHidden(true)
    }

    private var artwork: some View {
        Image("agent-" + brand.rawValue).resizable().scaledToFit().frame(width: size, height: size)
    }
}

struct ActivityMark: View {
    let activity: PaneActivity
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Group {
            switch activity {
            case .working:
                if reduceMotion {
                    Image(systemName: "hourglass").foregroundStyle(.orange)
                } else {
                    ProgressView().controlSize(.mini).tint(.orange)
                }
            case .blocked: Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.red)
            case .error: Image(systemName: "xmark.octagon.fill").foregroundStyle(.red)
            case .attention: Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
            // Still, unlike a working turn: the agent waits on work it left running.
            case .background: Image(systemName: "ellipsis.circle").foregroundStyle(.teal)
            case .done: Image(systemName: "checkmark").foregroundStyle(Color.terminalAccent)
            case .sleeping: Image(systemName: "zzz").foregroundStyle(.secondary)
            case .idle: Circle().fill(.secondary.opacity(0.65)).frame(width: 7, height: 7)
            case .unknown: Image(systemName: "questionmark.circle").foregroundStyle(.secondary)
            }
        }
        .font(.footnote.weight(.semibold))
        .frame(minWidth: 16, minHeight: 16)
        .accessibilityLabel(activity.rawValue)
    }
}
