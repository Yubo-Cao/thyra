import Foundation
import ThyraKit

/// Terminal titles are untrusted. Keep them on one line without stripping emoji joiners.
func sidebarText(_ value: String) -> String {
    String(
        value.unicodeScalars.filter {
            switch $0.value {
            case 0...31, 127...159, 0x61C, 0x200E...0x200F, 0x2028...0x202E, 0x2066...0x2069: false
            default: true
            }
        }
    ).trimmingCharacters(in: .whitespaces)
}

enum PaneBrand: String, CaseIterable {
    case pi, claude, codex, gemini, cursor, devin, agy, cline, omp, opencode, copilot
    case kimi, kiro, droid, amp, grok, hermes, kilo, qodercli, shell, unknown

    private static let aliases: [String: Self] = [
        "pi-agent": .pi, "pi-coding-agent": .pi, "claude-code": .claude, "gemini-cli": .gemini,
        "cursor-agent": .cursor, "devin-cli": .devin, "antigravity": .agy, "antigravity-cli": .agy,
        "open-code": .opencode, "github-copilot": .copilot, "ghcs": .copilot, "kimi-code": .kimi,
        "kiro-cli": .kiro, "amp-local": .amp, "grok-build": .grok, "hermes-agent": .hermes,
        "kilo-code": .kilo, "qoderclicn": .qodercli, "qoder": .qodercli, "qodercn": .qodercli,
        "bash": .shell, "zsh": .shell, "fish": .shell, "sh": .shell, "pwsh": .shell, "powershell": .shell,
        "cmd": .shell, "nu": .shell, "nushell": .shell, "elvish": .shell, "tcsh": .shell, "ksh": .shell,
    ]

    static func identify(_ identity: String?, display: String? = nil) -> Self {
        var fallback = Self.shell
        for value in [identity, display].compactMap({ $0 }) {
            var name = sidebarText(value).lowercased()
            // The Herdr icon plugin can prefix display_agent with a private-use mark.
            if name.hasPrefix("\u{e900}") { return .codex }
            if name.hasPrefix("\u{e901}") { return .claude }
            if name.hasSuffix(".exe") { name.removeLast(4) }
            name = name.split { $0 == "_" || $0.isWhitespace }.joined(separator: "-")
            guard !name.isEmpty else { continue }
            if let brand = Self(rawValue: name) ?? aliases[name], brand != .unknown { return brand }
            fallback = .unknown
        }
        return fallback
    }
}

/// In descending priority for workspace summaries. Waiting requires attention even
/// when a provider reports it without the longer "waiting for input" phrase.
enum PaneActivity: String, CaseIterable {
    case blocked = "Needs input"
    case error = "Error"
    case attention = "Attention"
    case working = "Working"
    case done = "Done"
    case sleeping = "Sleeping"
    case idle = "Idle"
    case unknown = "Unknown"

    static func classify(_ value: String?) -> Self {
        guard let value else { return .unknown }
        let words = sidebarText(value).lowercased().split { !$0.isLetter && !$0.isNumber }
        let tokens = Set(words)
        let phrase = " " + words.joined(separator: " ") + " "
        if !tokens.isDisjoint(with: ["blocked", "waiting", "permission"])
            || [
                "needs input", "need input", "input required", "awaiting input", "needs approval",
                "awaiting approval", "action required", "needs confirmation",
            ].contains(where: { phrase.contains(" \($0) ") })
        {
            return .blocked
        }
        if !tokens.isDisjoint(with: [
            "error", "errors", "errored", "fail", "failed", "failure", "fatal", "crash",
            "crashed", "panic", "panicked", "exception",
        ]) {
            return .error
        }
        if !tokens.isDisjoint(with: ["attention", "warning", "warnings", "warn", "review", "stalled", "stuck"]) {
            return .attention
        }
        if !tokens.isDisjoint(with: [
            "working", "running", "busy", "thinking", "processing", "executing", "generating",
            "streaming", "compiling", "building", "loading", "active",
        ])
            || phrase.contains(" in progress ")
        {
            return .working
        }
        if !tokens.isDisjoint(with: ["done", "complete", "completed", "finished", "succeeded", "success", "successful"])
        {
            return .done
        }
        if !tokens.isDisjoint(with: ["sleep", "sleeping", "asleep", "suspended", "zzz"]) { return .sleeping }
        if !tokens.isDisjoint(with: ["idle", "ready", "standby", "paused", "stopped", "inactive"]) { return .idle }
        return .unknown
    }

    static func summary(_ workspace: ThyraWorkspaceModel.Workspace) -> [(activity: Self, count: Int?)] {
        var counts: [Self: Int] = [:]
        for tab in workspace.tabs {
            for pane in tab.panes where pane.brand != .shell {
                counts[classify(pane.state), default: 0] += 1
            }
        }
        if counts.keys.allSatisfy({ $0 == .unknown }) {
            let fallback = classify(workspace.state)
            if fallback != .unknown && (fallback != .idle || !counts.isEmpty) {
                // The server only reports a category, not the number of matching agents.
                return [(fallback, nil)]
            }
        }
        return allCases.compactMap { activity in counts[activity].map { (activity, $0) } }
    }
}

extension ThyraWorkspaceModel.Pane {
    var brand: PaneBrand { .identify(agentID, display: agent) }

    var agentDescription: String {
        let display = sidebarText(agent ?? "").filter { $0 != "\u{e900}" && $0 != "\u{e901}" }
            .trimmingCharacters(in: .whitespaces)
        return display.isEmpty ? brand.rawValue : display
    }

    /// Suppress bare brand titles, never a task title that merely mentions the brand.
    func sidebarTitle(tab: String) -> String {
        let text = sidebarText(title)
        if text.isEmpty || text == paneID || (brand != .shell && brand != .unknown && PaneBrand.identify(text) == brand)
        {
            return tab
        }
        return text
    }
}
