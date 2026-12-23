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

type Pending = Prefix & {
  typed: number;
  seq?: number;
  /** The typed grapheme, or null for a deletion. */
  glyph: Glyph | null;
};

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
  /** The last screen that matched, and the edits typed since. */
  private base: Line | null = null;
  private pending: Pending[] = [];
  private predicted: Glyph[] = [];
  /** The line on screen, which the overlay is painted over. */
  private screen: Line | null = null;
  /** Since when screens fit no known state. */
  private unmatched: number | null = null;
  /** Text went past the right edge: the program wraps it, we do not. */
  private clipped = false;

  // Input that was not predicted is on its way until `unsettled`. Text typed
  // meanwhile waits in `queue` for a screen that shows where it landed.
  private unsettled: { at: number; seq?: number } | null = null;
  private queue: { glyph: Glyph | null; typed: number; seq?: number }[] = [];
  /** Screens from before that input: it has not landed while one shows. */
  private stale: { states: Prefix[]; until: number } | null = null;
  private moved = 0;
  /** The line the queue was typed on, when it is known. */
  private from: Line | null = null;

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
  private landed(input: { typed: number; seq?: number }, now: number) {
    const { seq } = input;
    const typed = Math.max(input.typed, this.moved);
    if (seq === undefined || this.acked === null)
      return now - typed >= this.patience;
    return (
      (this.acked >= seq && now >= this.moved + 100) || now - typed >= STALL_MS
    );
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
    const screen = this.screen;
    const last = this.pending.at(-1);
    if (!screen || !last || last.text === screen.text) return null;
    let col = 0,
      i = 0;
    for (; i < screen.glyphs.length; i++) {
      const a = screen.glyphs[i],
        b = this.predicted[i];
      if (!b || a.text !== b.text || a.width !== b.width) break;
      col += a.width;
    }
    const width = last.col - col;
    return {
      row: screen.row,
      col,
      text: this.predicted
        .slice(i)
        .map((g) => g.text)
        .join(""),
      width,
      eraseCols: screen.col - col,
      cursorCol: last.col,
      blockCursor: screen.blockCursor,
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
    this.stale = this.from = null;
    this.unsettled = null;
    this.moved = 0;
    if (now !== undefined) {
      this.unsettled = { at: now, seq };
      if (base)
        this.stale = {
          states: [base, ...pending],
          until: now + Math.max(1600, 2 * this.patience),
        };
    }
    return null;
  }
  private clear() {
    this.base = this.screen = this.unmatched = null;
    this.pending = [];
    this.predicted = [];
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
    this.stale = { states: [base], until: now + STALL_MS };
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

  /** Fits a screen into what was typed. */
  private observe(snapshot: EchoSnapshot | null, now: number) {
    this.expire(now);
    const line = snapshot && read(snapshot);
    const base = this.base;
    if (!base) return line;
    if (
      snapshot &&
      (snapshot.cols !== base.cols ||
        snapshot.box?.selectionActive ||
        (snapshot.kind === "agent") !== base.agent)
    ) {
      this.reset(now);
      return null;
    }
    const same =
      line &&
      line.floor === base.floor &&
      line.continuation === base.continuation;
    if (line && same) {
      if (this.pending.at(-1)!.col > line.right) return this.reset(now);
      this.screen = line;
      const matches = (p: Prefix) => p.col === line.col && p.text === line.text;
      const index = matches(base) ? -1 : this.pending.findIndex(matches);
      if (index >= 0 || matches(base)) {
        // An unchanged prefix is a repaint, even with another placeholder.
        if (index >= 0) this.confirm(index + 1, now);
        this.unmatched = null;
        this.base = line;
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

  /** Finds how much of the queued text a settled screen already shows. */
  private settle(line: Line | null, now: number) {
    const before = this.unsettled;
    if (!line || (before && !this.landed({ ...before, typed: before.at }, now)))
      return false;
    const { stale, queue } = this;
    if (stale) {
      const waiting = stale.states.some(
        (p) => p.text === line.text && p.col === line.col,
      );
      if (waiting && now < stale.until) return false;
      // The program moves again: what it held up starts to land now.
      this.stale = null;
      this.moved = now;
    }
    const delay = this.delay ?? Math.max(50, this.rtt);
    let due = 0;
    while (due < queue.length && this.landed(queue[due], now)) due++;
    // A known start identifies the state exactly. After other input only the
    // end of the line can, and "aa" may be either of two keys.
    const from = this.from;
    const glyphs = from ? from.glyphs.slice() : [];
    const fits: number[] = [];
    for (let i = 0; i <= queue.length; i++) {
      const text = glyphs.map((g) => g.text).join("");
      if (from ? line.text === text : text && line.text.endsWith(text))
        fits.push(i);
      const next = queue[i]?.glyph;
      if (next) glyphs.push(next);
      else glyphs.pop();
    }
    const known = fits.filter((i) => i >= due);
    let shown = known[0];
    if (known.length !== 1) {
      if (known.length) return false;
      if (due === queue.length) shown = due;
      else if (!due && now - queue[0].typed < delay / 2) shown = 0;
      else return false;
    }
    this.reset();
    const rest = queue.slice(shown);
    if (rest.length) {
      this.start(line);
      for (const { glyph, typed, seq } of rest)
        if (
          !(glyph
            ? this.push(glyph, line, typed, seq)
            : this.pop(line, typed, seq))
        )
          return !!this.reset(now);
      if (!this.pending.length) this.clear();
    }
    return true;
  }

  private start(line: Line) {
    this.base = this.screen = line;
    this.predicted = line.glyphs.slice();
  }

  private push(glyph: Glyph, line: Line, typed: number, seq?: number) {
    const { col, text } = this.pending.at(-1) ?? line;
    if (this.clipped || col + glyph.width > line.right) {
      this.clipped = true;
      return false;
    }
    this.predicted.push(glyph);
    this.pending.push({
      col: col + glyph.width,
      text: text + glyph.text,
      typed,
      seq,
      glyph,
    });
    return true;
  }

  /** Pass null for a screen whose prompt line cannot be read. */
  reconcile(snapshot: EchoSnapshot | null, now: number) {
    if (this.base) this.observe(snapshot, now);
    else if (this.queue.length) {
      this.expire(now);
      this.settle(snapshot && read(snapshot), now);
    }
    return this.overlay;
  }

  /** `seq` numbers the page's input, for `ack`. */
  insert(
    text: string,
    snapshot: EchoSnapshot | null,
    now: number,
    rttMs = 0,
    seq?: number,
  ) {
    this.rtt = rttMs;
    if (!text || /[\p{Control}\p{Cs}\u2028\u2029]/u.test(text))
      return this.reset(now, seq);
    const glyphs: Glyph[] = [];
    for (const glyph of graphemes(text.normalize())) {
      const width = cellWidth(glyph);
      if (!width) return this.reset(now, seq);
      glyphs.push({ text: glyph, width });
    }
    const line = this.observe(snapshot, now);
    if (!this.base && !this.settle(line, now)) {
      if (!line && !this.queue.length && !this.unsettled)
        return this.reset(now, seq);
      for (const glyph of glyphs) this.queue.push({ glyph, typed: now, seq });
      return this.queue.length > MAX_PENDING ? this.reset(now, seq) : null;
    }
    const at = this.screen ?? line!;
    if (!this.base) {
      if (
        at.agent &&
        !at.continuation &&
        at.col === at.floor &&
        /^[!?]/.test(text)
      )
        return this.reset(now, seq);
      this.start(at);
    }
    for (const glyph of glyphs) {
      if (this.pending.length >= MAX_PENDING) return this.reset(now, seq);
      if (!this.push(glyph, at, now, seq)) break;
    }
    if (!this.pending.length) return this.reset(now, seq);
    return this.overlay;
  }

  backspace(
    snapshot: EchoSnapshot | null,
    now: number,
    rttMs = 0,
    seq?: number,
  ) {
    this.rtt = rttMs;
    const line = this.observe(snapshot, now);
    if (!this.base && !this.settle(line, now)) {
      // Deleting text typed since keeps the queue; older text is unknown.
      const own = this.queue.reduce((n, q) => n + (q.glyph ? 1 : -1), 0);
      if (!this.from && own <= 0) return this.reset(now, seq);
      this.queue.push({ glyph: null, typed: now, seq });
      return null;
    }
    const at = this.screen ?? line!;
    if (!this.base) this.start(at);
    return this.pop(at, now, seq) ? this.overlay : this.reset(now, seq);
  }

  private pop(line: Line, typed: number, seq?: number) {
    const { col, text } = this.pending.at(-1) ?? line;
    if (
      this.clipped ||
      col <= line.floor ||
      (line.agent && text.endsWith("]")) ||
      this.pending.length >= MAX_PENDING
    )
      return false;
    const deleted = this.predicted.pop()!;
    this.pending.push({
      col: col - deleted.width,
      text: text.slice(0, -deleted.text.length),
      typed,
      seq,
      glyph: null,
    });
    return true;
  }
}
