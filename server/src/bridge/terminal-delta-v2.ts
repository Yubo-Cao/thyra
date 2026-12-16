import { TERMINAL_FRAME_HEAD } from "../../../shared/terminalFrame";
import type { CellData, CursorState, FrameData } from "./frame-codec";

const RESET = "\x1b[m";
const NO_WRAP = "\x1b[?7l";
const CLOSE_LINK = "\x1b]8;;\x1b\\";
const BLANK: CellData = {
  symbol: " ",
  fg: 0,
  bg: 0,
  modifier: 0,
  skip: false,
  hyperlink: null,
};

/** The endpoint replaces, rather than mutates, cells in a surface patch. */
export interface RowSnapshot {
  cells: readonly CellData[];
  links: readonly string[];
  hash: number;
  end: number;
  // Only allocated for rows with wide cells. Zero denotes a spacer, including
  // the ordinary skip=false spaces Herdr sometimes uses for wide padding.
  widths?: Uint8Array;
}

export interface VirtualGrid {
  width: number;
  cursor: CursorState | null;
  rows: RowSnapshot[];
}

function rowSnapshot(cells: CellData[], links: readonly string[]): RowSnapshot {
  let hash = 2166136261;
  let widths: Uint8Array | undefined;
  let end = 0;
  for (let x = 0; x < cells.length; x++) {
    const c = cells[x];
    if (c.skip) {
      (widths ??= new Uint8Array(cells.length).fill(1))[x] = 0;
      continue;
    }
    const ascii = c.symbol.charCodeAt(0);
    const width =
      c.symbol.length === 1 && ascii >= 32 && ascii <= 126
        ? 1
        : Math.max(1, Bun.stringWidth(c.symbol));
    if (x + width > cells.length) {
      cells.fill(BLANK, x);
      // Hash the clipped cells exactly like ordinary trailing blanks.
      for (; x < cells.length; x++)
        hash = Math.imul(Math.imul(hash ^ 32, 16777619), 16777619);
      break;
    }
    if (width > 1) {
      widths ??= new Uint8Array(cells.length).fill(1);
      widths[x] = width;
      widths.fill(0, x + 1, x + width);
    }
    if (c.symbol !== " " || c.fg || c.bg || c.modifier || c.hyperlink !== null)
      end = x + width;
    // A fingerprint is only a filter. All hits (including OSC URIs and
    // multi-codepoint graphemes) are compared exactly before skipping paint.
    hash = Math.imul(hash ^ ascii, 16777619);
    hash = Math.imul(hash ^ c.fg ^ (c.bg << 1) ^ c.modifier, 16777619);
    x += width - 1;
  }
  return { cells, links, widths, hash, end };
}

function link(row: RowSnapshot, c: CellData) {
  return c.hyperlink === null ? undefined : row.links[c.hyperlink];
}

function sameCell(a: RowSnapshot, b: RowSnapshot, x: number) {
  if ((a.widths?.[x] ?? 1) !== (b.widths?.[x] ?? 1)) return false;
  if (a.widths?.[x] === 0) return true;
  const l = a.cells[x],
    r = b.cells[x];
  return (
    (l === r ||
      (l.symbol === r.symbol &&
        l.fg === r.fg &&
        l.bg === r.bg &&
        l.modifier === r.modifier)) &&
    link(a, l) === link(b, r)
  );
}

function sameRow(a: RowSnapshot, b: RowSnapshot) {
  if (a === b) return true;
  if (a.hash !== b.hash || a.end !== b.end) return false;
  for (let x = 0; x < a.end; x++) if (!sameCell(a, b, x)) return false;
  return true;
}

export function snapshotGrid(
  frame: FrameData,
  prior?: VirtualGrid,
): VirtualGrid {
  const { width, height, cells, hyperlinks, cursor } = frame;
  const rows: RowSnapshot[] = [];
  for (let y = 0; y < height; y++) {
    const old = prior?.width === width ? prior.rows[y] : undefined;
    const start = y * width;
    if (old) {
      let x = 0;
      for (; x < width; x++) {
        const c = cells[start + x];
        if (
          c !== old.cells[x] ||
          (c.hyperlink !== null &&
            old.links[c.hyperlink] !== hyperlinks[c.hyperlink])
        )
          break;
      }
      if (x === width) {
        rows.push(old);
        continue;
      }
    }
    const row = rowSnapshot(cells.slice(start, start + width), hyperlinks);
    rows.push(old && sameRow(old, row) ? old : row);
  }
  return { width, rows, cursor };
}

