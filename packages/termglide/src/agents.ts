import { columns, isHint, type TerminalCell } from "./cells.js";

/** Inclusive viewport rows and columns. Text and marker offsets are relative to leftCol. */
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
  | { state: "box"; region: PromptBoxRegion; transcriptFocused?: true }
  /** A supported agent shows something else: a menu, a dialog, history. */
  | { state: "absent" }
  /** No detector for this agent: the editor docks at the pane bottom. */
  | { state: "unsupported" };

// Footer rows below the box: Claude's mode line, hints, and its `?` help.
const MAX_CLAUDE_FOOTER_ROWS = 10;
const MAX_COMPOSER_FOOTER_ROWS = 4;

const CURSOR_SLASH_OPTION = /^(?: {3}→\s+| {5})\//;
// The unified picker is *above* the still-visible composer, between rules.
const GROK_OPTION = /^\s*(?:│\s*)?❯\s+\/[\w-]+(?:\s{2,}[^\s│]|$)/;
// Key hints that only selection menus, forms and dialogs print.
// Codex inline pickers can leave a second, empty input below the hint.
const COMPACT_MENU = /\besc\s+·\s+(?:close|cancel|back)\b/i;
const MENU_HINT =
  /\b(?:enter to (?:confirm|select|continue|submit)|esc to (?:cancel|go back|back|close)|press enter\b|enter (?:continue|select)|esc (?:back|close|cancel)|enter:(?:confirm|select)|esc:(?:cancel|close)|to navigate\b)/i;
const CURSOR_OPTION = /^\s*(?:│\s*)?[❯›>▶►▸●→»➜]\s*\d+[.)](?:\s|$)/;
const APPROVAL =
  /(?:[[(]\s*[yn]\s*\/\s*[yn]\s*[\])]|\byes\s*\/\s*no\b|\ballow\s*\/\s*deny\b|do you trust the contents of this directory\?|yes, proceed\b|no, quit\b|❯\s+(?:allow (?:once|always)|deny)\b)/i;
const STATUS =
  /\[(?:unified|stop|↓)\]$|^\s*(?:[⏸⏵]|ctrl\+[yg] to (?:paste|edit)|[●◐] .+ · \/effort|\? for shortcuts|← for agents|(?:gpt-|codex\b|gemini\b|model\b|claude\b|grok\b).* · |Shift\+Tab:mode|Space:prompt|Enter:send\b|▼$|⚠ .*f2 to view|✻ .* · done \d+:\d+|\d{1,2}:\d{2} [ap]m$)/i;
// Menus and forms keep their options and hints near the bottom.
const MENU_ROWS = 14;

function isBlank(row: string | undefined): boolean {
  return !row || row.trim() === "";
}

/**
 * A rule spans the row. Claude Code titles it (`─── History 3/5 ───`) and puts
 * a named session at its right end (`────── my-session ──`), which can take
 * most of a phone's width and may be wide characters.
 */
function isFullRule(row: string, cols: number): boolean {
  const trimmed = row.trimEnd();
  if (!/^─{2}(?:.*─)?$/.test(trimmed)) return false;
  if (columns(trimmed) < Math.max(8, Math.floor(cols * 0.8))) return false;
  return /^─+$/.test(trimmed) || /^─{2,} \S.* ─+$/.test(trimmed);
}

const EXIT_FOOTER =
  /\bto continue this session, run\b|\bresume this session with:|^token usage:\s*total=/i;

function footerLooksLikeMenu(rows: readonly string[]): boolean {
  return rows.some((row) => MENU_HINT.test(row));
}

