import { FLOATING_ROW, floatingRow } from "termglide/scroll";
import {
  isWideTerminalCharacter,
  parseTerminalColor,
  type RenderState,
  TerminalTextScreen,
  type TerminalTextStyle,
  type TerminalTheme,
  terminalPaletteColor,
} from "./terminalEngine";
import type { TerminalHistoryViewport } from "./terminalHistorySelection";
import { snapScrollOffsetToDevicePixel } from "./terminalSmoothScroll";

/**
 * Rows just outside the viewport, for drawing while a smooth scroll shows a
 * fraction of a line (or more, ahead of the server) beyond the screen: a port
 * of the Windows client's ScrollbackRowCache and its overscan strip.
 */

// restty's style flags (RenderState.styleFlags).
export const STYLE_BOLD = 1;
export const STYLE_ITALIC = 2;
export const STYLE_FAINT = 4;
export const STYLE_INVERSE = 1 << 4;
export const STYLE_INVISIBLE = 1 << 5;
export const STYLE_STRIKE = 1 << 6;
export const STYLE_UNDERLINE_MASK = 0x700;
const BOLD_BRIGHTEN = 0.18;
const FAINT_ALPHA = 0.6;

/** One immutable terminal row. */
export type CachedRow = {
  cols: number;
  /** Each cell's text; "" when empty and for a wide glyph's second cell. */
  chars: string[];
  /** 0 narrow, 1 wide (two cells), 2 the cell a wide glyph spills into. */
  wide: Uint8Array;
  flags: Uint16Array;
  /** Packed 0xRRGGBBAA; alpha 0 is the theme's default colour. */
  fg: Uint32Array;
  bg: Uint32Array;
  /** Content and style hash of a live row (0 when unknown). */
  hash: number;
  /** The row's text, right-trimmed: matches rows across sources. */
  key: string;
  /** No text and no background. */
  blank: boolean;
};

function packRgba(r: number, g: number, b: number, a: number) {
  return (
    (((r & 255) << 24) | ((g & 255) << 16) | ((b & 255) << 8) | (a & 255)) >>> 0
  );
}

function makeRow(
  cols: number,
  chars: string[],
  wide: Uint8Array,
  flags: Uint16Array,
  fg: Uint32Array,
  bg: Uint32Array,
  hash: number,
): CachedRow {
  let key = "";
  let blank = true;
  for (let col = 0; col < cols; col++) {
    if (wide[col] === 2) continue;
    const text = chars[col] ?? "";
    key += text || " ";
    if (text || (bg[col]! & 255) !== 0) blank = false;
  }
  return {
    cols,
    chars,
    wide,
    flags,
    fg,
    bg,
    hash,
    key: key.trimEnd(),
    blank,
  };
}

/** FNV-1a over a live row's cells; never 0. */
export function renderStateRowHash(
  state: RenderState,
  row: number,
  cols = state.cols,
): number {
  const base = row * state.cols;
  let hash = 0x811c9dc5;
  const mix = (value: number) => {
    hash = Math.imul(hash ^ (value >>> 0), 0x01000193);
  };
  for (let col = 0; col < cols; col++) {
    const index = base + col;
    mix(state.codepoints?.[index] ?? 0);
    const extra = state.graphemeLen?.[index] ?? 0;
    if (extra && state.graphemeOffset && state.graphemeBuffer) {
      const offset = state.graphemeOffset[index] ?? 0;
      for (let i = 0; i < extra; i++)
        mix(state.graphemeBuffer[offset + i] ?? 0);
    }
    mix(((state.wide?.[index] ?? 0) << 16) | (state.styleFlags?.[index] ?? 0));
    const at = index * 4;
    const fg = state.fgBytes;
    const bg = state.bgBytes;
    if (fg) mix(packRgba(fg[at]!, fg[at + 1]!, fg[at + 2]!, fg[at + 3]!));
    if (bg) mix(packRgba(bg[at]!, bg[at + 1]!, bg[at + 2]!, bg[at + 3]!));
  }
  return hash >>> 0 || 1;
}

/** Copies one row out of a render state, whose views die with the frame. */
export function captureRenderStateRow(
  state: RenderState,
  row: number,
  hash = renderStateRowHash(state, row),
  cols = state.cols,
): CachedRow {
  const base = row * state.cols;
  const chars = new Array<string>(cols);
  const wide = new Uint8Array(cols);
  const flags = new Uint16Array(cols);
  const fg = new Uint32Array(cols);
  const bg = new Uint32Array(cols);
  for (let col = 0; col < cols; col++) {
    const index = base + col;
    const code = state.codepoints?.[index] ?? 0;
    let text = "";
    if (code) {
      const extra = state.graphemeLen?.[index] ?? 0;
      text =
        extra && state.graphemeOffset && state.graphemeBuffer
          ? String.fromCodePoint(
              code,
              ...state.graphemeBuffer.subarray(
                state.graphemeOffset[index] ?? 0,
                (state.graphemeOffset[index] ?? 0) + extra,
              ),
            )
          : String.fromCodePoint(code);
    }
    chars[col] = text;
    wide[col] = state.wide?.[index] ?? 0;
    flags[col] = state.styleFlags?.[index] ?? 0;
    const at = index * 4;
    const f = state.fgBytes;
    const b = state.bgBytes;
    if (f) fg[col] = packRgba(f[at]!, f[at + 1]!, f[at + 2]!, f[at + 3]!);
    if (b) bg[col] = packRgba(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!);
  }
  return makeRow(cols, chars, wide, flags, fg, bg, hash);
}

/**
 * Whether a live row shows anything: a non-space character, a background or
 * an inverse cell.
 */
export function renderStateRowNonBlank(
  state: RenderState,
  row: number,
  cols = state.cols,
): boolean {
  const base = row * state.cols;
  const bg = state.bgBytes;
  for (let col = 0; col < cols; col++) {
    const index = base + col;
    const code = state.codepoints?.[index] ?? 0;
    if (code !== 0 && code !== 32) return true;
    if (bg && bg[index * 4 + 3] !== 0) return true;
    if ((state.styleFlags?.[index] ?? 0) & STYLE_INVERSE) return true;
  }
  return false;
}

/**
 * The drawn viewport as cached rows, reusing `previous` rows whose hash still
 * matches so an unchanged row costs a hash and no copy.
 */