function cursorTail(grid: VirtualGrid) {
  const c = grid.cursor;
  return (
    "\x1b[?7h" +
    (c?.visible && c.x < grid.width && c.y < grid.rows.length
      ? `\x1b[${c.y + 1};${c.x + 1}H\x1b[${c.shape} q\x1b[?25h`
      : "\x1b[?25l")
  );
}

export function cosmeticChange(prev: VirtualGrid, next: VirtualGrid) {
  if (cursorTail(prev) !== cursorTail(next)) return false;
  let count = 0;
  for (let y = 0; y < next.rows.length; y++) {
    const a = prev.rows[y],
      b = next.rows[y];
    if (a === b || sameRow(a, b)) continue;
    if (count) return false;
    for (let x = 0; x < Math.max(a.end, b.end); x++)
      if (!sameCell(a, b, x) && ++count > 2) return false;
  }
  return count > 0;
}

function color(value: number, fg: boolean) {
  const kind = value >>> 24,
    v = value & 0xff_ffff;
  if (!kind) {
    if (!v) return fg ? "39" : "49";
    return String(v <= 8 ? (fg ? 29 : 39) + v : (fg ? 81 : 91) + v);
  }
  const code = fg ? 38 : 48;
  return kind === 1
    ? `${code};5;${v & 255}`
    : `${code};2;${v >> 16};${(v >> 8) & 255};${v & 255}`;
}

const ATTRIBUTES = [
  [4, "3", "23"],
  [0x30, "5", "25"],
  [64, "7", "27"],
  [128, "8", "28"],
  [256, "9", "29"],
] as const;

function sgr(from: CellData, to: CellData): string {
  const a = from.modifier,
    b = to.modifier;
  if (a === b && from.fg === to.fg && from.bg === to.bg) return "";
  if (!b && !to.fg && !to.bg) return RESET;
  const codes: string[] = [];
  // 22 clears both intensity bits, so a surviving bit must be reasserted.
  const clearIntensity = !!(a & ~b & 3);
  if (clearIntensity) codes.push("22");
  if (b & 1 && (clearIntensity || !(a & 1))) codes.push("1");
  if (b & 2 && (clearIntensity || !(a & 2))) codes.push("2");
  for (const [mask, on, off] of ATTRIBUTES)
    if (!!(a & mask) !== !!(b & mask)) codes.push(b & mask ? on : off);
  if (b & 8 && (a ^ b) & 0xf008) {
    const style = (b >> 12) & 15;
    codes.push(style >= 1 && style <= 5 ? `4:${style}` : "4");
  } else if (a & 8 && !(b & 8)) codes.push("24");
  if (from.fg !== to.fg) codes.push(color(to.fg, true));
  if (from.bg !== to.bg) codes.push(color(to.bg, false));
  const diff = codes.length ? `\x1b[${codes.join(";")}m` : "";
  if (a & ~b || (from.fg && !to.fg) || (from.bg && !to.bg)) {
    const fresh = RESET + sgr(BLANK, to);
    if (fresh.length < diff.length) return fresh;
  }
  return diff;
}

interface Paint {
  text: string;
  style: CellData;
  uri?: string;
}
function finish(p: Paint) {
  return (p.uri ? CLOSE_LINK : "") + sgr(p.style, BLANK);
}
function span(p: Paint, row: RowSnapshot, start: number, end: number) {
  for (let x = start; x < end; ) {
    const width = row.widths?.[x] ?? 1;
    if (!width) {
      x++;
      continue;
    }
    const cell = row.cells[x];
    let uri = link(row, cell);
    if (uri && /[\u0000-\u001f\u007f-\u009f]/.test(uri)) uri = undefined;
    if (p.uri !== uri) {
      if (p.uri) p.text += CLOSE_LINK;
      if (uri) p.text += `\x1b]8;;${uri}\x1b\\`;
      p.uri = uri;
    }
    p.text += sgr(p.style, cell) + cell.symbol;
    p.style = cell;
    x += width;
    if (width > 1 && x < end) p.text += `\x1b[${x + 1}G`;
  }
}

