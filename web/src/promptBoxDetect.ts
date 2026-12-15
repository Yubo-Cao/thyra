import type { AgentKind } from "./agentKind";

/**
 * Finds a coding agent's own prompt box on the rendered terminal screen, so
 * the prompt editor can sit exactly on top of it. Pure: the caller passes the
 * visible rows as text (right-trimmed, one string per row).
 *
 * Layouts were taken from real sessions (fixtures in `promptBoxFixtures/`):
 *
 * Claude Code draws its input between two full-width rules, with footer
 * lines (mode, hints) below the lower rule. Menus and permission prompts
 * indent their `❯` cursor and have no lower rule.
 *
 *     ────────────────────────
 *     ❯ first line of the draft
 *       wrapped or next line
 *     ────────────────────────
 *       ⏸ manual mode on · ? for shortcuts
 *
 * Older Claude Code versions box the input instead (`╭─╮ │ > │ ╰─╯`).
 *
 * Codex puts `›` in column 0 of its composer with continuation lines indented
 * by two spaces, a blank padding row on either side, and up to a few footer
 * rows at the bottom of the screen. Its selection menus (folder trust,
 * command approval) reuse `›` for the selected numbered option.
 *
 *
 *     › first line of the draft
 *       next line
 *
 *       model · cwd
 *       ← for agents · ? for shortcuts
 *
 * Cursor puts `→` in column 2 of a shaded box. Its model and working
 * directory appear beneath the box, with blank rows after them on startup.
 */

/**
 * Screen rows (0-based, inclusive) the agent's input box occupies, and the
 * rows inside it that hold the agent's own input line(s).
 */
export type PromptBoxRegion = {
  top: number;
  bottom: number;
  inputTop: number;
  inputBottom: number;
  /** Inclusive 0-based columns the box covers (defaults to 0..cols-1). */
  leftCol?: number;
  rightCol?: number;
  /** 0-based column offset of the prompt glyph inside the box (default 0). */
  markerCol?: number;
  /** 0-based column offset where input text begins inside the box (default 2). */
  textCol?: number;
  /** Trailing right padding columns inside the box (default 1). */
  rightPadCols?: number;
};

export type PromptBoxScan =
  /** The agent's prompt box is on screen. */
  | { state: "box"; region: PromptBoxRegion }
  /** A supported agent shows something else: a menu, a dialog, history. */
  | { state: "absent" }
  /** No detector for this agent: the editor docks at the pane bottom. */
  | { state: "unsupported" };

// Footer rows below the box: Claude's mode line, hints, and its `?` help.
const MAX_CLAUDE_FOOTER_ROWS = 10;
const MAX_CODEX_FOOTER_ROWS = 4;
const MAX_CURSOR_FOOTER_ROWS = 4;
const CURSOR_MARKER = /^ {2}→(?:\s|$)/;
const CURSOR_SLASH_OPTION = /^(?: {3}→\s+| {5})\//;
// Key hints that only selection menus, forms and dialogs print.
// Codex inline pickers can leave a second, empty input below the hint.
const COMPACT_MENU = /\besc\s+·\s+(?:close|cancel|back)\b/i;
const MENU_HINT =
  /\b(?:enter to (?:confirm|select|continue|submit)|esc to (?:cancel|go back|back|close)|press enter\b|enter (?:continue|select)|esc (?:back|close|cancel)|to navigate\b)/i;
const NUMBERED_OPTION = /^\s*\d+\.\s/;
// A numbered option under a menu's cursor (`❯ 1. Yes`, `› 2. Green`).
const CURSOR_OPTION = /^\s*[❯›>▶►]\s*\d+\.\s/;
// Menus and forms keep their options and hints near the bottom.
const MENU_ROWS = 14;

function isBlank(row: string | undefined): boolean {
  return !row || row.trim() === "";
}

// A rule spans the row; Claude Code may title it (`─── History 3/5 ───`).
function isFullRule(row: string, cols: number): boolean {
  const trimmed = row.trimEnd();
  if (trimmed.length < Math.max(8, Math.floor(cols * 0.8))) return false;
  if (/^─+$/.test(trimmed)) return true;
  return (
    /^─{3}.*─{3}$/.test(trimmed) &&
    trimmed.replace(/[^─]/g, "").length >= cols * 0.6
  );
}