export function snapshotRenderState(
  state: RenderState,
  previous: readonly CachedRow[] = [],
  viewport: { cols: number; rows: number } = state,
): { rows: CachedRow[]; hashes: Uint32Array; nonBlank: Uint8Array } {
  // A split can leave a blank column or row at the trailing edge. Skip
  // that padding but keep the engine's physical row stride when reading.
  const { cols, rows: height } = viewport;
  const reusable = new Map<number, CachedRow>();
  for (const row of previous)
    if (row.hash && row.cols === cols) reusable.set(row.hash, row);
  const rows: CachedRow[] = [];
  const hashes = new Uint32Array(height);
  const nonBlank = new Uint8Array(height);
  for (let row = 0; row < height; row++) {
    const hash = renderStateRowHash(state, row, cols);
    hashes[row] = hash;
    nonBlank[row] = renderStateRowNonBlank(state, row, cols) ? 1 : 0;
    rows.push(
      reusable.get(hash) ?? captureRenderStateRow(state, row, hash, cols),
    );
  }
  return { rows, hashes, nonBlank };
}

/** The rows' text for termglide, whatever their colours. */
export function scrollDigest(rows: readonly CachedRow[]) {
  const floating = floatingRow(rows.map(({ key }) => key));
  return {
    hashes: rows.map(({ key }, row) => {
      if (row === floating) return FLOATING_ROW;
      let hash = 5381;
      for (let i = 0; i < key.length; i++)
        hash = (Math.imul(hash, 33) + key.charCodeAt(i)) | 0;
      return hash;
    }),
    nonBlank: rows.map(({ key }) => key.trim() !== ""),
  };
}

const cssColorCache = new Map<string, number>();

function cssToPacked(value: string | undefined): number {
  if (!value) return 0;
  let packed = cssColorCache.get(value);
  if (packed === undefined) {
    const color = parseTerminalColor(value);
    packed = color ? packRgba(color.r, color.g, color.b, color.a ?? 255) : 0;
    if (cssColorCache.size > 512) cssColorCache.clear();
    cssColorCache.set(value, packed);
  }
  return packed;
}

function stylePacked(
  value: number | string | undefined,
  theme: TerminalTheme,
): number {
  if (value === undefined) return 0;
  return cssToPacked(
    typeof value === "number" ? terminalPaletteColor(value, theme) : value,
  );
}

function styleFlags(style: TerminalTextStyle) {
  return (
    (style.bold ? STYLE_BOLD : 0) |
    (style.italic ? STYLE_ITALIC : 0) |
    (style.faint ? STYLE_FAINT : 0) |
    (style.inverse ? STYLE_INVERSE : 0) |
    (style.underline ? 0x100 : 0)
  );
}

const graphemes =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

function splitGraphemes(text: string): string | string[] {
  // History prefetch can parse hundreds of lines during a fling. Plain
  // ASCII needs neither Intl segmentation nor a temporary array per run.
  if (/^[ -~]*$/.test(text)) return text;
  if (!graphemes) return Array.from(text);
  return Array.from(graphemes.segment(text), (part) => part.segment);
}

export const MAX_PARSE_ROWS = 1000;

/**
 * Parses `terminal.history` text (pre-wrapped lines with SGR colours) into
 * rows `cols` wide, keeping at most the last 1000 lines.
 */
export function parseHistoryRows(
  text: string,
  cols: number,
  theme: TerminalTheme,
): CachedRow[] {
  if (!text || cols < 2) return [];
  let lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length > MAX_PARSE_ROWS) lines = lines.slice(-MAX_PARSE_ROWS);
  const screen = new TerminalTextScreen(lines.length);
  // Reset first: the slice may start inside an earlier line's SGR state.
  screen.write(`\x1b[0m${lines.join("\n")}`);
  const rows: CachedRow[] = [];
  for (let index = 0; index < lines.length; index++) {
    const chars = new Array<string>(cols).fill("");
    const wide = new Uint8Array(cols);
    const flags = new Uint16Array(cols);
    const fg = new Uint32Array(cols);
    const bg = new Uint32Array(cols);
    let col = 0;
    for (const run of screen.lines[index] ?? []) {
      const runFlags = styleFlags(run.style);
      const runFg = stylePacked(run.style.fg, theme);
      const runBg = stylePacked(run.style.bg, theme);
      for (const char of splitGraphemes(run.text)) {
        if (col >= cols) break;
        const width = isWideTerminalCharacter(char) ? 2 : 1;
        if (width === 2 && col + 1 >= cols) break;
        chars[col] = char;
        wide[col] = width === 2 ? 1 : 0;
        for (let cell = col; cell < col + width; cell++) {
          flags[cell] = runFlags;
          fg[cell] = runFg;
          bg[cell] = runBg;
        }
        if (width === 2) wide[col + 1] = 2;
        col += width;
      }
    }
    rows.push(makeRow(cols, chars, wide, flags, fg, bg, 0));
  }
  return rows;
}

type Entry = { row: CachedRow; fromLive: boolean };

/**
 * Bounded rows by absolute scrollback line (`history.top + row`), from live
 * frames and prefetched history, plus the rows a scroll just pushed off the
 * screen (kept even before history arrives).
 */
export class WebScrollbackCache {
  static readonly MAX_CACHED_ROWS = 1500;
  static readonly EVICT_TARGET_ROWS = 1350;
  static readonly MAX_OVERSCAN_ROWS = 64;

  private absolute = new Map<number, Entry>();
  private topOverscan: CachedRow[] = [];
  private bottomOverscan: CachedRow[] = [];
  private hasAbsolute = false;
  private revision = 0;
  private cols = 0;
  private total = 0;
  private anchorLine = 0;
  private overscanCols = 0;
  private overscanRows = 0;
  private versionValue = 0;

  /** Changes whenever a lookup could answer differently. */
  get version(): number {
    return this.versionValue;
  }

  get cachedAbsoluteCount(): number {
    return this.absolute.size;
  }

  get currentRevision(): number {
    return this.revision;
  }

  /** Records the drawn viewport at its absolute lines. */
  captureViewport(
    history: TerminalHistoryViewport,
    rows: readonly CachedRow[],
  ): void {
    const cols = history.cols;
    if (cols <= 0 || history.rows <= 0 || rows.length < history.rows) return;
    if (rows.some((row, index) => index < history.rows && row.cols !== cols))
      return;
    let changed = false;
    if (this.hasAbsolute && this.cols !== cols) {
      this.absolute.clear();
      this.topOverscan = [];
      this.bottomOverscan = [];
      changed = true;
    } else if (this.hasAbsolute && this.revision !== history.revision) {
      if (history.total < this.total || !this.verifyAlignment(history, rows)) {
        if (
          this.absolute.size ||
          this.topOverscan.length ||
          this.bottomOverscan.length
        )
          changed = true;
        this.absolute.clear();
        this.topOverscan = [];
        this.bottomOverscan = [];
      } else {
        // Bounded scrollback rollover can evict older lines while keeping
        // `history.total` constant and leaving repeated lines on screen. Drop
        // off-viewport rows on any revision change so `readAhead` refreshes
        // from live restty before a drag can reveal stale rows.
        const viewEnd = history.top + history.rows;
        for (const line of this.absolute.keys()) {
          if (line < history.top || line >= viewEnd) {
            this.absolute.delete(line);
            changed = true;
          }
        }
        if (this.topOverscan.length || this.bottomOverscan.length) {
          this.topOverscan = [];
          this.bottomOverscan = [];
          changed = true;
        }
      }
    }
    this.hasAbsolute = true;
    this.revision = history.revision;
    this.cols = cols;
    this.total = history.total;
    this.anchorLine = history.top + Math.floor(history.rows / 2);
    for (let r = 0; r < history.rows; r++) {
      const line = history.top + r;
      if (line < 0) continue;
      const row = rows[r]!;
      const existing = this.absolute.get(line);
      if (existing?.fromLive && existing.row === row) continue;
      this.absolute.set(line, { row, fromLive: true });
      changed = true;
    }
    if (this.absolute.size > WebScrollbackCache.MAX_CACHED_ROWS)
      this.evictFarthest();
    if (changed) this.versionValue++;
  }

