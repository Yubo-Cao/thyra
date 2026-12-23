import {
  screenShowsSelection,
  type PromptBoxRegion,
  type DetectedPromptBox,
} from "./agents.js";
import { isHint, graphemes, cellWidth, type TerminalCell } from "./cells.js";
export { cellWidth, columns, type TerminalCell } from "./cells.js";

export type EchoMode = "auto" | "automatic" | "always" | "on" | "off";
export function echoEnabled(
  mode: EchoMode,
  rttMs: number | null | undefined,
  previous = false,
) {
  if (mode === "on" || mode === "always") return true;
  if (mode === "off" || rttMs == null) return false;
  return previous ? rttMs >= 40 : rttMs > 60;
}

export interface EchoSnapshot {
  row: number;
  col: number;
  cols: number;
  cells: readonly TerminalCell[];
  cursorVisible: boolean;
  kind: "agent" | "shell";
  box?:
    | (PromptBoxRegion &
        Partial<
          Pick<
            DetectedPromptBox,
            "selectionActive" | "inputLeft" | "inputRight"
          >
        >)
    | null;
  alternateScreen?: boolean;
  mouseReporting?: boolean;
}
export interface EchoOverlay {
  row: number;
  col: number;
  text: string;
  width: number;
  eraseCols: number;
  cursorCol: number;
  blockCursor: boolean;
}

const SECRET =
  /password|passphrase|secret|token|\b(?:pin|otp|sudo)\b|verification\s+code/i;