function footerLooksLikeMenu(rows: readonly string[]): boolean {
  return rows.some((row) => MENU_HINT.test(row));
}

/** Rows below `from` hold at most `limit` non-blank rows. */
function footerFits(
  rows: readonly string[],
  from: number,
  limit: number,
): boolean {
  let count = 0;
  for (let row = from; row < rows.length; row++) {
    if (!isBlank(rows[row]) && ++count > limit) return false;
  }
  return true;
}

function detectClaudeRuledBox(
  rows: readonly string[],
  cols: number,
): PromptBoxRegion | null {
  // Claude clips the bottom rule on a short landscape keyboard viewport.
  const last = rows.length - 1;
  if (
    last > 0 &&
    rows.length <= 8 &&
    isFullRule(rows[last - 1], cols) &&
    /^❯(?:\s|$)/.test(rows[last]) &&
    !CURSOR_OPTION.test(rows[last])
  ) {
    return { top: last - 1, bottom: last, inputTop: last, inputBottom: last };
  }
  // The lower rule is the last full-width rule with only footer below it.
  let bottom = -1;
  for (let row = rows.length - 1; row >= 0; row--) {
    if (isFullRule(rows[row], cols)) {
      bottom = row;
      break;
    }
  }
  if (bottom < 2 || !footerFits(rows, bottom + 1, MAX_CLAUDE_FOOTER_ROWS))
    return null;
  let top = -1;
  for (let row = bottom - 1; row >= 0; row--) {
    if (isFullRule(rows[row], cols)) {
      top = row;
      break;
    }
  }
  if (top < 0 || top === bottom - 1) return null;
  if (!/^[❯>!#](?:\s|$)/.test(rows[top + 1])) return null;
  for (let row = top + 2; row < bottom; row++) {
    if (!isBlank(rows[row]) && !rows[row].startsWith("  ")) return null;
  }
  if (footerLooksLikeMenu(rows.slice(bottom + 1))) return null;
  return { top, bottom, inputTop: top + 1, inputBottom: bottom - 1 };
}

function detectClaudeFramedBox(
  rows: readonly string[],
): PromptBoxRegion | null {
  let bottom = -1;
  for (let row = rows.length - 1; row >= 0; row--) {
    if (/^\s*╰─+╯\s*$/.test(rows[row])) {
      bottom = row;
      break;
    }
  }
  if (bottom < 2 || !footerFits(rows, bottom + 1, MAX_CLAUDE_FOOTER_ROWS))
    return null;
  let top = -1;
  for (let row = bottom - 1; row >= 0; row--) {
    if (/^\s*╭─+╮\s*$/.test(rows[row])) {
      top = row;
      break;
    }
    if (!/^\s*│.*│\s*$/.test(rows[row])) return null;
  }
  if (top < 0 || !/^\s*│\s[❯>!#](?:\s|$)/.test(rows[top + 1] ?? ""))
    return null;
  return {
    top,
    bottom,
    inputTop: top + 1,
    inputBottom: bottom - 1,
    leftCol: rows[top].indexOf("╭"),
    rightCol: rows[bottom].lastIndexOf("╯"),
    markerCol: 2,
    textCol: 4,
    rightPadCols: 2,
  };
}

export function detectClaudePromptBox(
  rows: readonly string[],
  cols: number,
): PromptBoxRegion | null {
  return detectClaudeRuledBox(rows, cols) ?? detectClaudeFramedBox(rows);
}

export function detectCodexPromptBox(
  rows: readonly string[],
): PromptBoxRegion | null {
  let row = rows.length - 1;
  while (row >= 0 && isBlank(rows[row])) row--;
  const end = row;
  // Walk up through the footer to the composer, or to its blank padding row.
  while (row >= 0 && !isBlank(rows[row]) && !rows[row].startsWith("›")) row--;
  if (row < 0) return null;
  let blockEnd = end;
  if (isBlank(rows[row])) {
    if (end - row > MAX_CODEX_FOOTER_ROWS) return null;
    if (footerLooksLikeMenu(rows.slice(row + 1, end + 1))) return null;
    blockEnd = row - 1;
    while (blockEnd >= 0 && isBlank(rows[blockEnd])) blockEnd--;
  }
  // Continuation rows are indented; the first row carries the `›` marker.
  let marker = blockEnd;
  while (marker >= 0 && rows[marker].startsWith("  ")) marker--;
  if (marker < 0 || !/^›(?:\s|$)/.test(rows[marker])) return null;
  if (NUMBERED_OPTION.test(rows[marker].slice(1))) return null;
  if (
    rows
      .slice(Math.max(0, marker - 4), marker + 1)
      .some((line) => COMPACT_MENU.test(line))
  )
    return null;
  // Cover the composer's blank padding rows, not the footer.
  const top = marker > 0 && isBlank(rows[marker - 1]) ? marker - 1 : marker;
  const bottom =
    blockEnd < end && isBlank(rows[blockEnd + 1]) ? blockEnd + 1 : blockEnd;
  return { top, bottom, inputTop: marker, inputBottom: blockEnd };
}

export function detectCursorPromptBox(
  rows: readonly string[],
  cols?: number,
): PromptBoxRegion | null {
  let end = rows.length - 1;
  while (end >= 0 && isBlank(rows[end])) end--;
  // A failed request leaves a wrapped error below the normal footer.
  const error = rows.lastIndexOf("  Error: Server error", end);
  if (error > 0 && end - error <= 5 && isBlank(rows[error - 1])) {
    end = error - 1;
    while (end >= 0 && isBlank(rows[end])) end--;
  }
  if (end < 0) return null;

  // With no footer, this walk reaches the marker through any continuation rows.
  let row = end;
  while (row >= 0 && !isBlank(rows[row]) && !CURSOR_MARKER.test(rows[row]))
    row--;
  if (row < 0) return null;

  let blockEnd = end;
  if (isBlank(rows[row])) {
    const footerTop = row + 1;
    if (end - row > MAX_CURSOR_FOOTER_ROWS) return null;
    if (footerLooksLikeMenu(rows.slice(footerTop, end + 1))) return null;
    blockEnd = row - 1;
    while (blockEnd >= 0 && isBlank(rows[blockEnd])) blockEnd--;
    // The footer sits just below the shaded bottom pad and optional separator.
    if (footerTop - blockEnd - 1 > 3) return null;
  }

  let marker = blockEnd;
  while (marker >= 0 && rows[marker].startsWith("    ")) marker--;
  if (marker < 0 || !CURSOR_MARKER.test(rows[marker])) return null;
  if (NUMBERED_OPTION.test(rows[marker].slice(3))) return null;
  if (
    rows.slice(marker + 1, end + 1).some((row) => CURSOR_SLASH_OPTION.test(row))
  )
    return null;

  const inset = cols !== undefined && cols >= 6;
  return {
    top: marker > 0 && isBlank(rows[marker - 1]) ? marker - 1 : marker,
    bottom: Math.min(blockEnd + 1, rows.length - 1),
    inputTop: marker,
    inputBottom: blockEnd,
    ...(inset ? { leftCol: 1, rightCol: cols - 2 } : {}),
    markerCol: inset ? 1 : 2,
    textCol: inset ? 3 : 4,
    rightPadCols: 1,
  };
}

/**
 * Whether the agent's own input holds text. `rows` must have placeholder
 * cells blanked, including Cursor's inverse-video placeholder cell. Text
 * entered directly in the terminal or recalled from history keeps the
 * agent's box visible.
 */
export function agentInputHasText(
  rows: readonly string[],
  region: PromptBoxRegion,
): boolean {
  for (let row = region.inputTop; row <= region.inputBottom; row++) {
    const text = (rows[row] ?? "")
      .replace(/^\s*│?\s?[❯>!#›→]?/, "")
      .replace(/│\s*$/, "");
    if (text.trim()) return true;
  }
  return false;
}

/**
 * Whether the bottom of the screen draws a selection UI: a key hint only
 * menus and forms print (`Enter to confirm`, `↑/↓ to navigate`, `enter to
 * submit answer`), or numbered options with a cursor on one of them. The
 * agent then reads digits, arrows and Enter as choices, not as text.
 */
export function screenShowsSelection(rows: readonly string[]): boolean {
  const recent: string[] = [];
  for (let row = rows.length - 1; row >= 0 && recent.length < MENU_ROWS; row--)
    if (!isBlank(rows[row])) recent.push(rows[row]);
  if (
    footerLooksLikeMenu(recent) ||
    recent.some((line) => COMPACT_MENU.test(line))
  )
    return true;
  return (
    recent.some((row) => CURSOR_OPTION.test(row)) &&
    recent.filter((row) => NUMBERED_OPTION.test(row.replace(/^\s*[❯›>▶►]/, "")))
      .length >= 2
  );
}

/** Scans the visible rows for the prompt box of `agent`. */
export function scanPromptBox(
  agent: AgentKind,
  rows: readonly string[],
  cols: number,
): PromptBoxScan {
  let region: PromptBoxRegion | null;
  if (agent === "claude") region = detectClaudePromptBox(rows, cols);
  else if (agent === "codex") region = detectCodexPromptBox(rows);
  else if (agent === "cursor") region = detectCursorPromptBox(rows, cols);
  else return { state: "unsupported" };
  return region ? { state: "box", region } : { state: "absent" };
}

/** The editor's box in terminal rows and columns. */
export type PromptEditorFrame = {
  /** First covered row; may be above the agent's box when the draft grows. */
  top: number;
  rows: number;
  /** Blank rows above the text, where the agent drew its top rule or padding. */
  padTop: number;
  /** Rows below the text: the agent's bottom rule, holding the send hint. */
  padBottom: number;
  /**
   * Rows the editor grew into above the agent's box (or the dock). The
   * terminal moves up by as many, so the agent's newest output stays in
   * view just above the editor instead of under it.
   */
  lift: number;
  leftCol?: number;
  rightCol?: number;
  markerCol: number;
  textCol: number;
  rightPadCols: number;
};

// The editor grows with its draft to this many text lines, and never past
// this share of the pane, whichever is smaller; then it scrolls inside.
export const PROMPT_EDITOR_MAX_LINES = 8;
export const PROMPT_EDITOR_MAX_SHARE = 0.3;
const DOCK_ROWS = 3;

/**
 * Rows the editor covers for a placement, `textRows` of text and
 * `attachmentRows` of image thumbnails: the agent's box (one text line)
 * when short, growing upward until it reaches the top of the pane.
 */
export function promptEditorFrame(
  placement: PromptEditorPlacement,
  screenRows: number,
  textRows: number,
  attachmentRows = 0,
): PromptEditorFrame | null {
  if (placement.mode === "hidden" || screenRows <= 0) return null;
  const region = placement.mode === "overlay" ? placement.region : undefined;
  const regionTop = region?.top ?? Math.max(0, screenRows - DOCK_ROWS);
  const regionBottom = region?.bottom ?? screenRows - 1;
  const regionRows = regionBottom - regionTop + 1;
  const padTop = region ? region.inputTop - region.top : 1;
  const padBottom = region
    ? Math.max(1, region.bottom - region.inputBottom)
    : 1;
  const chrome = padTop + padBottom + attachmentRows;
  const maxText = Math.max(
    1,
    Math.min(
      PROMPT_EDITOR_MAX_LINES,
      Math.floor(screenRows * PROMPT_EDITOR_MAX_SHARE) - chrome,
    ),
  );
  const desiredRows = Math.max(
    regionRows,
    Math.min(Math.max(1, textRows), maxText) + chrome,
  );
  const rows = Math.min(desiredRows, screenRows);
  const top = Math.max(0, regionBottom + 1 - rows);
  return {
    top,
    rows,
    padTop,
    padBottom,
    lift: Math.max(0, regionTop - top),
    leftCol: region?.leftCol,
    rightCol: region?.rightCol,
    markerCol: region?.markerCol ?? 0,
    textCol: region?.textCol ?? 2,
    rightPadCols: region?.rightPadCols ?? 1,
  };
}

export type PromptEditorPlacement =
  | { mode: "overlay"; region: PromptBoxRegion }
  | { mode: "dock" }
  | { mode: "hidden" };