  /**
   * Keeps the rows a shift of `deltaRows` (positive = scrolled up into
   * history) pushed off the previous screen `prevRows`.
   */
  recordShiftOverscan(deltaRows: number, prevRows: readonly CachedRow[]): void {
    const rows = prevRows.length;
    const cols = prevRows[0]?.cols ?? 0;
    if (deltaRows === 0 || rows <= 0 || cols <= 0) return;
    if (this.overscanCols !== cols || this.overscanRows !== rows) {
      this.topOverscan = [];
      this.bottomOverscan = [];
      this.overscanCols = cols;
      this.overscanRows = rows;
    }
    const max = WebScrollbackCache.MAX_OVERSCAN_ROWS;
    if (deltaRows > 0) {
      // Content moved down: the old bottom rows now lie below the screen.
      const k = deltaRows;
      this.topOverscan.splice(0, Math.min(k, this.topOverscan.length));
      if (k >= rows) this.bottomOverscan = [];
      const count = Math.min(k, rows);
      this.bottomOverscan.unshift(...prevRows.slice(rows - count));
      if (this.bottomOverscan.length > max) this.bottomOverscan.length = max;
    } else {
      // Content moved up: the old top rows now lie above the screen.
      const k = -deltaRows;
      this.bottomOverscan.splice(0, Math.min(k, this.bottomOverscan.length));
      if (k >= rows) this.topOverscan = [];
      const count = Math.min(k, rows);
      this.topOverscan.unshift(...prevRows.slice(0, count).reverse());
      if (this.topOverscan.length > max) this.topOverscan.length = max;
    }
    this.versionValue++;
  }

  /**
   * The row at `relativeRow` from the viewport top (negative above, `rows`
   * and beyond below), by absolute line when known.
   */
  getRow(
    relativeRow: number,
    history: TerminalHistoryViewport | undefined | null,
    viewportRows: number,
    cols: number,
  ): CachedRow | undefined {
    if (
      history &&
      this.hasAbsolute &&
      this.cols === cols &&
      history.cols === cols &&
      this.revision === history.revision
    ) {
      const line = history.top + relativeRow;
      if (line >= 0 && line < history.total) {
        const entry = this.absolute.get(line);
        if (entry) return entry.row;
      }
    }
    return this.relativeOverscanRow(relativeRow, viewportRows, cols);
  }

  /** Whether the row at `relativeRow` is cached at its absolute line. */
  hasLine(relativeRow: number, history: TerminalHistoryViewport): boolean {
    return (
      this.hasAbsolute &&
      this.cols === history.cols &&
      this.revision === history.revision &&
      this.absolute.has(history.top + relativeRow)
    );
  }

  /** Whether the row at `relativeRow` is backed by an authoritative live capture. */
  hasLiveLine(relativeRow: number, history: TerminalHistoryViewport): boolean {
    return (
      this.hasAbsolute &&
      this.cols === history.cols &&
      this.revision === history.revision &&
      this.absolute.get(history.top + relativeRow)?.fromLive === true
    );
  }

  /**
   * Contiguous cached absolute-line interval `[start, end)` containing the
   * current viewport `[history.top, history.top + history.rows)`.
   */
  coverageAround(history: TerminalHistoryViewport): {
    start: number;
    end: number;
  } {
    const viewStart = Math.max(0, history.top);
    const viewEnd = Math.min(history.total, viewStart + history.rows);
    if (
      !this.hasAbsolute ||
      this.cols !== history.cols ||
      this.revision !== history.revision
    ) {
      return {
        start: Math.max(0, viewStart - this.topOverscan.length),
        end: Math.min(history.total, viewEnd + this.bottomOverscan.length),
      };
    }
    let start = viewStart;
    while (start > 0 && this.absolute.has(start - 1)) start--;
    let end = viewEnd;
    while (end < history.total && this.absolute.has(end)) end++;
    return { start, end };
  }

  /**
   * Contiguous live-captured absolute-line interval `[start, end)` containing
   * the current viewport. Advisory passive preview rows do not satisfy this,
   * so foreground `readAhead` promotes them to authoritative live rows.
   */
  liveCoverageAround(history: TerminalHistoryViewport): {
    start: number;
    end: number;
  } {
    const viewStart = Math.max(0, history.top);
    const viewEnd = Math.min(history.total, viewStart + history.rows);
    if (
      !this.hasAbsolute ||
      this.cols !== history.cols ||
      this.revision !== history.revision
    ) {
      // Absent or revision-mismatched cache has zero verified live coverage:
      // signal the caller to capture the current viewport before reading ahead.
      return { start: viewStart, end: viewStart };
    }
    // Check the viewport itself first: if any visible line isn't live, start
    // at viewStart so the caller captures the viewport before reading ahead.
    for (let line = viewStart; line < viewEnd; line++) {
      if (!this.absolute.get(line)?.fromLive) {
        return { start: viewStart, end: viewStart };
      }
    }
    let start = viewStart;
    while (start > 0 && this.absolute.get(start - 1)?.fromLive) start--;
    let end = viewEnd;
    while (end < history.total && this.absolute.get(end)?.fromLive) end++;
    return { start, end };
  }