function paintRow(
  prev: RowSnapshot,
  next: RowSnapshot,
  y: number,
  active: Paint,
): Paint {
  const move = (x: number) => `\x1b[${y + 1};${x + 1}H`;
  const p: Paint = { text: "", style: active.style, uri: active.uri };
  const limit = Math.max(prev.end, next.end);
  const spacer = (x: number) =>
    prev.widths?.[x] === 0 || next.widths?.[x] === 0;
  for (let x = 0; x < limit; ) {
    if (sameCell(prev, next, x)) {
      x++;
      continue;
    }
    let start = x;
    while (start > 0 && spacer(start)) start--;
    let end = x + 1;
    for (x++; x < limit && x <= end + 5; x++) {
      if (!sameCell(prev, next, x)) end = x + 1;
    }
    while (end < next.cells.length && spacer(end)) end++;
    x = Math.max(x, end);
    p.text += move(start);
    span(p, next, start, Math.min(end, next.end));
    if (end >= next.end && next.end < prev.end) {
      if (p.uri) p.text += CLOSE_LINK;
      if (next.end > start && next.widths?.[next.end - 1] === 0)
        p.text += `\x1b[${next.end + 1}G`;
      p.text += RESET + "\x1b[K";
      p.uri = undefined;
      p.style = BLANK;
      break;
    }
  }
  // A whole-row rewrite must at least position, reset, erase and write
  // one byte per non-padding cell. Avoid encoding it on every keystroke.
  const prefix =
    move(0) +
    (prev.end ? (active.uri ? CLOSE_LINK : "") + RESET + "\x1b[2K" : "");
  if (Buffer.byteLength(p.text) < prefix.length + (next.widths ? 0 : next.end))
    return p;
  const whole: Paint = prev.end
    ? { text: prefix, style: BLANK }
    : { ...active, text: prefix };
  span(whole, next, 0, next.end);
  return Buffer.byteLength(p.text) < Buffer.byteLength(whole.text) ? p : whole;
}

interface Band {
  top: number;
  bot: number;
  offset: number;
  command: string;
  saving: number;
}
const DEFAULT: Paint = { text: "", style: BLANK };

/** Find matching runs, score against actual changed spans (not row count),
 * then take disjoint profitable bands. Repeated blank lines need no index. */
function scrollBands(
  prev: RowSnapshot[],
  next: RowSnapshot[],
  blank: RowSnapshot,
) {
  const positions = new Map<number, number[]>();
  const costs = new Array<number>(next.length).fill(0);
  const fromBlank = new Array<number>(next.length);
  for (let y = 0; y < next.length; y++) {
    const row = prev[y];
    if (row.end) {
      const hits = positions.get(row.hash);
      if (!hits) positions.set(row.hash, [y]);
      else if (hits.length < 16) hits.push(y);
    }
    if (!sameRow(row, next[y]))
      costs[y] = Buffer.byteLength(paintRow(row, next[y], y, DEFAULT).text);
  }
  const prefix = [0];
  for (const cost of costs) prefix.push(prefix.at(-1)! + cost);
  const seen = new Map<number, number>();
  const bands: Band[] = [];
  for (let y = 0; y < next.length; y++) {
    if (!costs[y] || !next[y].end) continue;
    for (const source of positions.get(next[y].hash) ?? []) {
      const offset = source - y;
      if (
        !offset ||
        (seen.get(offset) ?? -1) >= y ||
        !sameRow(prev[source], next[y])
      )
        continue;
      let start = y,
        last = y;
      while (
        start > 0 &&
        start + offset > 0 &&
        sameRow(prev[start + offset - 1], next[start - 1])
      )
        start--;
      while (
        last + 1 < next.length &&
        last + offset + 1 < next.length &&
        sameRow(prev[last + offset + 1], next[last + 1])
      )
        last++;
      seen.set(offset, last);
      const top = Math.min(start, start + offset),
        bot = Math.max(last, last + offset);
      const command = `${RESET}\x1b[${top + 1};${bot + 1}r\x1b[${Math.abs(offset)}${offset > 0 ? "S" : "T"}\x1b[r`;
      let saving = prefix[bot + 1] - prefix[top] - command.length;
      for (
        let i = offset > 0 ? last + 1 : top;
        i <= (offset > 0 ? bot : start - 1) && saving > 0;
        i++
      ) {
        if (next[i].end)
          saving -= fromBlank[i] ??= Buffer.byteLength(
            paintRow(blank, next[i], i, DEFAULT).text,
          );
      }
      if (saving > 0) bands.push({ top, bot, offset, command, saving });
    }
  }
  const chosen: Band[] = [];
  for (const b of bands.sort((a, b) => b.saving - a.saving))
    if (!chosen.some((c) => c.top <= b.bot && c.bot >= b.top)) chosen.push(b);
  return chosen;
}

