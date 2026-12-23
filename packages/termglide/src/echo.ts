import {
  screenShowsSelection,
  type PromptBoxRegion,
  type DetectedPromptBox,
} from "./agents.js";
import {
  cellWidth,
  type Glyph,
  graphemes,
  isHint,
  type TerminalCell,
} from "./cells.js";
import { layout, WRAP_MARGIN, type WrapStyle } from "./wrap.js";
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
  /** The cells of every input row of `box`, to predict line breaks and wraps. */
  lines?: readonly (readonly TerminalCell[])[];
  /** Rows of the screen. */
  height?: number;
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
  /** The cursor's row, which a line break or a wrap moves. */
  cursorRow: number;
  /** Every row to paint; the fields above describe the cursor's row. */
  rows: EchoRow[];
  /**
   * A cell of the prompt box that has only its background, for text to take;
   * a new input row (no source, `col` > 0) has the background of its whole row.
   */
  ground: { row: number; col: number } | null;
  /** Where `rows` hold text an input method has not committed (`compose`). */
  composing: EchoSpan[];
}
export interface EchoSpan {
  row: number;
  col: number;
  text: string;
  width: number;
}
export interface EchoRow {
  row: number;
  /** The screen row it shows first: itself, one that moved here, or null for a blank row. */
  source: number | null;
  /** From this column on: `text`, then blanks over `eraseCols` old columns. */
  col: number;
  text: string;
  width: number;
  eraseCols: number;
}

const SECRET =
  /password|passphrase|secret|token|\b(?:pin|otp|sudo)\b|verification\s+code/i;