  /**
   * Adds prefetched history rows at the absolute lines they align to, found
   * by matching their text against the live viewport `liveRows`. Rows the
   * live screen recorded win. When `requireAlignment` is true (e.g. passive
   * plain-text previews), refuses to ingest unless multiple distinct live rows
   * align confidently. Returns how many rows were added.
   */
  ingestHistoryRows(
    parsed: readonly CachedRow[],
    history: TerminalHistoryViewport,
    liveRows: readonly CachedRow[] = [],
    options?: { requireAlignment?: boolean },
  ): number {
    const cols = parsed[0]?.cols ?? 0;
    if (!parsed.length || cols !== history.cols || history.total <= 0) return 0;
    if (this.hasAbsolute && (this.cols !== cols || this.total > history.total))
      return 0;
    const alignment = resolveHistoryAlignment(
      parsed,
      history.top,
      history.total,
      liveRows,
    );
    if (options?.requireAlignment) {
      const minNeeded = Math.min(2, alignment.liveNonBlank);
      if (
        alignment.liveNonBlank === 0 ||
        alignment.matches < minNeeded ||
        alignment.distinct < minNeeded
      ) {
        return 0;
      }
    } else if (
      alignment.liveNonBlank >= 2 &&
      alignment.matches === 0 &&
      history.top + liveRows.length >= history.total
    ) {
      // At the live bottom, authoritative history must overlap the visible screen.
      return 0;
    }
    if (!this.hasAbsolute) {
      this.hasAbsolute = true;
      this.revision = history.revision;
      this.cols = cols;
      this.total = history.total;
      this.anchorLine = Math.max(0, history.top);
    }
    const base = alignment.base;
    const limit = Math.max(this.total, history.total);
    let added = 0;
    for (let i = 0; i < parsed.length; i++) {
      const line = base + i;
      if (line < 0 || line >= limit) continue;
      if (this.absolute.get(line)?.fromLive) continue;
      this.absolute.set(line, { row: parsed[i]!, fromLive: false });
      added++;
    }
    if (this.absolute.size > WebScrollbackCache.MAX_CACHED_ROWS)
      this.evictFarthest();
    if (added) this.versionValue++;
    return added;
  }

  /**
   * Demotes all cached rows from authoritative live status and discards
   * shift-overscan strips (e.g. when detaching or mounting a new attachment
   * onto a shared connection cache) so history above/below the viewport must
   * be freshly verified before smooth translation exposes it.
   */
  demoteLiveRows(): void {
    let changed = this.topOverscan.length > 0 || this.bottomOverscan.length > 0;
    this.topOverscan = [];
    this.bottomOverscan = [];
    for (const [line, entry] of this.absolute) {
      if (entry.fromLive) {
        this.absolute.set(line, { row: entry.row, fromLive: false });
        changed = true;
      }
    }
    if (changed) this.versionValue++;
  }

  clear(): void {
    this.absolute.clear();
    this.topOverscan = [];
    this.bottomOverscan = [];
    this.hasAbsolute = false;
    this.revision = 0;
    this.cols = 0;
    this.total = 0;
    this.anchorLine = 0;
    this.overscanCols = 0;
    this.overscanRows = 0;
    this.versionValue++;
  }

  private relativeOverscanRow(
    relativeRow: number,
    viewportRows: number,
    cols: number,
  ): CachedRow | undefined {
    if (this.overscanCols !== cols) return undefined;
    if (relativeRow < 0) return this.topOverscan[-relativeRow - 1];
    if (relativeRow >= viewportRows)
      return this.bottomOverscan[relativeRow - viewportRows];
    return undefined;
  }

  /**
   * Whether cached rows still sit at the right lines after a revision bump
   * (a spinner, new output, or a remount): requires multiple distinct matching
   * non-blank rows when comparable rows exist so a repeated prompt or status
   * bar cannot preserve stale scrollback.
   */
  private verifyAlignment(
    history: TerminalHistoryViewport,
    rows: readonly CachedRow[],
  ): boolean {
    if (!this.absolute.size) return true;
    let checked = 0;
    let matches = 0;
    const distinct = new Set<string>();
    for (let r = 0; r < history.rows; r++) {
      const existing = this.absolute.get(history.top + r);
      const live = rows[r];
      if (!existing || !live || existing.row.blank || live.blank) continue;
      checked++;
      if (existing.row.key === live.key) {
        matches++;
        if (distinct.size < 2) distinct.add(live.key);
      }
    }
    // Require at least two distinct non-blank matching lines to trust cached
    // scrollback across a revision change (including remounts with an identical
    // line count and a single generic prompt like "$").
    return (
      checked >= 2 &&
      matches >= 2 &&
      distinct.size >= 2 &&
      matches * 2 >= checked
    );
  }

  private evictFarthest() {
    const excess = this.absolute.size - WebScrollbackCache.EVICT_TARGET_ROWS;
    if (excess <= 0) return;
    const anchor = this.anchorLine;
    const lines = [...this.absolute.keys()].sort(
      (a, b) => Math.abs(b - anchor) - Math.abs(a - anchor),
    );
    for (let i = 0; i < excess; i++) this.absolute.delete(lines[i]!);
  }
}

function resolveHistoryAlignment(
  parsed: readonly CachedRow[],
  top: number,
  total: number,
  liveRows: readonly CachedRow[],
): { base: number; matches: number; distinct: number; liveNonBlank: number } {
  const count = parsed.length;
  const defaultBase = total >= count ? total - count : Math.max(0, top - count);
  const viewportRows = liveRows.length;
  let liveNonBlank = 0;
  for (let r = 0; r < viewportRows; r++) {
    if (!liveRows[r]!.blank) liveNonBlank++;
  }
  if (!viewportRows || total <= 0) {
    return { base: defaultBase, matches: 0, distinct: 0, liveNonBlank };
  }
  const minCandidate = Math.max(0, total - viewportRows - count - 4);
  const maxCandidate = Math.max(minCandidate, total - count + 4);
  let bestBase = defaultBase;
  let bestMatches = 0;
  let bestDistinct = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  const test = (candidate: number) => {
    if (candidate < 0) return;
    let matches = 0;
    const distinct = new Set<string>();
    for (let r = 0; r < viewportRows; r++) {
      const p = top + r - candidate;
      if (p < 0 || p >= count) continue;
      const row = parsed[p]!;
      if (row.blank || liveRows[r]!.blank) continue;
      if (row.key === liveRows[r]!.key) {
        matches++;
        if (distinct.size < 2) distinct.add(row.key);
      }
    }
    if (!matches) return;
    const distance = Math.abs(candidate - defaultBase);
    if (
      matches > bestMatches ||
      (matches === bestMatches && distinct.size > bestDistinct) ||
      (matches === bestMatches &&
        distinct.size === bestDistinct &&
        distance < bestDistance)
    ) {
      bestMatches = matches;
      bestDistinct = distinct.size;
      bestBase = candidate;
      bestDistance = distance;
    }
  };
  for (let candidate = minCandidate; candidate <= maxCandidate; candidate++)
    test(candidate);
  if (
    top >= count &&
    (top - count < minCandidate || top - count > maxCandidate)
  )
    test(top - count);
  return {
    base: bestMatches > 0 ? bestBase : defaultBase,
    matches: bestMatches,
    distinct: bestDistinct,
    liveNonBlank,
  };
}