function priorityOrder(grid: VirtualGrid) {
  const order = new Set<number>();
  const y = grid.cursor?.y;
  if (y !== undefined)
    for (const d of [0, 1, -1, 2, -2])
      if (y + d >= 0 && y + d < grid.rows.length) order.add(y + d);
  for (let i = grid.rows.length - 1; i >= 0; i--) order.add(i);
  return order;
}

export interface DeltaChunk {
  text: string;
  painted: number[];
  /** A single row larger than the budget, ending at a grapheme boundary. */
  prefix?: { y: number; end: number };
}

export interface DeltaPlan {
  full: boolean;
  initial: VirtualGrid;
  target: VirtualGrid;
  chunks: DeltaChunk[];
}

/** Every chunk is a self-contained VT write with balanced link, style and
 * wrap state. Never split a control sequence or an individual grapheme. */
function paint(
  initial: VirtualGrid,
  target: VirtualGrid,
  head: string,
  budget = 0,
) {
  const chunks: DeltaChunk[] = [];
  const tail = cursorTail(target);
  let active = DEFAULT;
  let text = head,
    bytes = head.length;
  let painted: number[] = [];
  const commit = (prefix?: DeltaChunk["prefix"]) => {
    chunks.push({ text: text + finish(active) + tail, painted, prefix });
    painted = [];
    text = NO_WRAP;
    bytes = text.length;
    active = DEFAULT;
  };
  const fits = (row: Paint) =>
    bytes + Buffer.byteLength(row.text) + finish(row).length + tail.length <=
    budget;
  const order = budget ? priorityOrder(target) : target.rows.keys();
  for (const y of order) {
    const prev = initial.rows[y],
      next = target.rows[y];
    if (sameRow(prev, next)) continue;
    let row = paintRow(prev, next, y, active);
    if (budget && painted.length && !fits(row)) {
      commit();
      row = paintRow(prev, next, y, active);
    }
    if (budget && !fits(row) && next.end && budget > bytes + tail.length + 8) {
      // A color-heavy line can be larger than a whole normal chunk. Erase
      // its stale suffix once, so a preemption only needs a prefix snapshot.
      let start = 0;
      while (start < next.end && sameCell(prev, next, start)) start++;
      while (
        start > 0 &&
        (next.widths?.[start] === 0 || prev.widths?.[start] === 0)
      )
        start--;
      let erase = prev.end > start ? RESET + "\x1b[K" : "";
      while (start < next.end) {
        const move = `\x1b[${y + 1};${start + 1}H`;
        row = { text: move + erase, style: BLANK };
        erase = "";
        let size = bytes + row.text.length + tail.length;
        let x = start;
        while (x < next.end) {
          const end = x + (next.widths?.[x] || 1);
          const glyph: Paint = {
            text:
              x > start && next.widths?.[x - 1] === 0 ? `\x1b[${x + 1}G` : "",
            style: row.style,
            uri: row.uri,
          };
          span(glyph, next, x, end);
          size += Buffer.byteLength(glyph.text);
          // The mandatory header, one glyph and the cursor may themselves
          // exceed a tiny requested budget. Always make forward progress.
          if (x > start && size + finish(glyph).length > budget) break;
          row = { ...glyph, text: row.text + glyph.text };
          x = end;
        }
        if (x === next.end) break;
        text += row.text;
        active = row;
        commit({ y, end: x });
        start = x;
      }
    }
    text += row.text;
    if (budget) bytes += Buffer.byteLength(row.text);
    active = row;
    painted.push(y);
  }
  if (painted.length || head !== NO_WRAP || cursorTail(initial) !== tail)
    commit();
  return chunks;
}

/**
 * Every completed delta leaves normal rendition, no link, autowrap on and
 * the cursor at the advertised cell. For a plain edit at that cursor, the
 * literal bytes already produce the entire next grid, cursor included.
 * Never infer an edit from input: check the two authoritative screens.
 */