function footerLooksLikeExit(rows: readonly string[]): boolean {
  return rows.some((row) => EXIT_FOOTER.test(row.trim()));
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
  if (
    bottom < 2 ||
    !footerFits(rows, bottom + 1, MAX_CLAUDE_FOOTER_ROWS) ||
    footerLooksLikeExit(rows.slice(bottom + 1))
  )
    return null;
  let top = -1;
  for (let row = bottom - 1; row >= 0; row--) {
    if (isFullRule(rows[row], cols)) {
      top = row;
      break;
    }
  }
  if (top < 0 || top === bottom - 1) return null;
  // A tall prompt scrolls inside its box and names the rows above it.
  const scrolled = /^─+ ↑ \d+ more ─+$/.test(rows[top].trimEnd());
  if (
    CURSOR_OPTION.test(rows[top + 1]) ||
    !(/^[❯>!#](?:\s|$)/.test(rows[top + 1]) || scrolled)
  )
    return null;
  if (
    scrolled &&
    !isBlank(rows[top + 1]) &&
    !/^(?:[❯>!#]| {2})/.test(rows[top + 1])
  )
    return null;
  for (let row = top + 2; row < bottom; row++) {
    if (!isBlank(rows[row]) && !rows[row].startsWith("  ")) return null;
  }
  if (footerLooksLikeMenu(rows.slice(bottom + 1))) return null;
  return { top, bottom, inputTop: top + 1, inputBottom: bottom - 1 };
}

const FRAME_TOP = /^ *[╭┌]─+(?: \S.* ─+)?[╮┐] *$/;
const FRAME_BOTTOM = /^ *[╰└]─+(?: \S.* ─+)?[╯┘] *$/;

function detectFramedBox(
  rows: readonly string[],
  cols?: number,
): PromptBoxRegion | null {
  let bottom = -1;
  for (let row = rows.length - 1; row >= 0; row--) {
    if (FRAME_BOTTOM.test(rows[row])) {
      bottom = row;
      break;
    }
  }
  if (
    bottom < 2 ||
    !footerFits(rows, bottom + 1, MAX_CLAUDE_FOOTER_ROWS) ||
    footerLooksLikeExit(rows.slice(bottom + 1))
  )
    return null;
  if (screenShowsSelection(rows, bottom)) return null;
  let top = -1;
  for (let row = bottom - 1; row >= 0; row--) {
    if (FRAME_TOP.test(rows[row])) {
      top = row;
      break;
    }
    if (!/^ *│.*│ *$/.test(rows[row])) return null;
  }
  if (
    top < 0 ||
    top + 1 === bottom ||
    CURSOR_OPTION.test(rows[top + 1]) ||
    screenShowsSelection(rows.slice(top, bottom))
  )
    return null;
  const head = rows[top].trimEnd();
  const foot = rows[bottom].trimEnd();
  const leftCol = head.search(/[╭┌]/);
  const rightCol = columns(foot) - 1;
  const corners = head[leftCol] + head.at(-1) + foot[leftCol] + foot.at(-1);
  if (
    foot.search(/[╰└]/) !== leftCol ||
    (corners !== "╭╮╰╯" && corners !== "┌┐└┘") ||
    rightCol - leftCol < 6 ||
    (cols !== undefined && rightCol >= cols) ||
    columns(head) !== rightCol + 1 ||
    !/^ *│\s[❯>!#›→»➜]\s/.test(rows[top + 1]) ||
    (/^ *│ ❯ \//.test(rows[top + 1]) &&
      rows
        .slice(Math.max(0, top - MENU_ROWS), top)
        .some((r) => GROK_OPTION.test(r) || /^ *❯ \//.test(r))) ||
    /─ (?:welcome|approval|permissions?|trust|select|choose|commands?)\b/i.test(
      head,
    )
  )
    return null;
  // Grok Build 2.0.31 pads both soft wraps and explicit newlines to the
  // first text cell. A second marker is an option, not another input row.
  for (let row = top + 1; row < bottom; row++) {
    const line = rows[row];
    if (
      line.indexOf("│") !== leftCol ||
      columns(line.trimEnd()) !== rightCol + 1 ||
      (row > top + 1 && !/^\s*│\s{3}/.test(line))
    )
      return null;
  }
  return {
    top,
    bottom,
    inputTop: top + 1,
    inputBottom: bottom - 1,
    leftCol,
    rightCol,
    markerCol: 2,
    textCol: 4,
    rightPadCols: 2,
  };
}

export function detectClaudePromptBox(
  rows: readonly string[],
  cols: number,
): PromptBoxRegion | null {
  return detectClaudeRuledBox(rows, cols) ?? detectFramedBox(rows, cols);
}

function composer(
  rows: readonly string[],
  cursor: boolean,
  cols?: number,
  cursorRow = -1,
): PromptBoxRegion | null {
  let end = rows.length - 1;
  while (end >= 0 && isBlank(rows[end])) end--;
  if (cursor) {
    const error = rows.lastIndexOf("  Error: Server error", end);
    if (error > 0 && end - error <= 5 && isBlank(rows[error - 1])) {
      end = error - 1;
      while (end >= 0 && isBlank(rows[end])) end--;
    }
  }
  let marker = end;
  while (marker >= 0 && !/^(?:›|(?:  )?→)/.test(rows[marker])) marker--;
  if (marker < 0) return null;
  const line = rows[marker];
  const pattern = cursor ? /^(?:  )?→(?:\s|$)/ : /^›(?:\s|$)/;
  if (!pattern.test(line) || CURSOR_OPTION.test(line)) return null;
  if (cursor) {
    if (rows.slice(marker + 1).some((r) => CURSOR_SLASH_OPTION.test(r)))
      return null;
  } else if (
    rows
      .slice(Math.max(0, marker - 4), marker + 1)
      .some((r) => COMPACT_MENU.test(r))
  )
    return null;

  const left = line.startsWith("  →") ? 4 : 2;
  const indent = " ".repeat(left);
  let last = marker;
  const text = (row: number) =>
    rows[row].startsWith(indent) &&
    !isBlank(rows[row]) &&
    !STATUS.test(rows[row]);
  while (last < end && text(last + 1)) last++;
  // Cursor's edges enclose the prompt, blank lines and all.
  const edge = cursor
    ? rows.findIndex((r, i) => i > marker && /^ ?▀{8,}$/.test(r.trimEnd()))
    : -1;
  if (edge > 0 && /^ ?▄{8,}$/.test(rows[marker - 1]?.trimEnd() ?? ""))
    last = edge - 1;
  // Blank lines belong to the prompt when the cursor stands below them.
  if (!cursor && cursorRow > last && cursorRow < rows.length) {
    let row = last + 1;
    while (row <= cursorRow && (isBlank(rows[row]) || text(row))) row++;
    if (row > cursorRow) last = cursorRow;
    while (last < end && text(last + 1)) last++;
  }
  // Cursor's box has edges of half blocks; before, it was only shaded.
  const pad = (r: string) =>
    isBlank(r) ||
    (cursor
      ? /^ ?(?:▄{8,}|▀{8,})$/.test(r.trimEnd())
      : isFullRule(r, cols ?? r.trimEnd().length));
  const top = marker > 0 && pad(rows[marker - 1]) ? marker - 1 : marker;
  let bottom = last;
  if (last < end) {
    if (pad(rows[last + 1])) bottom++;
    else if (!STATUS.test(rows[last + 1])) return null;
    let footer = bottom + 1;
    while (footer <= end && isBlank(rows[footer])) footer++;
    if (
      (cursor && footer - last - 1 > 3) ||
      end - footer + 1 > MAX_COMPOSER_FOOTER_ROWS ||
      footerLooksLikeMenu(rows.slice(footer, end + 1)) ||
      footerLooksLikeExit(rows.slice(footer, end + 1))
    )
      return null;
  } else if (cursor && last + 1 < rows.length) bottom++;
  const region = { top, bottom, inputTop: marker, inputBottom: last };
  if (!cursor) return region;
  const inset = left === 4 && cols !== undefined && cols >= 6 ? 1 : 0;
  return {
    ...region,
    ...(inset ? { leftCol: 1, rightCol: cols! - 2 } : {}),
    markerCol: left - inset - 2,
    textCol: left - inset,
    rightPadCols: 1,
  };
}

export function detectCodexPromptBox(
  rows: readonly string[],
  cols?: number,
  cursorRow?: number,
) {
  return composer(rows, false, cols, cursorRow);
}
export function detectCursorPromptBox(rows: readonly string[], cols?: number) {
  return detectFramedBox(rows, cols) ?? composer(rows, true, cols);
}
export const detectGrokPromptBox = detectCursorPromptBox;

/**
 * Whether the agent's own input holds text. `rows` must have placeholder
 * cells blanked, including Cursor's inverse-video placeholder cell. Text
 * entered directly in the terminal or recalled from history keeps the
 * agent's box visible.
 */
export function agentInputHasText(
  rows: readonly string[],
  region: PromptBoxRegion,
  cursorCol?: number,
): boolean {
  for (let row = region.inputTop; row <= region.inputBottom; row++) {
    let text = rows[row] ?? "";
    if (row === region.inputTop)
      text = text.replace(/^\s*│?\s?[❯>!#›→»➜]?/, "");
    else if (region.rightPadCols === 2) text = text.replace(/^\s*│/, "");
    text = text.replace(/│\s*$/, "");
    // Unified can paint its fixed hint as ordinary RGB instead of dim.
    if (
      row === region.inputTop &&
      region.rightPadCols === 2 &&
      cursorCol !== undefined &&
      cursorCol <= (region.leftCol ?? 0) + 4 &&
      text.trim() === "Build anything"
    )
      continue;
    if (text.trim()) return true;
  }
  return false;
}

/**
 * The next prompt that Claude Code suggests, dim, in its empty input, or "".
 * Its fixed hints are not suggestions: Tab does not enter them. `undimmed`
 * holds the input rows as for agentInputHasText.
 */
export function agentSuggestion(
  rows: readonly string[],
  undimmed: readonly string[],
  region: PromptBoxRegion,
): string {
  const framed = region.rightPadCols === 2;
  const left = (region.leftCol ?? 0) + (region.textCol ?? 2);
  if (
    !/[❯>]/.test(rows[region.inputTop]?.[left - 2] ?? "") ||
    agentInputHasText(undimmed, region)
  )
    return "";
  let text = "";
  for (let row = region.inputTop; row <= region.inputBottom; row++) {
    const line = rows[row] ?? "";
    const part = (framed ? line.replace(/│\s*$/, "") : line).slice(left).trim();
    // Wrapped at a space, except between wide characters.
    const joined = columns(text.slice(-1)) > 1 && columns(part[0] ?? "") > 1;
    text += (text && part && !joined ? " " : "") + part;
  }
  return PLACEHOLDER.test(text) ? "" : text;
}

/** Limit checks to the current prompt when old approvals remain in history. */
export function screenShowsSelection(rows: readonly string[], belowRow = -1) {
  let count = 0;
  for (
    let i = rows.length - 1;
    i > belowRow && i >= 0 && count < MENU_ROWS;
    i--
  ) {
    const line = rows[i];
    if (isBlank(line)) continue;
    if (
      MENU_HINT.test(line) ||
      COMPACT_MENU.test(line) ||
      GROK_OPTION.test(line) ||
      CURSOR_OPTION.test(line) ||
      APPROVAL.test(line)
    )
      return true;
    count++;
  }
  return false;
}

// The frame stays pinned while Space, Enter and arrows belong to the
// transcript. Keep the geometry but yield both the editor and local echo.
function transcriptFocused(rows: readonly string[], box: PromptBoxRegion) {
  return (
    box.rightPadCols === 2 &&
    rows.slice(box.bottom + 1).some((r) => /^\s*Space:prompt\b/i.test(r))
  );
}

export interface ScanPromptBoxOptions {
  cursorRow?: number;
  cursorVisible?: boolean;
}

/** Scans the visible rows for the prompt box of `agent`. */
export function scanPromptBox(
  agent: string,
  rows: readonly string[],
  cols: number,
  options?: ScanPromptBoxOptions,
): PromptBoxScan {
  let region: PromptBoxRegion | null;
  if (agent === "claude") region = detectClaudePromptBox(rows, cols);
  else if (agent === "codex")
    region = detectCodexPromptBox(rows, cols, options?.cursorRow);
  else if (
    agent === "cursor" ||
    agent === "cursor-agent" ||
    agent === "grok" ||
    agent === "grok-build" ||
    agent === "grok-agent"
  )
    region = detectCursorPromptBox(rows, cols);
  else return { state: "unsupported" };
  if (
    region &&
    options?.cursorVisible &&
    options.cursorRow !== undefined &&
    options.cursorRow > region.bottom
  )
    return { state: "absent" };
  if (region && transcriptFocused(rows, region))
    return { state: "box", region, transcriptFocused: true };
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

/** Strip dim hints, including a first glyph shown in inverse or resolved RGB. */
export function undimmedLine(cells: readonly TerminalCell[]) {
  const visible = cells.filter((c) => c.width > 0);
  return visible
    .map((cell, i) => {
      return isHint(visible, i) ? " ".repeat(cell.width) : cell.text || " ";
    })
    .join("")
    .trimEnd();
}

export interface DetectedPromptBox extends PromptBoxRegion {
  /** Geometry, not agent identity: claudeFramed also covers unified Grok. */
  kind: "claudeRuled" | "claudeFramed" | "codex" | "cursor";
  /** Half-open input columns in the viewport. */
  inputLeft: number;
  inputRight: number;
  promptChar: string;
  currentText: string;
  isEmpty: boolean;
  /** What the agent suggests to send next, when styled rows are given. */
  suggestion: string;
  /** A menu or transcript selection owns the keyboard instead of the input. */
  selectionActive: boolean;
  /** The last row below the box that shows anything, and the blank rows left. */
  footer: number;
  room: number;
}

export interface DetectOptions {
  cols?: number;
  cursorRow: number;
  cursorCol: number;
  /** Whether the terminal's own cursor is visible (rejects stale boxes above a live shell prompt). */
  cursorVisible?: boolean;
  /** Optional styled rows indexed by viewport row, with placeholders removed. */
  undimmed?: readonly string[];
}

const PLACEHOLDER =
  /^(?:try ["“].+["”]|ask anything(?:\.{3}|…)?|ask codex to do anything|(?:plan, search, )?build anything|add a follow-up(?:\s+ctrl\+c to stop)?|press (?:up|↑) to .+|message @.+)$/i;

/** What stands below the box: its last row, and the blank rows after it. */
function footerOf(rows: readonly string[], bottom: number) {
  let footer = rows.length - 1;
  while (footer > bottom && !rows[footer]) footer--;
  return { footer, room: rows.length - 1 - footer };
}

export function detectPromptBox(
  screen: readonly string[],
  { cursorRow, cursorCol, cols, cursorVisible, undimmed }: DetectOptions,
): DetectedPromptBox | null {
  const rows = screen.map((line) => line.trimEnd());
  const width =
    cols ?? rows.reduce((n, line) => Math.max(n, columns(line)), cursorCol);
  const box =
    detectClaudePromptBox(rows, width) ??
    detectCodexPromptBox(rows, width, cursorRow) ??
    composer(rows, true, width);
  if (!box) return null;
  if (cursorVisible && cursorRow > box.bottom) return null;
  const inputLeft = (box.leftCol ?? 0) + (box.textCol ?? 2);
  const inputRight = Math.max(
    inputLeft,
    (box.rightCol ?? width - 1) + 1 - (box.rightPadCols ?? 1),
  );
  const promptChar = rows[box.inputTop][inputLeft - 2];
  const framed = box.rightPadCols === 2;
  const lines: string[] = [];
  for (let i = box.inputTop; i <= box.inputBottom; i++) {
    const line = undimmed?.[i] ?? rows[i];
    lines.push(
      (framed ? line.replace(/│\s*$/, "") : line).slice(inputLeft).trimEnd(),
    );
  }
  let currentText = lines.join("\n");
  if (
    (!undimmed || (framed && currentText === "Build anything")) &&
    (cursorRow !== box.inputTop || cursorCol <= inputLeft) &&
    PLACEHOLDER.test(currentText)
  )
    currentText = "";
  return {
    ...box,
    kind: framed
      ? "claudeFramed"
      : promptChar === "›"
        ? "codex"
        : promptChar === "→"
          ? "cursor"
          : "claudeRuled",
    inputLeft,
    inputRight,
    promptChar,
    currentText,
    isEmpty: !currentText.trim(),
    suggestion: undimmed ? agentSuggestion(rows, undimmed, box) : "",
    selectionActive:
      transcriptFocused(rows, box) ||
      screenShowsSelection(rows, box.inputTop - 1),
    ...footerOf(rows, box.bottom),
  };
}

export function extractRecentOutput(
  rows: readonly string[],
  aboveBox?: Pick<PromptBoxRegion, "top"> | null,
) {
  const lines = rows
    .slice(0, Math.max(0, aboveBox?.top ?? rows.length))
    .map((line) => line.trimEnd());
  while (lines.length && (!lines.at(-1) || STATUS.test(lines.at(-1)!)))
    lines.pop();
  let start = lines.findIndex(Boolean);
  if (start < 0) return "";
  if (
    start < 3 &&
    (/\[Dashboard\]$/.test(lines[start]) ||
      (/^\s*~\//.test(lines[start]) &&
        lines
          .slice(start, start + 7)
          .some((line) => /Grok Build\s+\d/.test(line))))
  )
    start = lines.findIndex((line, i) => i > start && !!line);
  if (start < 0) return "";
  if (FRAME_TOP.test(lines[start])) {
    const end = lines.findIndex((line) => FRAME_BOTTOM.test(line));
    if (
      end > start &&
      lines
        .slice(start, end)
        .some((line) =>
          /welcome to claude code|openai codex|update available!|grok build\s+v?\d/i.test(
            line,
          ),
        )
    ) {
      start = end + 1;
      while (start < lines.length && !lines[start]) start++;
    }
  }
  if (
    /^\s*(?:[▐▛▜▝▀█ ]*Claude Code v|[▐▛▜▝▀█]+ |>?_? ?OpenAI Codex\b|Cursor Agent\s*$|Grok Build(?:\s+v?\d|$))/i.test(
      lines[start],
    )
  ) {
    start++;
    while (
      /^\s*(?:[▐▛▜▝▀█]|v\d|permissions:|tip: type \/|[~/]\S+|claude max)/i.test(
        lines[start],
      )
    )
      start++;
  }
  const output: string[] = [];
  let fence = "";
  for (const line of lines.slice(start)) {
    const trimmed = line.trimStart();
    if (fence) {
      if (trimmed.startsWith(fence)) fence = "";
    } else {
      if (/^[─━═▔│╭╮╰╯┌┐└┘┬┴┼]+$/.test(trimmed) || (!line && !output.at(-1)))
        continue;
      if (/^(?:```|~~~)/.test(trimmed)) fence = trimmed.slice(0, 3);
    }
    output.push(line);
  }
  if (output.at(-1) === "") output.pop();
  return output.join("\n");
}