/**
 * The absolute line of the first parsed history row: by default the text
 * ends at the live bottom; the live viewport's text decides otherwise (the
 * history may trim trailing blank lines).
 */
export function resolveHistoryBaseLine(
  parsed: readonly CachedRow[],
  top: number,
  total: number,
  liveRows: readonly CachedRow[],
): number {
  return resolveHistoryAlignment(parsed, top, total, liveRows).base;
}

/** What the overscan layer draws from. */
export type OverscanView = {
  cache: WebScrollbackCache;
  history: TerminalHistoryViewport | undefined;
  rows: number;
  cols: number;
  /** Cell size in device pixels, and the pixel ratio. */
  cellW: number;
  cellH: number;
  dpr: number;
  fontFamily: string;
  /** CSS pixels. */
  fontSize: number;
  theme: TerminalTheme;
};

/** What a row is painted with. */
type RowStyle = Pick<
  OverscanView,
  "cellW" | "cellH" | "dpr" | "fontFamily" | "fontSize" | "theme"
>;

type RowCanvas = HTMLCanvasElement | OffscreenCanvas;
type Context2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/**
 * A row a scroll pushed out of a full-screen app's band: its cells, and the
 * pixels the engine drew for it when its frame was captured.
 */
export type TuiExitedRow = { row: CachedRow; pixels: RowCanvas | null };

/** A full-screen app's scrolling band, drawn mid-glide over the screen. */
export type TuiRegionView = RowStyle & {
  /** The screen's current rows. */
  rows: readonly CachedRow[];
  cols: number;
  regionTop: number;
  regionBottom: number;
  /** CSS pixels; positive moves the band's rows down. */
  offsetPx: number;
  /** Rows that left the band, top to bottom: above it for a positive offset. */
  exitingRows: readonly TuiExitedRow[];
};

const ROW_BITMAP_LIMIT = 48;

/**
 * Shifts the canvas (and its graphics overlay) by the smooth scroll offset,
 * clipped to the grid so no row bleeds into the padding, and shows the rows
 * it uncovers in a strip whose edge meets the screen's with no seam.
 */
export class WebScrollOverscanLayer {
  readonly canvas: HTMLCanvasElement;
  private applied = false;
  private rowBitmaps = new Map<CachedRow, RowCanvas>();
  private styleKey = "";
  private paintKey = "";
  private colors = new Map<number, string>();
  private themeBg = "";
  private themeFg = "";
  private baseline = 0;
  private stripRows = 0;
  private stripBelow = false;
  private regionCanvas: HTMLCanvasElement | null = null;
  private regionPainted: (CachedRow | TuiExitedRow | undefined)[] = [];
  private regionPaintedFrame = 0;
  private regionStyleKey = "";
  private regionLayout = "";
  private regionExtra = 0;
  /** The rows of a long strip that are painted, `[from, to)`. */
  private regionWindow: [number, number] = [0, 0];
  private frame: RowCanvas | null = null;
  private frameVersion = 0;
  private frameHashes?: Uint32Array;

  get capturedHashes() {
    return this.frameHashes;
  }

  constructor(
    private readonly host: HTMLElement,
    private readonly screen: HTMLElement,
    private readonly graphics: () => HTMLElement | null = () => null,
  ) {
    this.canvas = host.ownerDocument.createElement("canvas");
    this.canvas.className = "terminal-scroll-overscan";
    this.canvas.hidden = true;
    this.canvas.setAttribute("aria-hidden", "true");
    host.append(this.canvas);
  }

  /** Whether the screen is shifted now. */
  get active(): boolean {
    return this.applied;
  }

  /** Shows the screen shifted by `offsetPx` CSS pixels (0 restores it). */
  apply(offsetPx: number, view: OverscanView | null): void {
    let rounded = view ? snapScrollOffsetToDevicePixel(offsetPx, view.dpr) : 0;
    if (!view || rounded === 0 || view.rows <= 0 || view.cols <= 0) {
      this.hide();
      return;
    }
    const { dpr, cellW, cellH, rows, cols } = view;
    const below = rounded < 0;
    // Strict zero-blank coverage: never translate past rows actually present
    // in the cache, eliminating blank-strip flashes under fast flings or high RTT.
    const cell = cellH / dpr;
    const wanted = Math.min(rows * 2, Math.ceil(Math.abs(rounded) / cell));
    let covered = 0;
    for (let i = 0; i < wanted; i++) {
      if (
        !view.cache.getRow(below ? rows + i : -1 - i, view.history, rows, cols)
      ) {
        break;
      }
      covered = i + 1;
    }
    rounded = Math.sign(rounded) * Math.min(Math.abs(rounded), covered * cell);
    if (rounded === 0) {
      this.hide();
      return;
    }
    // Prepare and paint the strip BEFORE shifting the screen so a failed 2D
    // canvas context can never leave an exposed blank gap.
    const needed = Math.min(
      rows * 2 + 2,
      Math.ceil((Math.abs(rounded) * dpr) / cellH),
    );
    const width = Math.max(1, Math.round(cols * cellW));
    let repaint = below !== this.stripBelow || this.canvas.width !== width;
    let nextStripRows = this.stripRows;
    if (repaint || needed > this.stripRows) {
      nextStripRows = Math.min(rows * 2 + 2, needed + 2);
      repaint = true;
    }
    const desiredHeight = Math.max(1, Math.round(nextStripRows * cellH));
    if (this.canvas.height !== desiredHeight) {
      repaint = true;
    }
    this.updateStyle(view);
    const key = `${this.styleKey}|${below}|${nextStripRows}|${view.cache.version}|${view.history?.top}|${view.history?.revision}|${rows}x${cols}`;
    if (repaint || key !== this.paintKey) {
      if (this.canvas.width !== width) this.canvas.width = width;
      if (this.canvas.height !== desiredHeight)
        this.canvas.height = desiredHeight;
      const ctx = this.canvas.getContext("2d");
      if (!ctx) {
        this.hide();
        return;
      }
      this.stripRows = nextStripRows;
      this.stripBelow = below;
      const height = this.canvas.height;
      ctx.clearRect(0, 0, width, height);
      const used = new Set<CachedRow>();
      const visibleNeeded = Math.min(
        this.stripRows,
        Math.ceil(Math.abs(rounded) / cell),
      );
      for (let i = 0; i < this.stripRows; i++) {
        const relative = below ? rows + i : -1 - i;
        const y = below ? i * cellH : height - (i + 1) * cellH;
        const row = view.cache.getRow(relative, view.history, rows, cols);
        if (!row) {
          if (i < visibleNeeded) {
            this.paintKey = "";
            this.hide();
            return;
          }
          ctx.fillStyle = this.themeBg;
          ctx.fillRect(0, y, width, cellH);
          continue;
        }
        used.add(row);
        const bitmap = this.rowBitmap(row, view);
        if (bitmap) {
          ctx.drawImage(bitmap, 0, y);
        } else {
          // Direct-paint fallback when offscreen 2D contexts are unavailable.
          this.paintRow(ctx, row, view, width, cellH, y);
        }
      }
      this.paintKey = key;
      this.trimBitmaps(used);
    }

    const left = this.screen.offsetLeft;
    const top = this.screen.offsetTop;
    const gridHeight = (rows * cellH) / dpr;
    const gridWidth = (cols * cellW) / dpr;
    const visible = Math.min(Math.abs(rounded), gridHeight);
    const transform = `translate3d(0px, ${rounded}px, 0px)`;
    const clip =
      rounded > 0
        ? `inset(0px 0px ${visible}px 0px)`
        : `inset(${visible}px 0px 0px 0px)`;
    for (const element of [this.screen, this.graphics()]) {
      if (!element) continue;
      element.style.transform = transform;
      element.style.clipPath = clip;
    }
    this.applied = true;

    const strip = (this.stripRows * cellH) / dpr;
    const shift = Math.abs(rounded);
    const style = this.canvas.style;
    style.left = `${left}px`;
    style.top = `${top}px`;
    style.width = `${gridWidth}px`;
    style.height = `${strip}px`;
    style.transform = `translate3d(0px, ${
      below ? gridHeight + rounded : rounded - strip
    }px, 0px)`;
    // Only the part over the grid shows; the screen covers the rest.
    const near = Math.max(0, strip - shift);
    const far = Math.max(0, shift - gridHeight);
    style.clipPath = below
      ? `inset(${far}px 0px ${near}px 0px)`
      : `inset(${near}px 0px ${far}px 0px)`;
    this.canvas.hidden = false;
  }

