import Foundation
import SessionKit
import TerminalKit
import UIKit
import ThyraKit

struct PromptImage: Identifiable {
    let id = UUID()
    let path: String
    let image: UIImage
}

/// Keep in step with promptEditorDecision.ts. A supported TUI with no box
/// has taken the input area for its own UI. Only unsupported shells can dock.
struct PromptScan: Equatable {
    var seen = false
    var box: DetectedPromptBox?
    var frame: CGRect?
    var surface = CGRect.zero
    var menu = false
    var occupied = false

    enum Placement: Equatable { case hidden, overlay, dock }

    func decision(supported: Bool, blocked: Bool) -> (placement: Placement, selection: Bool) {
        if let box {
            // Grok keeps its frame visible during transcript selection.
            if occupied || (box.kind == .claudeFramed && box.selectionActive) { return (.hidden, true) }
            return (.overlay, blocked && menu)
        }
        if supported { return (.hidden, blocked || menu || seen) }
        if blocked || menu { return (.hidden, true) }
        return (.dock, false)
    }
}

extension OpenTerminal {
    var grid: TerminalViewController? {
        guard let grid = controller as? TerminalViewController, grid.session === session else { return nil }
        return grid
    }

    var promptDecision: (placement: PromptScan.Placement, selection: Bool) {
        let supported = [PaneBrand.claude, .codex, .cursor, .grok].contains(PaneBrand.identify(voiceAgent))
        // SSH has no agent metadata. A disappeared box must yield focus,
        // but a subsequent explicit Compose can still dock in the shell.
        return prompt.decision(supported: supported, blocked: agent == "blocked")
    }

    /// The prompt Claude suggests, which the empty composer over its box offers.
    var promptSuggestion: String {
        guard let box = prompt.box, agent != "working", composerDraft.isEmpty, !promptDecision.selection else { return "" }
        return box.suggestion
    }

    var canCompose: Bool { !ended && composerMode != .off && promptDecision.placement != .hidden }

    var isComposerVisible: Bool {
        guard canCompose, !dictatingToPane, !gridFocused || requestComposerFocus else { return false }
        return composerOpen ?? (composerMode == .automatic && promptDecision.placement == .overlay)
    }

    var hideReason: StaticString {
        if ended { return "ended" }
        if composerMode == .off { return "off" }
        if dictatingToPane { return "dictation" }
        if gridFocused { return "grid" }
        if prompt.occupied { return "agent-text" }
        if prompt.menu { return "menu" }
        if prompt.box == nil && prompt.seen { return "absent" }
        return "closed"
    }

    func gridFocusChanged(_ focused: Bool) {
        guard gridFocused != focused else { return }
        gridFocused = focused
        if focused {
            keyboardDismissed = false
            requestComposerFocus = false
            composerEditing = false
            if composerOpen == true { composerOpen = nil }
        }
    }

    func compose() {
        guard canCompose else { return }
        keyboardDismissed = false
        dictatingToPane = false
        requestComposerFocus = true
        composerOpen = true
    }