export function inlineEdit(
  previous: VirtualGrid,
  target: VirtualGrid,
): string | null {
  const from = previous.cursor,
    to = target.cursor;
  if (
    !from?.visible ||
    !to?.visible ||
    from.shape !== to.shape ||
    from.y !== to.y ||
    from.x === to.x ||
    from.x >= target.width ||
    to.x >= target.width ||
    from.y >= target.rows.length ||
    previous.width !== target.width ||
    previous.rows.length !== target.rows.length
  )
    return null;
  const start = Math.min(from.x, to.x);
  const end = Math.max(from.x, to.x);
  const old = previous.rows[from.y],
    next = target.rows[from.y];
  if (
    end - start > 32 ||
    (to.x < from.x && end - start !== 1) ||
    old.end > from.x ||
    next.end > to.x ||
    old.widths?.[start] === 0 ||
    next.widths?.[start] === 0
  )
    return null;
  for (let y = 0; y < target.rows.length; y++)
    if (y !== from.y && !sameRow(previous.rows[y], target.rows[y])) return null;
  for (let x = 0; x < start; x++) if (!sameCell(old, next, x)) return null;
  let text = "";
  for (let x = start; x < end; x++) {
    const cell = (to.x > from.x ? next : old).cells[x];
    if (
      cell.fg ||
      cell.bg ||
      cell.modifier ||
      cell.skip ||
      cell.hyperlink !== null ||
      cell.symbol.length !== 1 ||
      cell.symbol < " " ||
      cell.symbol > "~"
    )
      return null;
    text += cell.symbol;
  }
  return to.x > from.x ? text : "\b \b";
}

/** Plan against what was actually sent, never against an unsent backfill.
 * A live update during a progressive repaint must not clear the screen again. */
export function planDelta(
  previous: VirtualGrid | undefined,
  target: VirtualGrid,
  chunkBytes = 0,
  continuing = false,
): DeltaPlan {
  const height = target.rows.length;
  const blankRow = () => rowSnapshot(new Array(target.width).fill(BLANK), []);
  if (
    previous &&
    previous.width === target.width &&
    previous.rows.length === height
  ) {
    if (continuing)
      return {
        full: false,
        initial: previous,
        target,
        chunks: paint(previous, target, NO_WRAP, chunkBytes),
      };
    const edit = inlineEdit(previous, target);
    if (edit && (!chunkBytes || edit.length <= chunkBytes))
      return {
        full: false,
        initial: previous,
        target,
        chunks: [{ text: edit, painted: [target.cursor!.y] }],
      };
    let initial = previous;
    let chunks = paint(previous, target, NO_WRAP);
    if ((chunks[0]?.painted.length ?? 0) > 1) {
      const blank = blankRow();
      const bands = scrollBands(previous.rows, target.rows, blank);
      if (bands.length) {
        const rows = previous.rows.slice();
        let commands = "";
        for (const b of bands) {
          commands += b.command;
          for (let y = b.top; y <= b.bot; y++) {
            const src = y + b.offset;
            rows[y] = src < b.top || src > b.bot ? blank : previous.rows[src];
          }
        }
        const shifted = { ...previous, rows };
        const candidate = paint(shifted, target, commands + NO_WRAP);
        // Account for actual SGR/link sharing between spans before committing.
        if (
          Buffer.byteLength(candidate[0].text) <
          Buffer.byteLength(chunks[0].text)
        ) {
          initial = shifted;
          chunks = candidate;
        }
      }
    }
    if (
      !chunkBytes ||
      !chunks.length ||
      Buffer.byteLength(chunks[0].text) <= chunkBytes
    )
      return { full: false, initial, target, chunks };
    // A burst can exceed one chunk while most of the viewport is intact.
    // Keep its dictionary and untouched rows. Continuing an interrupted
    // update already uses the exact partially painted grid above.
    if (
      initial === previous &&
      (chunks[0].painted.length === 1 || chunks[0].painted.length * 2 <= height)
    )
      return {
        full: false,
        initial,
        target,
        chunks: paint(initial, target, NO_WRAP, chunkBytes),
      };
  }
  const initial = {
    width: target.width,
    rows: new Array(height).fill(blankRow()),
    cursor: null,
  };
  const chunks = paint(initial, target, TERMINAL_FRAME_HEAD, chunkBytes);
  return { full: true, initial, target, chunks };
}

export function appliedGrid(
  plan: DeltaPlan,
  index: number,
  previous?: VirtualGrid,
): VirtualGrid {
  if (index === plan.chunks.length - 1) return plan.target;
  const rows = (index ? previous! : plan.initial).rows.slice();
  for (const y of plan.chunks[index].painted) rows[y] = plan.target.rows[y];
  const prefix = plan.chunks[index].prefix;
  if (prefix) {
    const row = plan.target.rows[prefix.y];
    rows[prefix.y] = rowSnapshot(
      row.cells.slice().fill(BLANK, prefix.end),
      row.links,
    );
  }
  return { ...plan.target, rows };
}