  /** A detached, opaque preview. Repaint only rows that changed since the
   * previous visit. A WebGL drawing buffer cannot be read at unmount. */
  paintScreen(
    state: RenderState | CachedRow[],
    view: RowStyle,
    previous?: { canvas: HTMLCanvasElement; hashes: Uint32Array },
  ) {
    const cols = Array.isArray(state) ? state[0]?.cols : state.cols;
    const rows = Array.isArray(state) ? state.length : state.rows;
    if (!cols || !rows) return null;
    const width = Math.round(cols * view.cellW);
    const height = Math.round(rows * view.cellH);
    if (width * height > 8 * 1024 * 1024) return null;
    if (previous?.canvas.width !== width || previous.canvas.height !== height)
      previous = undefined;
    const canvas =
      previous?.canvas ?? this.host.ownerDocument.createElement("canvas");
    if (!previous) {
      canvas.width = width;
      canvas.height = height;
      canvas.style.width = `${width / view.dpr}px`;
      canvas.style.height = `${height / view.dpr}px`;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    this.updateStyle(view);
    const hashes = new Uint32Array(rows);
    // Reuse the last live scroll capture, including the engine's shaping
    // of wide glyphs. Rows changed since the capture are painted below.
    let source = previous?.hashes;
    if (
      !source &&
      !Array.isArray(state) &&
      this.frame &&
      this.frameHashes &&
      this.frame.width >= width &&
      this.frame.height >= height
    ) {
      ctx.drawImage(this.frame, 0, 0);
      source = this.frameHashes;
    }
    for (let i = 0; i < rows; i++) {
      const hash = Array.isArray(state) ? 0 : renderStateRowHash(state, i);
      hashes[i] = hash;
      if (hash && source?.[i] === hash) continue;
      const row = Array.isArray(state)
        ? state[i]!
        : captureRenderStateRow(state, i, hash);
      const y = Math.round(i * view.cellH);
      ctx.setTransform(1, 0, 0, 1, 0, y);
      this.paintRow(
        ctx,
        row,
        view,
        width,
        Math.round((i + 1) * view.cellH) - y,
      );
    }
    ctx.resetTransform();
    return { canvas, hashes };
  }

  /** Restores the unshifted screen and hides the strip. */
  hide(): void {
    if (!this.applied) return;
    this.applied = false;
    for (const element of [this.screen, this.graphics()]) {
      if (!element) continue;
      element.style.transform = "";
      element.style.clipPath = "";
    }
    this.canvas.hidden = true;
    this.paintKey = "";
    this.stripRows = 0;
  }

  /** Whether a full-screen app's band shows mid-glide. */
  get tuiActive(): boolean {
    return this.regionCanvas?.hidden === false;
  }

  /** Whether the screen is a canvas whose drawn frames can be captured. */
  get canCaptureScreen(): boolean {
    const { width, height } = this.screen as Partial<HTMLCanvasElement>;
    return !!width && !!height;
  }

  /**
   * Copies the frame the engine just drew. Only valid after the engine's
   * draw and before the frame composites: the canvas drawing buffer is not
   * kept past that. The band then paints from the engine's own pixels.
   */
  captureScreen(hashes?: Uint32Array, cellH?: number): boolean {
    if (!this.canCaptureScreen) return false;
    const screen = this.screen as HTMLCanvasElement;
    const previous = this.frameHashes;
    const patch =
      this.frame?.width === screen.width &&
      this.frame.height === screen.height &&
      hashes &&
      previous &&
      hashes.length === previous.length &&
      cellH &&
      cellH > 0;
    const frame = (this.frame ??= this.createCanvas(
      screen.width,
      screen.height,
    ));
    if (frame.width !== screen.width) frame.width = screen.width;
    if (frame.height !== screen.height) frame.height = screen.height;
    const ctx = frame.getContext("2d") as Context2D | null;
    if (!ctx) return false;
    if (patch) {
      // "copy" outside a clip clears even the rows outside the destination
      // rectangle. Replace each dirty run while preserving its neighbours.
      ctx.globalCompositeOperation = "source-over";
      let changed = false;
      for (let i = 0; i < hashes.length; ) {
        if (hashes[i] === previous[i]) {
          i++;
          continue;
        }
        const y = Math.round(i * cellH);
        while (i < hashes.length && hashes[i] !== previous[i]) i++;
        const h = Math.min(frame.height, Math.round(i * cellH)) - y;
        if (h <= 0) continue;
        ctx.clearRect(0, y, frame.width, h);
        ctx.drawImage(screen, 0, y, frame.width, h, 0, y, frame.width, h);
        changed = true;
      }
      if (!changed) return true;
    } else {
      ctx.globalCompositeOperation = "copy";
      ctx.drawImage(screen, 0, 0);
    }
    this.frameHashes = hashes;
    this.frameVersion++;
    return true;
  }

  /** The captured frame's rows `first..first + count - 1`, top to bottom. */
  capturedRows(first: number, count: number, cellH: number): RowCanvas[] {
    const frame = this.frame;
    const height = Math.round(cellH);
    if (
      !frame ||
      !(height > 0) ||
      first < 0 ||
      Math.round((first + count) * cellH) > frame.height
    )
      return [];
    const rows: RowCanvas[] = [];
    for (let i = 0; i < count; i++) {
      const row = this.createCanvas(frame.width, height);
      const ctx = row.getContext("2d") as Context2D | null;
      if (!ctx) return [];
      const y = Math.round((first + i) * cellH);
      ctx.drawImage(
        frame,
        0,
        y,
        frame.width,
        height,
        0,
        0,
        frame.width,
        height,
      );
      rows.push(row);
    }
    return rows;
  }

  /** Forgets the captured frame (the screen left full-screen app mode). */
  releaseScreen(): void {
    if (!this.frame) return;
    this.frame = null;
    this.frameHashes = undefined;
    this.frameVersion++;
  }

  /**
   * Draws a full-screen app's scrolling band shifted by `view.offsetPx` over
   * the screen, clipped to the band so the pinned rows above and below stay
   * the engine's own. With a captured frame, the band and its exited rows
   * are copies of the engine's pixels, so the glide shows exactly what the
   * engine drew; otherwise each row is painted from its cells. Painted once
   * per change of rows: a glide only moves it. An offset of 0 hides it.
   */
  renderTuiRegion(view: TuiRegionView & { holdZero?: boolean }): void {
    const { dpr, cellW, cellH, cols, regionTop, regionBottom } = view;
    const band = regionBottom - regionTop + 1;
    if (
      band <= 0 ||
      regionTop < 0 ||
      cols <= 0 ||
      !(cellH > 0) ||
      view.rows.length <= regionBottom
    ) {
      this.hideTuiRegion();
      return;
    }
    const cell = cellH / dpr;
    const exiting = view.exitingRows;
    // Independent renderer-level strict coverage clamp: never translate past
    // actually available exiting rows, eliminating synthesized blank rows.
    const rawRounded = snapScrollOffsetToDevicePixel(view.offsetPx, dpr);
    const maxOffsetPx = snapScrollOffsetToDevicePixel(
      exiting.length * cell,
      dpr,
    );
    const rounded =
      Math.sign(rawRounded) * Math.min(Math.abs(rawRounded), maxOffsetPx);
    const holdingZero = rounded === 0 && !!view.holdZero && this.tuiActive;
    if (rounded === 0 && !holdingZero) {
      this.hideTuiRegion();
      return;
    }
    const above = rounded > 0;
    const layout = `${regionTop}|${regionBottom}|${above}|${cols}`;
    const needed = holdingZero ? 0 : exiting.length;
    const sameLayout =
      this.tuiActive &&
      layout === this.regionLayout &&
      needed <= this.regionExtra;
    const extra = holdingZero ? 0 : sameLayout ? this.regionExtra : needed;
    this.regionLayout = layout;
    this.regionExtra = extra;
    // The whole strip has the exited rows and the band. Of a long one only the
    // part around what shows is painted, and again when the glide leaves it.
    const total = extra + band;
    const first = (above ? extra : 0) - rounded / cell;
    let [from, to] = this.regionWindow;
    if (total <= band * 3) [from, to] = [0, total];
    else if (
      sameLayout === false ||
      from > first ||
      to < Math.min(total, first + band)
    ) {
      from = Math.max(0, Math.floor(first) - band);
      to = Math.min(total, Math.ceil(first) + band * 2);
    }
    this.regionWindow = [from, to];
    const strip: (CachedRow | TuiExitedRow | undefined)[] = [];
    const bandStart = above ? extra : 0;
    for (let i = from; i < to; i++) {
      const r = i - bandStart;
      strip.push(
        r >= 0 && r < band
          ? view.rows[regionTop + r]
          : above
            ? exiting[exiting.length - extra + i]
            : exiting[r - band],
      );
    }
    const bandAt = bandStart - from;

    const canvas = (this.regionCanvas ??= this.createRegionCanvas());
    const width = Math.max(1, Math.round(cols * cellW));
    const height = Math.max(1, Math.round(strip.length * cellH));
    this.updateStyle(view);
    const frame = this.frame;
    const bandFrom = Math.round(regionTop * cellH);
    const bandHeight = Math.round(band * cellH);
    const fromFrame =
      !!frame && frame.width >= width && frame.height >= bandFrom + bandHeight;
    const frameKey = fromFrame ? this.frameVersion : 0;
    const needsPaint = !(
      canvas.width === width &&
      canvas.height === height &&
      this.regionStyleKey === this.styleKey &&
      this.regionPaintedFrame === frameKey &&
      strip.length === this.regionPainted.length &&
      strip.every((row, i) => row === this.regionPainted[i])
    );
    if (needsPaint) {
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        this.hideTuiRegion();
        return;
      }
      ctx.fillStyle = this.themeBg;
      ctx.fillRect(0, 0, width, height);
      const used = new Set<CachedRow>();
      for (let i = 0; i < strip.length; i++) {
        const entry = strip[i];
        if (!entry || (fromFrame && i >= bandAt && i < bandAt + band)) continue;
        if ("pixels" in entry && entry.pixels) {
          ctx.drawImage(entry.pixels, 0, i * cellH);
          continue;
        }
        const row = "pixels" in entry ? entry.row : entry;
        used.add(row);
        const bitmap = this.rowBitmap(row, view);
        if (bitmap) {
          ctx.drawImage(bitmap, 0, i * cellH);
        } else {
          this.paintRow(ctx, row, view, width, cellH, i * cellH);
        }
      }
      if (frame && fromFrame)
        ctx.drawImage(
          frame,
          0,
          bandFrom,
          width,
          bandHeight,
          0,
          Math.round(bandAt * cellH),
          width,
          bandHeight,
        );
      this.regionStyleKey = this.styleKey;
      this.regionPaintedFrame = frameKey;
      this.regionPainted = strip;
      this.trimBitmaps(used);
    }

    const style = canvas.style;
    style.left = `${this.screen.offsetLeft}px`;
    style.top = `${this.screen.offsetTop}px`;
    style.width = `${(cols * cellW) / dpr}px`;
    style.height = `${(strip.length * cellH) / dpr}px`;
    const stripTop = (regionTop - bandAt) * cell;
    style.transform = `translate3d(0px, ${stripTop + rounded}px, 0px)`;
    const clipTop = Math.max(0, bandAt * cell - rounded);
    const clipBottom = Math.max(0, (strip.length - band) * cell - clipTop);
    style.clipPath = `inset(${clipTop}px 0px ${clipBottom}px 0px)`;
    canvas.hidden = false;
  }