const SHELL =
  /(?:^|\S)[$#%>❯›][ \u00a0]|(?:^|\s)[❯›][ \u00a0]|^(?=[^\n]*[~/@:])(?:[\w.~/@:()[\]*+-]+\s+){1,5}[$#%] /u;
const AGENT = /^\s*(?:│\s)?[›❯→>!#][ \u00a0]/u;

/** What a state of the prompt looks like: its rows of text and the cursor. */
type View = { rows: Glyph[][]; texts: string[]; row: number; col: number };

type Line = {
  /** The screen row and column of the cursor. */
  row: number;
  col: number;
  cols: number;
  agent: boolean;
  blockCursor: boolean;
  /** Text of the cursor's row before the cursor, prompt included. */
  text: string;
  /** The input, and where its first cell is on screen. */
  view: View;
  top: number;
  left: number;
  /** Columns the text may fill, and where deleting must stop. */
  columns: number;
  floor: number;
  /** An empty prompt, where the agent reads `!` and `?` as commands. */
  first: boolean;
  /** How the agent breaks lines; null where one row is all we can predict. */
  style: WrapStyle | null;
  boxTop: number;
  /** The last row below the box, and the blank rows after it. */
  footer: number;
  room: number;
  /** Drawn in the flow of the main screen, not pinned to the screen's end. */
  flows: boolean;
  /** Rows the box shows before it scrolls inside, and whether it can change. */
  limit: number;
  grows: boolean;
  shrinks: boolean;
};

const rowWidth = (row: readonly Glyph[]) =>
  row.reduce((sum, g) => sum + g.width, 0);
const rowText = (row: readonly Glyph[]) => row.map((g) => g.text).join("");
const viewOf = (rows: Glyph[][], row: number, col: number): View => ({
  rows,
  texts: rows.map((r) => rowText(r).trimEnd()),
  row,
  col,
});

/** Whether a screen shows a state. A scrolled box shows only its last rows. */
function shows({ view: seen, limit }: Line, view: View) {
  const hidden = view.texts.length - seen.texts.length;
  return (
    (!hidden || (hidden > 0 && seen.texts.length >= limit)) &&
    view.col === seen.col &&
    view.row - hidden === seen.row &&
    seen.texts.every((text, i) => text === view.texts[i + hidden])
  );
}

/**
 * An agent that hides the terminal's cursor draws its own as one inverse cell.
 * The hidden one may be parked elsewhere, as Cursor's is below its prompt box.
 */
function withDrawnCursor(snapshot: EchoSnapshot): EchoSnapshot | null {
  const { box, lines, cursorVisible } = snapshot;
  if (cursorVisible || !box || !lines) return snapshot;
  const left = box.inputLeft ?? 0;
  const right = box.inputRight ?? snapshot.cols;
  let found: EchoSnapshot | null = null;
  for (const [i, cells] of lines.entries()) {
    let x = 0;
    for (const { width, inverse } of cells) {
      if (inverse && width && x >= left && x <= right) {
        if (found) return null;
        found = { ...snapshot, row: box.inputTop + i, col: x, cells };
      }
      x += width;
    }
  }
  return found;
}

function read(screen: EchoSnapshot): Line | null {
  const snapshot = withDrawnCursor(screen);
  if (!snapshot) return null;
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
  const line: Line = {
    row,
    col,
    cols,
    agent,
    blockCursor,
    text,
    view: viewOf([glyphs], 0, col),
    top: row,
    left: 0,
    columns: right,
    floor,
    first: !continuation && col === floor,
    style: null,
    boxTop: row,
    footer: row,
    room: 0,
    flows: false,
    limit: 1,
    grows: false,
    shrinks: false,
  };
  return (box && readBox(snapshot, line, box, floor)) || line;
}

/** Reads the whole prompt when the cursor is on its last row. */
function readBox(
  { lines, height, alternateScreen, col, row, cols }: EchoSnapshot,
  line: Line,
  box: NonNullable<EchoSnapshot["box"]>,
  left: number,
): Line | null {
  const kind = "kind" in box ? box.kind : null;
  const style =
    kind === "claudeRuled"
      ? "claude"
      : kind === "codex" || kind === "cursor"
        ? kind
        : null;
  const count = box.inputBottom - box.inputTop + 1;
  if (!style || !height || lines?.length !== count || row !== box.inputBottom)
    return null;
  const columns = cols - left - WRAP_MARGIN[style];
  if (columns < 8 || line.columns < left + columns) return null;
  // Take the text's own columns: a scrolled Codex prompt has an arrow beside it.
  // Cursor's text may stand in the column it keeps for its cursor.
  const end = left + columns + (style === "cursor" ? 1 : 0);
  const own = (cells: readonly Glyph[]) => {
    const glyphs: Glyph[] = [];
    let x = 0;
    for (const { text, width } of cells) {
      if (x >= left && x < end && width)
        glyphs.push({ text: (text || " ").normalize(), width });
      x += width;
    }
    return glyphs;
  };
  const rows = lines.slice(0, -1).map((cells) => {
    const glyphs = own(cells);
    while (glyphs.at(-1)?.text === " ") glyphs.pop();
    return glyphs;
  });
  rows.push(own(line.view.rows[0]));
  const half = Math.floor(height / 2);
  const scrolled =
    lines[0].filter((c) => c.width).at(-1)?.text === "↑" ||
    ("promptChar" in box && box.promptChar === " ");
  const limit = Math.max(
    1,
    style === "cursor" ? height - 8 : style === "codex" ? half - 2 : half - 5,
  );
  const flows = !alternateScreen;
  return {
    ...line,
    view: viewOf(rows, count - 1, col - left),
    top: box.inputTop,
    left,
    columns,
    floor: 0,
    style,
    boxTop: box.top,
    limit,
    footer: "kind" in box ? (box as DetectedPromptBox).footer : box.bottom,
    room: "kind" in box ? (box as DetectedPromptBox).room : 0,
    flows,
    grows: true,
    shrinks: !scrolled,
  };
}

/** The end of the prompt as it was typed, which edits change. */
type Model = {
  /** The geometry, and the screen this was read from. */
  line: Line;
  /** Rows before `text`, which no edit reaches. */
  above: Glyph[][];
  text: Glyph[];
  /** Read from a screen, where a wrap can look like a typed line break. */
  guessed: boolean;
};

function draw({ line, above, text }: Model): View | null {
  if (!line.style) {
    const col = rowWidth(text);
    return col > line.columns ? null : viewOf([text], 0, col);
  }
  const laid = layout(text, line.columns, line.style);
  if (!laid) return null;
  const rows = [...above, ...laid.rows];
  const change = rows.length - line.view.rows.length;
  if (change > 0 && !line.grows) return null;
  // How a tall prompt scrolls is known of full-screen Claude Code only.
  if (
    change > 0 &&
    rows.length > line.limit &&
    (line.style !== "claude" || line.flows)
  )
    return null;
  if (change < 0 && !line.shrinks) return null;
  return viewOf(rows, above.length + laid.row, laid.col);
}

/** Only the cursor's row, for a prompt laid out by rules we do not know. */
function flat(line: Line): Line {
  if (!line.style) return line;
  const { rows, row, col } = line.view;
  return {
    ...line,
    view: viewOf([rows[row]], 0, col),
    top: line.row,
    boxTop: line.row,
    limit: 1,
    style: null,
  };
}

const BREAK: Glyph = { text: "\n", width: 0 };
const SPACE: Glyph = { text: " ", width: 1 };

/**
 * Recovers what was typed from what is drawn: joins the rows in the way that,
 * laid out again, gives the same screen.
 */
function modelOf(line: Line): Model {
  const { rows, row } = line.view;
  if (line.style) {
    for (let start = 0; start <= row; start++)
      for (const wrap of [[], [SPACE]]) {
        const text = rows[start].slice();
        let guessed = false;
        for (let i = start + 1; i <= row; i++) {
          const free = line.columns - rowWidth(rows[i - 1]);
          const end = rows[i].findIndex((g) => g.text === " ");
          const word = rowWidth(end < 0 ? rows[i] : rows[i].slice(0, end));
          // A first word that had fitted the row above was put on its own.
          if (free > word || free === line.columns) text.push(BREAK);
          else {
            guessed = true;
            text.push(...(free ? [SPACE] : wrap));
          }
          text.push(...rows[i]);
        }
        const above = rows.slice(0, start);
        const model = { line, above, text, guessed: guessed || start > 0 };
        const view = draw(model);
        if (view && shows(line, view)) return model;
      }
  }
  const only = flat(line);
  return {
    line: only,
    above: [],
    text: only.view.rows[0],
    guessed: false,
  };
}

/** The model after one edit, or null where its effect is not known. */
function edited(model: Model, glyph: Glyph | null): Model | null {
  const { line, text, guessed } = model;
  if (glyph) {
    if (glyph.text === "\n" && !line.style) return null;
    return { ...model, text: [...text, glyph] };
  }
  const last = text.at(-1);
  if (!last || (line.agent && last.text === "]")) return null;
  if (!line.style && rowWidth(text) <= line.floor) return null;
  const next = { ...model, text: text.slice(0, -1) };
  if (!guessed) return next;
  // A wrap goes back once its rest fits the row above; a typed break stays.
  const before = draw(model);
  const after = draw(next);
  const kept = after && after.texts.slice(0, after.row);
  return kept?.every((t, i) => t === before?.texts[i]) &&
    after!.row === before!.row
    ? next
    : null;
}

type Input = {
  /** The typed grapheme, or null for a deletion. */
  glyph: Glyph | null;
  typed: number;
  seq?: number;
};
type Pending = Input & { model: Model; view: View };

const MAX_PENDING = 1024;
/** How long a screen may stay as it was before it counts as current. */
const STALL_MS = 10_000;

/**
 * A visual prediction only. All timestamps and round trips are milliseconds.
 *
 * A screen is evidence of some earlier state, never of the latest: several
 * keys can be on their way, and a program may need several redraws for one.
 * Edits therefore stay pending until a screen shows them, a screen that fits
 * no state is given time to finish, and a prediction never starts from a
 * screen that earlier input has yet to reach.
 */
export class PredictiveEchoEngine {
  /** The last state a screen confirmed, and the edits typed since. */
  private base: Model | null = null;
  private pending: Pending[] = [];
  /** The last confirmed text, as good as new while the screen shows it. */
  private known: Model | null = null;
  /** What is on screen, which the overlay is painted over. */
  private screen: Line | null = null;
  /** Uncommitted input method text, and the prompt it continues at rest. */
  private draft: Glyph[] = [];
  private still: Model | null = null;
  /** Since when screens fit no known state. */
  private unmatched: number | null = null;
  /** Text went where we cannot follow, such as past a shell's right edge. */
  private clipped = false;

  // Input that was not predicted is on its way until `unsettled`. Text typed
  // meanwhile waits in `queue` for a screen that shows where it landed.
  private unsettled: { at: number; seq?: number } | null = null;
  private queue: Input[] = [];
  /** Screens from before that input: it has not landed while one shows. */
  private stale: { line: Line; states: View[]; until: number } | null = null;
  private moved = 0;
  /** What the queue was typed after, when it is known. */
  private from: Model | null = null;

  // The newest input the bridge says a screen reflects (`ack`), if it does.
  private acked: number | null = null;
  private ackedAt = 0;

  // Without acknowledgements: echo delay as TCP estimates a round trip.
  private delay: number | null = null;
  private jitter = 0;
  private rtt = 0;
  /** When a screen or an acknowledgement last got further. */
  private progress = 0;

  private get patience() {
    const delay = this.delay ?? Math.max(50, this.rtt);
    const jitter = this.delay === null ? delay / 2 : this.jitter;
    return Math.min(2000, Math.max(150, delay + Math.max(80, 4 * jitter)));
  }

  /**
   * Whether input should show by now. The bridge acknowledges input a
   * little after the program got it, once everything drawn since was sent.
   */
  private landed({ typed, seq }: Pick<Input, "typed" | "seq">, now: number) {
    const age = now - Math.max(typed, this.moved);
    if (seq === undefined || this.acked === null) return age >= this.patience;
    return (this.acked >= seq && now >= this.moved + 100) || age >= STALL_MS;
  }

  /** Input up to `seq` had its effect on the screen of the next `reconcile`. */
  ack(seq: number, now: number) {
    if (this.acked !== null && seq <= this.acked) return;
    const first = this.pending[0]?.seq;
    if (first !== undefined && first <= seq && first > (this.acked ?? -1))
      this.progress = now;
    this.acked = seq;
    this.ackedAt = now;
  }

  /** When to call `expire`; null while screens need no attention. */
  get deadline(): number | null {
    const first = this.pending[0];
    if (first)
      return this.unmatched === null
        ? this.lost(first)
        : Math.min(this.lost(first), this.giveUp(first));
    const last = this.queue.at(-1);
    return last ? last.typed + STALL_MS : null;
  }
  /** When an edit that changed nothing must have been ignored. */
  private lost({ typed, seq }: Pending) {
    if (seq !== undefined && this.acked !== null && this.acked < seq)
      return typed + STALL_MS;
    return Math.max(typed, this.progress) + Math.max(1600, 4 * this.rtt);
  }
  private giveUp(first: Pending) {
    // A program may take a few redraws to finish one edit.
    const patient = this.unmatched! + 100;
    if (first.seq === undefined || this.acked === null)
      return Math.max(first.typed + this.patience, patient);
    return this.acked >= first.seq
      ? Math.max(this.ackedAt + 50, patient)
      : this.lost(first);
  }

  get overlay(): EchoOverlay | null {
    const last = this.pending.at(-1);
    if (this.draft.length) {
      const model = last?.model ?? this.still;
      const line = last ? this.screen : (this.still?.line ?? null);
      const view =
        model &&
        !this.clipped &&
        draw({ ...model, text: [...model.text, ...this.draft] });
      if (line && view) return this.paint(line, view);
    }
    return this.screen && last ? this.paint(this.screen, last.view) : null;
  }

  private paint(line: Line, view: View): EchoOverlay | null {
    if (shows(line, view)) return null;
    const { left, top, boxTop, footer, view: seen } = line;
    const size = Math.min(
      view.rows.length,
      Math.max(line.limit, seen.rows.length),
    );
    const hidden = view.rows.length - size;
    const lift = size - seen.rows.length;
    // A full-screen agent's box keeps its bottom row: it grows up, or scrolls
    // inside when tall. One in the flow of the main screen pushes what is below
    // it down, up to the screen's last row, which its own cursor waits on.
    const up = line.flows
      ? Math.max(0, lift - Math.max(0, line.room - 1))
      : lift;
    const down = lift - up;
    const rows: EchoRow[] = [];
    const move = (row: number, source: number | null) =>
      rows.push({ row, source, col: 0, text: "", width: 0, eraseCols: 0 });
    if (up) {
      for (let row = boxTop; row < boxTop - up; row++) move(row, null);
      for (let row = boxTop; row < top; row++) move(row - up, row);
    }
    if (down) {
      for (let row = top + seen.rows.length; row <= footer; row++)
        move(row + down, row);
      for (let row = footer + down + 1; row <= footer; row++) move(row, null);
    }
    const cursorRow = top - up + view.row - hidden;
    let own: EchoRow | undefined;
    const composing: EchoSpan[] = [];
    for (let i = 0; i < size; i++) {
      const glyphs = view.rows[i + hidden];
      const drafted = glyphs.filter((g) => this.draft.includes(g));
      if (drafted.length)
        composing.push({
          row: top - up + i,
          col: left + rowWidth(glyphs.slice(0, glyphs.indexOf(drafted[0]))),
          text: rowText(drafted),
          width: rowWidth(drafted),
        });
      // Scrolled rows lose the prompt mark, which stands before the first.
      const old = i || !hidden ? seen.rows[i] : undefined;
      let col = 0;
      let same = 0;
      while (
        old?.[same]?.text === glyphs[same]?.text &&
        old?.[same]?.width === glyphs[same]?.width &&
        glyphs[same]
      )
        col += glyphs[same++].width;
      const rest = glyphs.slice(same);
      const row: EchoRow = {
        row: top - up + i,
        source: old ? top + i : null,
        col: left + col,
        text: rowText(rest),
        width: rowWidth(rest),
        // Where the agent draws the cursor itself, its cell goes as well.
        eraseCols: Math.max(
          0,
          (old && i === seen.row && line.blockCursor
            ? seen.col + 1
            : rowWidth(old ?? [])) - col,
        ),
      };
      // The cursor leaves the row it was on.
      const touched = row.text || row.eraseCols || i === seen.row;
      if (row.row === cursorRow) own = row;
      if (lift || touched || row === own) rows.push(row);
    }
    if (!own) return null;
    return {
      row: cursorRow,
      col: own.col,
      text: own.text,
      width: own.width,
      eraseCols: Math.max(
        0,
        own.eraseCols -
          Number(
            line.blockCursor && own.source !== null && cursorRow === line.row,
          ),
      ),
      cursorCol: left + view.col,
      blockCursor: line.blockCursor,
      cursorRow,
      rows,
      ground: line.style ? { row: top, col: left - 1 } : null,
      composing,
    };
  }

  /**
   * Drops the prediction. Pass the time when input went out that cannot be
   * predicted, or while edits are pending: the screen is then behind until
   * that input lands. Without it the next screen counts as current.
   */
  reset(now?: number, seq?: number): null {
    const { base, pending } = this;
    this.clear();
    this.queue = [];
    this.stale = this.from = this.unsettled = this.known = null;
    this.moved = 0;
    if (now !== undefined) {
      this.unsettled = { at: now, seq };
      if (base)
        this.stale = {
          line: base.line,
          states: [base.line.view, ...pending.map((p) => p.view)],
          until: now + Math.max(1600, 2 * this.patience),
        };
    }
    return null;
  }
  private clear() {
    this.base = this.screen = this.unmatched = null;
    this.pending = [];
    this.clipped = false;
  }

  /** Stops showing edits that may still be on their way. */
  private drop(now: number): null {
    const { base, pending, clipped } = this;
    if (!base || clipped) return this.reset(now, pending.at(-1)?.seq);
    this.clear();
    this.queue = pending.map(({ glyph, typed, seq }) => ({
      glyph,
      typed,
      seq,
    }));
    this.stale = {
      line: base.line,
      states: [base.line.view],
      until: now + STALL_MS,
    };
    this.from = base;
    return null;
  }

  expire(now: number) {
    if (this.deadline !== null && now >= this.deadline) {
      if (this.pending.length) this.drop(now);
      else this.reset();
    }
    return this.overlay;
  }

  private confirm(count: number, now: number) {
    const sample = Math.max(0, now - this.pending[count - 1].typed);
    if (this.delay === null) {
      this.delay = sample;
      this.jitter = sample / 2;
    } else {
      this.jitter += (Math.abs(sample - this.delay) - this.jitter) / 4;
      this.delay += (sample - this.delay) / 8;
    }
    this.pending.splice(0, count);
    this.progress = now;
  }

  /** The screen in the terms of a model: its columns, or just one row. */
  private like(line: Line, { line: own }: { line: Line }) {
    const at = own.style ? line : flat(line);
    return at.style === own.style &&
      at.left === own.left &&
      at.floor === own.floor &&
      at.agent === own.agent
      ? at
      : null;
  }

  /** Fits a screen into what was typed. */
  private observe(snapshot: EchoSnapshot | null, now: number) {
    this.expire(now);
    const line = snapshot && read(snapshot);
    const base = this.base;
    if (!base) return line;
    if (
      snapshot &&
      (snapshot.cols !== base.line.cols ||
        snapshot.box?.selectionActive ||
        (snapshot.kind === "agent") !== base.line.agent)
    ) {
      this.reset(now);
      return null;
    }
    const at = line && this.like(line, base);
    if (at) {
      if (!at.style && this.pending.at(-1)!.view.col > at.columns)
        return this.reset(now);
      this.screen = at;
      const same = shows(at, base.line.view);
      const index = same
        ? -1
        : this.pending.findIndex(({ view }) => shows(at, view));
      if (same || index >= 0) {
        // An unchanged prompt is a repaint, even with another placeholder.
        const { model } = same ? { model: base } : this.pending[index];
        this.base = { ...model, line: { ...at, view: at.view } };
        if (index >= 0) this.confirm(index + 1, now);
        this.unmatched = null;
        this.known = this.base;
        if (!this.pending.length) this.clear();
        return line;
      }
    }
    // Between two redraws, or no longer ours. Keep painting the text over
    // whatever is there until the edits should long have arrived.
    this.unmatched ??= now;
    if (now >= this.giveUp(this.pending[0])) this.drop(now);
    return line;
  }

  /** How many queued edits the line may show already. */
  private fits(line: Line) {
    const { queue, from } = this;
    const fits: number[] = [];
    if (from) {
      // A known start identifies the state exactly.
      const at = this.like(line, from);
      let model: Model | null = from;
      for (let i = 0; at && model && i <= queue.length; i++) {
        const view = draw(model);
        if (view && shows(at, view)) fits.push(i);
        if (i < queue.length) model = edited(model, queue[i].glyph);
      }
      return fits;
    }
    // Otherwise only the end of the line can, and "aa" may be either key.
    // What was typed and deleted again leaves nothing to go by.
    const glyphs: Glyph[] = [];
    const own = rowText(line.view.rows[line.view.row]);
    queue.forEach(({ glyph }, i) => {
      if (glyph) glyphs.push(glyph);
      else glyphs.pop();
      const text = rowText(glyphs);
      const row = text.lastIndexOf("\n") + 1;
      if (
        row
          ? line.view.row > 0 && own === text.slice(row)
          : text && line.text.endsWith(text)
      )
        fits.push(i + 1);
    });
    return fits;
  }

  /** Finds how much of the queued text a settled screen already shows. */
  private settle(line: Line | null, now: number) {
    const before = this.unsettled;
    if (!line || (before && !this.landed({ ...before, typed: before.at }, now)))
      return false;
    const { stale, queue } = this;
    if (stale) {
      const at = this.like(line, stale);
      const waiting = !!at && stale.states.some((view) => shows(at, view));
      if (waiting && now < stale.until) return false;
      // The program moves again: what it held up starts to land now.
      this.stale = null;
      this.moved = now;
    }
    const delay = this.delay ?? Math.max(50, this.rtt);
    let due = 0;
    while (due < queue.length && this.landed(queue[due], now)) due++;
    const known = this.fits(line).filter((i) => i >= due);
    let shown = known[0];
    if (known.length !== 1) {
      if (known.length) return false;
      if (due === queue.length) shown = due;
      else if (!due && now - queue[0].typed < delay / 2) shown = 0;
      else return false;
    }
    const { known: typed } = this;
    this.reset();
    this.known = typed;
    const rest = queue.slice(shown);
    if (rest.length) {
      this.start(line);
      for (const input of rest) if (!this.push(input)) break;
      if (!this.pending.length) this.reset(now, rest.at(-1)!.seq);
    }
    return true;
  }

  private start(line: Line) {
    this.base = this.recall(line);
    this.screen = this.base.line;
  }
  private recall(line: Line): Model {
    const at = this.known && this.like(line, this.known);
    const view = at && draw({ ...this.known!, line: at });
    return view && shows(at, view)
      ? { ...this.known!, line: at }
      : modelOf(line);
  }

  /** Predicts one more edit, unless its effect is not known. */
  private push(input: Input) {
    const last = this.pending.at(-1)?.model ?? this.base!;
    const model =
      this.clipped || this.pending.length >= MAX_PENDING
        ? null
        : edited(last, input.glyph);
    const view = model && draw(model);
    if (!view) {
      this.clipped = true;
      return false;
    }
    this.pending.push({ ...input, model: model!, view });
    return true;
  }

  /** Pass null for a screen whose prompt line cannot be read. */
  reconcile(snapshot: EchoSnapshot | null, now: number) {
    if (this.base) this.observe(snapshot, now);
    else if (this.queue.length) {
      this.expire(now);
      this.settle(snapshot && read(snapshot), now);
    }
    if (this.draft.length && !this.base) this.rest(snapshot, now);
    return this.overlay;
  }

  /**
   * Shows text an input method is still composing, or dictation still revising,
   * where it will go once committed. It is neither input nor a prediction: pass
   * "" when the composition ends, then `insert` what it committed. An overlay
   * without `composing` spans means the place is not known.
   */
  compose(text: string, snapshot: EchoSnapshot | null, now: number) {
    this.draft = [];
    for (const glyph of graphemes(text.normalize())) {
      const width = cellWidth(glyph);
      if (width) this.draft.push({ text: glyph, width });
    }
    if (!this.draft.length) this.still = null;
    else if (!this.base) this.rest(snapshot, now);
    return this.overlay;
  }
  private rest(snapshot: EchoSnapshot | null, now: number) {
    const line = snapshot && read(snapshot);
    if (!line) return;
    this.still =
      !this.queue.length && this.settle(line, now) ? this.recall(line) : null;
  }

  /**
   * Typed or committed text, or "\n" for a key that breaks the line in an
   * agent's prompt. `seq` numbers the page's input, for `ack`.
   */
  insert(
    text: string,
    snapshot: EchoSnapshot | null,
    now: number,
    rttMs = 0,
    seq?: number,
  ) {
    this.rtt = rttMs;
    const glyphs: Glyph[] = [];
    if (text === "\n") glyphs.push({ text, width: 0 });
    else {
      if (!text || /[\p{Control}\p{Cs}\u2028\u2029]/u.test(text))
        return this.reset(now, seq);
      for (const glyph of graphemes(text.normalize())) {
        const width = cellWidth(glyph);
        if (!width) return this.reset(now, seq);
        glyphs.push({ text: glyph, width });
      }
    }
    return this.edit(
      glyphs.map((glyph) => ({ glyph, typed: now, seq })),
      snapshot,
    );
  }

  backspace(
    snapshot: EchoSnapshot | null,
    now: number,
    rttMs = 0,
    seq?: number,
  ) {
    this.rtt = rttMs;
    return this.edit([{ glyph: null, typed: now, seq }], snapshot);
  }

  private edit(inputs: Input[], snapshot: EchoSnapshot | null) {
    const { typed: now, seq, glyph } = inputs[0];
    const line = this.observe(snapshot, now);
    if (!this.base && !this.settle(line, now)) {
      if (!line && !this.queue.length && !this.unsettled)
        return this.reset(now, seq);
      // Deleting text typed since keeps the queue; older text is unknown.
      const own = this.queue.reduce((n, q) => n + (q.glyph ? 1 : -1), 0);
      if (!glyph && !this.from && own <= 0) return this.reset(now, seq);
      this.queue.push(...inputs);
      return this.queue.length > MAX_PENDING ? this.reset(now, seq) : null;
    }
    if (!this.base) {
      if (line!.agent && line!.first && /^[!?]/.test(glyph?.text ?? ""))
        return this.reset(now, seq);
      this.start(line!);
    }
    for (const input of inputs) if (!this.push(input)) break;
    // Only text past the edge may go unseen. After any other edit that cannot
    // be followed nothing on screen is sure.
    if (
      !this.pending.length ||
      (this.clipped && (!glyph || glyph.text === "\n"))
    )
      return this.reset(now, seq);
    return this.overlay;
  }
}
