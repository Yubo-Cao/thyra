import type { PromptBoxScan, PromptEditorPlacement } from "termglide/agents";
import type { TerminalEngine } from "./terminalEngine";

/** History can contain perfectly formed older boxes, menus and suggestions. */
export function livePromptRows(term: TerminalEngine): string[] | null {
  const buffer = term.buffer.active;
  const top = buffer.viewportY;
  if (buffer.type !== "alternate" && top < buffer.baseY) return null;
  const rows: string[] = [];
  for (let row = 0; row < term.rows; row++)
    rows.push(buffer.getLine(top + row)?.translateToString(true) ?? "");
  return rows;
}

/** What the prompt editor knows about its pane at one scan. */
export type PromptEditorSituation = {
  /** The agent's prompt box on the visible screen. */
  scan: PromptBoxScan;
  /** The box has been found since the editor opened. */
  boxSeen: boolean;
  /** The agent's own box holds text (recalled history, a slash command). */
  agentHasText: boolean;
  /** Herdr's agent status for the pane (`blocked` for approvals and questions). */
  status: string | undefined;
  /** The screen draws a menu, form or numbered choice (screenShowsSelection). */
  menu: boolean;
};

export type PromptEditorDecision = {
  placement: PromptEditorPlacement;
  /**
   * The pane is asking for a choice: an empty editor passes digits, y/n,
   * arrows, Enter, Esc and Tab to it instead of typing them.
   */
  selection: boolean;
};

/**
 * Where the editor goes, and whether it yields choice keys, for one scan.
 * The editor stands in for the agent's own input box only while that box is
 * on screen and empty. Anything else the agent draws there (a permission
 * prompt, a question form, a picker, recalled text, a slash command) gets
 * the keyboard: the editor hides and focus returns to the terminal. The
 * editor stays hidden while a supported agent has no visible box. Bottom
 * docking is reserved for unsupported scans when no choice is pending.
 */
export function decidePromptEditor({
  scan,
  boxSeen,
  agentHasText,
  status,
  menu,
}: PromptEditorSituation): PromptEditorDecision {
  const blocked = status === "blocked";
  if (scan.state === "box") {
    if (agentHasText || scan.transcriptFocused)
      return { placement: { mode: "hidden" }, selection: true };
    // A stale status alone must not swallow the first digit of a prompt, so
    // a box still on screen yields keys only when a choice is drawn too.
    return {
      placement: { mode: "overlay", region: scan.region },
      selection: blocked && menu,
    };
  }
  if (scan.state === "absent")
    return {
      placement: { mode: "hidden" },
      selection: blocked || menu || boxSeen,
    };
  if (blocked || menu)
    return { placement: { mode: "hidden" }, selection: true };
  return { placement: { mode: "dock" }, selection: false };
}