  /** Shows the engine's own band again. */
  hideTuiRegion(): void {
    if (!this.regionCanvas || this.regionCanvas.hidden) return;
    this.regionCanvas.hidden = true;
    this.regionLayout = "";
    this.regionExtra = 0;
  }

  /** Drops painted rows (theme, font or pixel ratio changed). */
  invalidate(): void {
    this.rowBitmaps.clear();
    this.styleKey = "";
    this.paintKey = "";
    this.regionStyleKey = "";
  }

  dispose(): void {
    this.hide();
    this.hideTuiRegion();
    this.rowBitmaps.clear();
    this.releaseScreen();
    this.canvas.remove();
    this.regionCanvas?.remove();
    this.regionCanvas = null;
  }

  /** A canvas kept out of the document. */
  private createCanvas(width: number, height: number): RowCanvas {
    return typeof OffscreenCanvas !== "undefined"
      ? new OffscreenCanvas(width, height)
      : Object.assign(this.host.ownerDocument.createElement("canvas"), {
          width,
          height,
        });
  }

  private createRegionCanvas(): HTMLCanvasElement {
    const canvas = this.host.ownerDocument.createElement("canvas");
    canvas.className = "terminal-scroll-overscan";
    canvas.hidden = true;
    canvas.setAttribute("aria-hidden", "true");
    this.host.append(canvas);
    return canvas;
  }

