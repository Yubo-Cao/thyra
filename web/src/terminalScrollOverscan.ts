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
import type { TerminalEngine } from "./terminalEngine";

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
  tags?: Uint8Array;
  ulBytes?: Uint8Array;
  ulStyle?: Uint8Array;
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
    const ul = state.ulBytes;
    if (ul && state.ulStyle?.[index])
      mix(packRgba(ul[at]!, ul[at + 1]!, ul[at + 2]!, ul[at + 3]!));
    if (state.contentTags)
      mix(state.contentTags[index]! | ((state.ulStyle?.[index] ?? 0) << 8));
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
  const result = makeRow(cols, chars, wide, flags, fg, bg, hash);
  result.tags = state.contentTags?.slice(base, base + cols);
  if (state.ulStyle?.subarray(base, base + cols).some(Boolean)) {
    result.ulStyle = state.ulStyle.slice(base, base + cols);
    result.ulBytes = state.ulBytes?.slice(base * 4, (base + cols) * 4);
  }
  return result;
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

// Snapshots share immutable rows across redraws, including shifts. Hash
// their text only once, without keeping old transcripts alive.
const textHashes = new WeakMap<CachedRow, number>();

/** The rows' text for termglide, whatever their colours. */
export function scrollDigest(
  rows: readonly CachedRow[],
  floating = floatingRow(rows.map(({ key }) => key)),
) {
  return {
    hashes: rows.map((line, row) => {
      if (row === floating) return FLOATING_ROW;
      const cached = textHashes.get(line);
      if (cached !== undefined) return cached;
      const { key } = line;
      let hash = 5381;
      for (let i = 0; i < key.length; i++)
        hash = (Math.imul(hash, 33) + key.charCodeAt(i)) | 0;
      textHashes.set(line, hash);
      return hash;
    }),
    nonBlank: rows.map(({ key }) => key.length !== 0),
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

type RowStyle = {
  cellW: number;
  cellH: number;
  dpr: number;
  fontFamily: string;
  fontSize: number;
  theme: TerminalTheme;
};

/** The renderer shapes only a bounded window of exited cells. Keep that
 * window stable through sub-row ticks: identity is restty's replay key.
 * Canvas2D is reserved for detached pane previews, never the live surface. */
export class WebScrollOverscanLayer {
  private styleKey = "";
  private colors = new Map<number, string>();
  private themeBg = "";
  private themeFg = "";
  private baseline = 0;
  private source?: readonly CachedRow[];
  private count = 0;
  private skip = 0;
  private window: readonly CachedRow[] = [];
  private above = false;
  private graphic: HTMLElement | null = null;
  offsetRows = 0;

  constructor(
    private readonly host: HTMLElement,
    private readonly setScroll: TerminalEngine["setScroll"],
    private readonly graphics: () => HTMLElement | null = () => null,
  ) {}

  get active() {
    return !!this.source;
  }

  /** Fill the whole band from one immutable strip. Unlike merely offsetting
   * the live grid, this also masks chrome that appears *during* a probe. */
  pin(rows: readonly CachedRow[], grid: { cellH: number; dpr: number }) {
    this.apply(rows.length, grid, 0, rows.length, rows, true);
  }

  apply(
    offset: number,
    { cellH, dpr }: { cellH: number; dpr: number },
    top: number,
    end: number,
    rows: readonly CachedRow[],
    tui = false,
  ) {
    const band = end - top;
    const above = offset > 0;
    const y = Math.min(
      rows.length * cellH,
      Math.round(Math.abs(offset) * cellH),
    );
    if (!y || !Number.isFinite(y) || !(cellH > 0) || top < 0 || band <= 0)
      return this.hide();
    const needed = Math.ceil(y / cellH);
    const start = Math.max(0, Math.floor(y / cellH) - band);
    if (
      this.source !== rows ||
      this.count !== rows.length ||
      this.above !== above ||
      this.skip > start ||
      this.skip + this.window.length < needed
    ) {
      this.source = rows;
      this.count = rows.length;
      this.above = above;
      // A real Ink shift changes the strip's origin, even if its array
      // was spliced in place. Between shifts, cover a whole wheel batch
      // on larger bands so a precision drag can replay one GPU buffer.
      const pad = tui ? Math.max(4, Math.min(12, band >> 2)) : 4;
      this.skip = Math.max(0, start - pad);
      const limit = Math.min(rows.length, needed + pad);
      this.window =
        this.skip === 0 && limit === rows.length
          ? rows
          : above
            ? rows.slice(rows.length - limit, rows.length - this.skip)
            : rows.slice(this.skip, limit);
    }
    const pixels = above ? y : -y;
    this.offsetRows = pixels / cellH;
    this.setScroll(pixels, top, end, this.window, this.skip);
    const graphic = tui ? null : this.graphics();
    if (this.graphic && this.graphic !== graphic)
      this.graphic.style.transform = "";
    this.graphic = graphic;
    if (graphic)
      graphic.style.transform = `translate3d(0, ${pixels / dpr}px, 0)`;
  }

  hide() {
    if (!this.source) return;
    this.offsetRows = 0;
    this.setScroll(0);
    this.source = undefined;
    this.window = [];
    if (this.graphic) this.graphic.style.transform = "";
    this.graphic = null;
  }

  invalidate() {
    this.hide();
    this.styleKey = "";
    this.colors.clear();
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
    this.updateStyle(view, ctx);
    const hashes = new Uint32Array(rows);
    const source = previous?.hashes;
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

  private updateStyle(view: RowStyle, ctx: CanvasRenderingContext2D) {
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
    this.colors.clear();
    let computed: CSSStyleDeclaration | null = null;
    const hostStyle = () => (computed ??= getComputedStyle(this.host));
    this.themeBg =
      view.theme.background || hostStyle().backgroundColor || "#000";
    this.themeFg =
      view.theme.foreground ||
      hostStyle().getPropertyValue("--terminal-fg").trim() ||
      "#ddd";
    this.baseline = Math.round(view.cellH * 0.8);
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

  private paintRow(
    ctx: CanvasRenderingContext2D,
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
      let span = row.wide[col] === 1 ? 2 : 1;
      const x = col * cellW;
      const flags = row.flags[col]!;
      let text = row.chars[col]!;
      // Batch narrow ASCII of one style. Restart at the exact grid origin
      // for fallback fonts, combined graphemes and double-width cells.
      if (span === 1 && /^[ -~]$/.test(text)) {
        while (
          col + span < row.cols &&
          row.wide[col + span] === 0 &&
          row.flags[col + span] === flags &&
          row.fg[col + span] === row.fg[col] &&
          row.bg[col + span] === row.bg[col] &&
          /^[ -~]$/.test(row.chars[col + span]!)
        )
          text += row.chars[col + span++]!;
        col += span - 1;
      }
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
      if ((flags & STYLE_INVISIBLE) !== 0) continue;
      if (flags & STYLE_BOLD) fg = brighten(fg, BOLD_BRIGHTEN);
      ctx.fillStyle = this.css(fg, (flags & STYLE_FAINT) !== 0);
      if (text.trim()) {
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