const SHELL =
  /(?:^|\S)[$#%>❯›][ \u00a0]|(?:^|\s)[❯›][ \u00a0]|^(?=[^\n]*[~/@:])(?:[\w.~/@:()[\]*+-]+\s+){1,5}[$#%] /u;
const AGENT = /^\s*(?:│\s)?[›❯→>!#][ \u00a0]/u;
const MIN_QUEUE_LIMIT = 64;

type Glyph = Pick<TerminalCell, "text" | "width">;
type Prefix = { text: string; col: number };
type Line = Prefix & {
  row: number;
  cols: number;
  agent: boolean;
  blockCursor: boolean;
  floor: number;
  right: number;
  continuation: boolean;
  glyphs: Glyph[];
};

function read(snapshot: EchoSnapshot): Line | null {
  const { row, col, cols, kind, box, cursorVisible } = snapshot;
  const agent = kind === "agent";
  if (row < 0 || col < 0 || col >= cols || box?.selectionActive) return null;
  if (
    !agent &&
    (!cursorVisible || snapshot.alternateScreen || snapshot.mouseReporting)
  )
    return null;
  if (box && (row < box.inputTop || row > box.inputBottom)) return null;
  const inputLeft = box?.inputLeft ?? (box?.leftCol ?? 0) + (box?.textCol ?? 2);
  let right = box
    ? (box.inputRight ??
      (box.rightCol ?? cols - 1) + 1 - (box.rightPadCols ?? 1))
    : cols - 1;
  right = Math.min(right, cols - 1);
  const cells = snapshot.cells.filter((c) => c.width > 0);
  const glyphs: Glyph[] = [];
  let x = 0,
    text = "",
    gap = 0,
    blockCursor = false;
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    const ch = (cell.text || " ").normalize();
    if (x < col) {
      if (x + cell.width > col) return null;
      text += ch;
      glyphs.push({ text: ch, width: cell.width });
    } else {
      if (x === col) blockCursor = !cursorVisible && cell.inverse;
      if (x >= right && box?.rightPadCols === 2 && ch === "│") break;
      if (!ch.trim()) gap += cell.width;
      else if (cell.muted || (x === col && isHint(cells, i))) gap = 0;
      else {
        // A separated right prompt is safe up to its first occupied column.
        if (
          gap < 3 ||
          SECRET.test(
            cells
              .slice(i)
              .map((c) => c.text)
              .join(""),
          )
        )
          return null;
        right = Math.min(right, x - 1);
        break;
      }
    }
    x += cell.width;
  }
  if (!cursorVisible && !blockCursor) return null;
  // A host may omit trailing blanks, including an echoed space.
  for (; x < col; x++) {
    text += " ";
    glyphs.push({ text: " ", width: 1 });
  }
  if (screenShowsSelection([text])) return null;
  const continuation = !!box && row > box.inputTop;
  let floor = 0;
  if (continuation) {
    floor = inputLeft;
    if (!agent || !/^ *(?:│ *)?$/.test(text.slice(0, floor)) || col < floor)
      return null;
  } else {
    const prompt = (agent ? AGENT : SHELL).exec(text);
    if (!prompt) return null;
    // A typed "token" is ordinary text; a prompt for one ends at its colon.
    const end = prompt.index + prompt[0].length;
    if (SECRET.test(/[:：]\s*$/.test(text) ? text : text.slice(0, end)))
      return null;
    let chars = 0;
    for (const glyph of glyphs) {
      chars += glyph.text.length;
      floor += glyph.width;
      if (chars >= end) break;
    }
    if (box && floor !== inputLeft) return null;
  }
  return {
    row,
    col,
    cols,
    agent,
    blockCursor,
    floor,
    right,
    continuation,
    glyphs,
    text,
  };
}

/** A visual prediction only. All timestamps and round trips are milliseconds. */
export class PredictiveEchoEngine {
  private base: Line | null = null;
  private pending: (Prefix & { deadline: number })[] = [];
  private predicted: Glyph[] = [];
  get deadline(): number | null {
    return this.pending[0]?.deadline ?? null;
  }
  get overlay(): EchoOverlay | null {
    const base = this.base;
    const last = this.pending.at(-1);
    if (!base || !last || last.text === base.text) return null;
    let col = 0,
      i = 0;
    for (; i < base.glyphs.length; i++) {
      const a = base.glyphs[i],
        b = this.predicted[i];
      if (!b || a.text !== b.text || a.width !== b.width) break;
      col += a.width;
    }
    const width = last.col - col;
    return {
      row: base.row,
      col,
      text: this.predicted
        .slice(i)
        .map((g) => g.text)
        .join(""),
      width,
      eraseCols: base.col - col,
      cursorCol: last.col,
      blockCursor: base.blockCursor,
    };
  }
  reset(): null {
    this.base = null;
    this.pending = [];
    this.predicted = [];
    return null;
  }
  expire(now: number) {
    if (this.deadline !== null && now >= this.deadline) this.reset();
    return this.overlay;
  }

  private observe(snapshot: EchoSnapshot, now: number) {
    const line = read(snapshot);
    if (!line) return this.reset();
    if (this.deadline !== null && now >= this.deadline) this.reset();
    const base = this.base;
    if (base) {
      if (
        line.row !== base.row ||
        line.cols !== base.cols ||
        line.agent !== base.agent ||
        line.floor !== base.floor ||
        line.continuation !== base.continuation ||
        this.pending.at(-1)!.col > line.right
      )
        return this.reset();
      // An unchanged prefix is a repaint, even when the placeholder changed.
      if (line.text !== base.text || line.col !== base.col) {
        const index = this.pending.findIndex(
          (p) => p.col === line.col && p.text === line.text,
        );
        if (index < 0) return this.reset();
        this.pending.splice(0, index + 1);
      }
    }
    this.base = this.pending.length ? line : null;
    if (!this.base) this.predicted = [];
    return line;
  }

  reconcile(snapshot: EchoSnapshot | null, now: number) {
    if (!snapshot) return this.reset();
    if (this.base) this.observe(snapshot, now);
    return this.overlay;
  }
  insert(text: string, snapshot: EchoSnapshot, now: number, rttMs = 0) {
    if (!text || /[\p{Control}\p{Cs}\u2028\u2029]/u.test(text))
      return this.reset();
    return this.edit(text, snapshot, now, rttMs);
  }
  backspace(snapshot: EchoSnapshot, now: number, rttMs = 0) {
    return this.edit(null, snapshot, now, rttMs);
  }
  private edit(
    insert: string | null,
    snapshot: EchoSnapshot,
    now: number,
    rttMs: number,
  ) {
    const line = this.observe(snapshot, now);
    if (!line) return null;
    if (!this.base) this.predicted = line.glyphs.slice();
    const start = this.pending.at(-1) ?? line;
    let { col, text } = start;
    const deadline = now + Math.max(1600, 4 * rttMs);
    // Bound repeated edits while allowing a whole row of committed IME text.
    const limit = Math.max(MIN_QUEUE_LIMIT, line.cols);
    if (insert === null) {
      if (
        col <= line.floor ||
        (line.agent && text.endsWith("]")) ||
        this.pending.length >= limit
      )
        return this.reset();
      const deleted = this.predicted.pop()!;
      col -= deleted.width;
      text = text.slice(0, -deleted.text.length);
      this.pending.push({ col, text, deadline });
    } else {
      if (
        line.agent &&
        !line.continuation &&
        col === line.floor &&
        /^[!?]/.test(insert)
      )
        return this.reset();
      for (const glyph of graphemes(insert.normalize())) {
        const width = cellWidth(glyph);
        if (col + width > line.right) break;
        if (!width || this.pending.length >= limit) return this.reset();
        this.predicted.push({ text: glyph, width });
        col += width;
        text += glyph;
        this.pending.push({ col, text, deadline });
      }
    }
    if (!this.pending.length) return this.reset();
    this.base = line;
    return this.overlay;
  }
}