  private updateStyle(view: RowStyle) {
    const key = JSON.stringify([
      view.fontFamily,
      view.fontSize,
      view.cellW,
      view.cellH,
      view.dpr,
      view.theme.background,
      view.theme.foreground,
    ]);
    if (key === this.styleKey && this.themeBg) return;
    this.styleKey = key;
    this.rowBitmaps.clear();
    this.colors.clear();
    let computed: CSSStyleDeclaration | null = null;
    const hostStyle = () => (computed ??= getComputedStyle(this.host));
    this.themeBg =
      view.theme.background || hostStyle().backgroundColor || "#000";
    this.themeFg =
      view.theme.foreground ||
      hostStyle().getPropertyValue("--terminal-fg").trim() ||
      "#ddd";
    const ctx = this.canvas.getContext("2d");
    this.baseline = Math.round(view.cellH * 0.8);
    if (ctx) {
      ctx.font = `${view.fontSize * view.dpr}px ${view.fontFamily}`;
      const metrics = ctx.measureText("M");
      const ascent =
        metrics.fontBoundingBoxAscent || metrics.actualBoundingBoxAscent;
      const descent =
        metrics.fontBoundingBoxDescent || metrics.actualBoundingBoxDescent;
      if (ascent > 0)
        this.baseline = Math.round(
          Math.max(0, (view.cellH - (ascent + descent)) / 2) + ascent,
        );
    }
  }

  /** `faint` fades the colour as restty draws faint text. */
  private css(packed: number, faint = false): string {
    const key = faint ? -packed - 1 : packed;
    const alpha = faint ? FAINT_ALPHA : 1;
    let value = this.colors.get(key);
    if (value === undefined) {
      value = `rgba(${packed >>> 24}, ${(packed >>> 16) & 255}, ${(packed >>> 8) & 255}, ${((packed & 255) / 255) * alpha})`;
      this.colors.set(key, value);
    }
    return value;
  }

  private rowBitmap(row: CachedRow, view: RowStyle): RowCanvas | null {
    const cached = this.rowBitmaps.get(row);
    if (cached) {
      this.rowBitmaps.delete(row);
      this.rowBitmaps.set(row, cached);
      return cached;
    }
    const width = Math.max(1, Math.round(row.cols * view.cellW));
    const height = Math.max(1, Math.round(view.cellH));
    const bitmap = this.createCanvas(width, height);
    const ctx = bitmap.getContext("2d") as Context2D | null;
    if (!ctx) return null;
    this.paintRow(ctx, row, view, width, height);
    this.rowBitmaps.set(row, bitmap);
    return bitmap;
  }

  private trimBitmaps(used: Set<CachedRow>) {
    const limit = Math.max(ROW_BITMAP_LIMIT, used.size);
    for (const row of this.rowBitmaps.keys()) {
      if (this.rowBitmaps.size <= limit) break;
      if (!used.has(row)) this.rowBitmaps.delete(row);
    }
  }

  private paintRow(
    ctx: Context2D,
    row: CachedRow,
    view: RowStyle,
    width: number,
    height: number,
    offsetY = 0,
  ) {
    const { cellW, dpr } = view;
    ctx.fillStyle = this.themeBg;
    ctx.fillRect(0, offsetY, width, height);
    const defaultBg = cssToPacked(this.themeBg) || packRgba(0, 0, 0, 255);
    const defaultFg = cssToPacked(this.themeFg) || packRgba(221, 221, 221, 255);
    const fontPx = view.fontSize * dpr;
    const line = Math.max(1, Math.round(dpr));
    ctx.textBaseline = "alphabetic";
    let font = "";
    for (let col = 0; col < row.cols; col++) {
      if (row.wide[col] === 2) continue;
      const span = row.wide[col] === 1 ? 2 : 1;
      const x = col * cellW;
      const flags = row.flags[col]!;
      const inverse = (flags & STYLE_INVERSE) !== 0;
      let fg = row.fg[col]! & 255 ? row.fg[col]! : defaultFg;
      let bg = row.bg[col]!;
      if (inverse) {
        const swapped = bg & 255 ? bg : defaultBg;
        bg = fg;
        fg = swapped;
      }
      if (bg & 255) {
        ctx.fillStyle = this.css(bg);
        ctx.fillRect(x, offsetY, span * cellW, height);
      }
      const text = row.chars[col]!;
      if ((flags & STYLE_INVISIBLE) !== 0) continue;
      if (flags & STYLE_BOLD) fg = brighten(fg, BOLD_BRIGHTEN);
      ctx.fillStyle = this.css(fg, (flags & STYLE_FAINT) !== 0);
      if (text && text !== " ") {
        const next = `${flags & STYLE_ITALIC ? "italic " : ""}${flags & STYLE_BOLD ? "bold " : ""}${fontPx}px ${view.fontFamily}`;
        if (next !== font) {
          font = next;
          ctx.font = font;
        }
        ctx.fillText(text, x, offsetY + this.baseline);
      }
      if (flags & STYLE_UNDERLINE_MASK)
        ctx.fillRect(
          x,
          offsetY + Math.min(height - line, this.baseline + line),
          span * cellW,
          line,
        );
      if (flags & STYLE_STRIKE)
        ctx.fillRect(x, offsetY + Math.round(height / 2), span * cellW, line);
    }
  }
}

function brighten(packed: number, amount: number) {
  const channel = (value: number) => Math.round(value + (255 - value) * amount);
  return packRgba(
    channel(packed >>> 24),
    channel((packed >>> 16) & 255),
    channel((packed >>> 8) & 255),
    packed & 255,
  );
}