    func scanPrompt(leftAlternate: Bool = false) {
        let box = screenSummary?.promptBox
        let menu = PromptBoxDetector.screenShowsSelection(rows: screenSummary?.rows ?? [], belowRow: nil)
        let occupied = box?.isEmpty == false
        let keyboardActive = keyboardTransitionUntil.map { $0 > .now } ?? false
        let exitSend = outbox.entries.last.map {
            $0.text.trimmingCharacters(in: .whitespacesAndNewlines)
                .range(of: #"^/(?:exit|quit|q)\b"#, options: [.regularExpression, .caseInsensitive]) != nil
        } ?? false
        // Leaving the alternate screen, exiting the agent/pane, or sending an
        // exit command drops the overlay immediately rather than lingering.
        let immediateDrop = box == nil && (leftAlternate || ended || voiceAgent == nil || exitSend)
        // Never restart a deadline on streaming output. A resize can briefly
        // clear the canvas, and our own send echoes through the agent's box.
        let transient = !immediateDrop && prompt.box != nil && !prompt.occupied && !menu && (
            occupied || (box == nil && (keyboardActive || outbox.lastAttempt != nil))
        )
        if transient {
            guard promptSettle == nil else { return }
            var until = occupied
                ? ContinuousClock.now + .milliseconds(250)
                : ContinuousClock.now
            if !occupied, let keyboardTransitionUntil, keyboardTransitionUntil > .now {
                until = max(until, keyboardTransitionUntil)
            }
            if let attempt = outbox.lastAttempt {
                until = max(until, attempt + .milliseconds(occupied ? 1500 : 250))
            }
            if until <= .now {
                commitPrompt()
                return
            }
            promptSettle = Task { [weak self] in
                do { try await Task.sleep(until: until, clock: .continuous) } catch { return }
                guard let self else { return }
                if screenSummary?.promptBox == nil, let keyboardTransitionUntil, keyboardTransitionUntil > .now {
                    promptSettle = nil
                    scanPrompt()
                } else { commitPrompt() }
            }
        } else { commitPrompt() }
    }

    func commitPrompt() {
        promptSettle?.cancel()
        promptSettle = nil
        let wasHidden = promptDecision.placement == .hidden
        let box = screenSummary?.promptBox
        let next = PromptScan(seen: box != nil || (voiceAgent != nil && prompt.seen), box: box,
                              frame: screenSummary?.promptBoxFrame, surface: grid?.visibleSurface ?? .zero,
                              menu: PromptBoxDetector.screenShowsSelection(rows: screenSummary?.rows ?? [], belowRow: nil),
                              occupied: box?.isEmpty == false)
        let lostBox = prompt.box != nil && box == nil && voiceAgent == nil
        if lostBox {
            composerOpen = nil
        }
        if next != prompt { prompt = next }
        if dictatingToPane && next.occupied { dictatingToPane = false }
        let becameHidden = !wasHidden && promptDecision.placement == .hidden
        if lostBox || becameHidden || (promptDecision.placement == .hidden && composerEditing) {
            requestComposerFocus = false
            if let grid, !grid.inputSuspended, !grid.isFinding,
               composerEditing || (!keyboardDismissed && grid.activeTile.hasHardwareKeyboard && !grid.anotherTextInputIsFocused) {
                grid.focusKeyboard()
            }
        }
    }

    func insertImages(_ paths: [String], caption: String? = nil, chips: [PromptImage]) {
        var content = draftSync?.content ?? DraftContent(text: composerDraft)
        var text = draftSync == nil ? paths.map(PaneImage.quote).joined(separator: " ") : content.attach(paths)
        if let caption, !caption.isEmpty { text += " " + caption }
        insertDraft(text, separate: true, images: content.images)
        thumbnails += chips
    }

    func insertDraft(_ text: String, separate: Bool = false, images: [ThyraRPC.DraftImage]? = nil) {
        let range = draftSelection.flatMap { Range($0, in: composerDraft) } ?? composerDraft.endIndex..<composerDraft.endIndex
        let before = composerDraft[..<range.lowerBound]
        let after = composerDraft[range.upperBound...]
        let leading = separate && before.last?.isWhitespace == false ? " " : ""
        let trailing = separate && after.first?.isWhitespace != true ? " " : ""
        let text = leading + text + trailing
        let offset = range.lowerBound.utf16Offset(in: composerDraft)
        let result = composerDraft.replacingCharacters(in: range, with: text)
        if let draftSync, let images { draftSync.edit(.init(text: result, images: images)) }
        else { composerDraft = result }
        draftSelection = NSRange(location: offset + text.utf16.count, length: 0)
    }

    /// Decide once at mic-down. Upload latency or a later focus change must
    /// never redirect the transcript to the other input.
    func beginDictation() -> Bool {
        if isComposerVisible && !composerDraft.isEmpty { return true }
        dictatingToPane = true
        if composerEditing { grid?.focusKeyboard() }
        return false
    }

    func insertTranscript(_ text: String, forDraft: Bool) async throws {
        guard !ended else { throw CancellationError() }
        if forDraft { insertDraft(text) }
        else if let pane = session.backend as? ThyraSession { try await pane.insertTranscript(text) }
        else { await session.send(Data(text.utf8)) }
    }

    func forwardPromptKey(_ key: TerminalKey) {
        guard let grid, !grid.inputSuspended else { return }
        grid.focusKeyboard()
        grid.forwardKey(key)
    }
}
