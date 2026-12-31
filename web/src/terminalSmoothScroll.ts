import type { TerminalHistoryViewport } from "./terminalHistorySelection";

/** A precision gesture keeps its 1:1 gain this long after its last event. */
export const PRECISION_STICKY_MS = 500;

const DOM_DELTA_PIXEL = 0;
const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;

export type WheelHints = {
  dpr?: number;
  deltaX?: number;
  /** Non-standard Chromium/WebKit device ticks, not CSS pixels. */
  wheelDeltaY?: number;
};

export type WheelLines = {
  /** Positive scrolls up into history, negative toward the live bottom. */
  lines: number;
  precision: boolean;
};

/**
 * Converts a wheel event to fractional lines (positive = up into history).
 * A precision touchpad (any pixel delta that is not a stepped notch) follows
 * the finger 1:1 in pixels; a mouse wheel notch scrolls about three lines.
 * Stepped wheels report line or page deltas, or multiples of 100 or
 * 120 physical or CSS pixels; once a gesture reads as precision it stays so for
 * `PRECISION_STICKY_MS`, so a fast flick never changes its gain mid-swipe.
 */
export function wheelDeltaToLines(
  deltaY: number,
  deltaMode: number,
  cellHeightPx: number,
  rows: number,
  recentPrecision = false,
  recentNotch = false,
  followScale = 1,
  { dpr = 1, deltaX = 0, wheelDeltaY = 0 }: WheelHints = {},
): WheelLines {
  if (!Number.isFinite(deltaY) || deltaY === 0)
    return { lines: 0, precision: false };
  const viewport = Math.max(1, rows);
  if (deltaMode === DOM_DELTA_PAGE)
    return {
      lines:
        -Math.sign(deltaY) * Math.min(viewport, Math.abs(deltaY) * viewport),
      precision: false,
    };
  if (deltaMode === DOM_DELTA_LINE)
    return {
      lines: -Math.sign(deltaY) * Math.min(viewport, Math.abs(deltaY)),
      precision: false,
    };
  const cell =
    Number.isFinite(cellHeightPx) && cellHeightPx > 0 ? cellHeightPx : 18;
  const size = Math.abs(deltaY);
  const ratio = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const ticks = Math.abs(wheelDeltaY);
  // Chromium can round the legacy 3x pixel report to an integer. Prefer it
  // and diagonal travel over size alone, especially at Retina scale.
  const finger =
    recentPrecision ||
    deltaX !== 0 ||
    (ticks > 0 && Math.abs(ticks - size * 3) <= 0.5);
  const stepped = finger ? 0 : notchCount(size, ratio, ticks, recentNotch);
  const precision = deltaMode === DOM_DELTA_PIXEL && !stepped;
  // One event never scrolls more than a screen, however fast the flick.
  const lines = Math.min(
    viewport,
    precision ? size / (cell * followScale) : stepped * 3,
  );
  return { lines: -Math.sign(deltaY) * lines, precision };
}

function notchCount(size: number, dpr: number, ticks: number, burst: boolean) {
  // A detent usually reports ±120 regardless of the OS lines-per-notch
  // setting. Accept partial detents only with corroborating pixel travel:
  // precision pads also report small, integral wheelDeltaY values.
  if (ticks > 0 && ticks % 120 === 0) return ticks / 120;
  const tolerance = burst ? 1 : 0.05;
  if (ticks && ticks % 15 === 0) {
    const fraction = ticks / 120;
    for (const px of [size, size * dpr])
      if (
        Math.abs(px - 100 * fraction) <= tolerance ||
        Math.abs(px - ticks) <= tolerance
      )
        return fraction;
  }
  for (const px of [size, size * dpr]) {
    for (const unit of [120, 100]) {
      const count = Math.round(px / unit);
      if (count > 0 && Math.abs(px - count * unit) <= tolerance) return count;
    }
  }
  return 0;
}

/** Rounds an offset to the device pixel grid, so text stays crisp. */
export function snapScrollOffsetToDevicePixel(
  offsetPx: number,
  dpr: number,
): number {
  if (!Number.isFinite(offsetPx)) return 0;
  const ratio = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const snapped = Math.round(offsetPx * ratio) / ratio;
  return snapped === 0 ? 0 : snapped;
}

export const DEFAULT_MAX_SHIFT = 16;

/**
 * How many rows the viewport moved between two presented frames: positive
 * when it scrolled up into history (content moved down), negative toward the
 * live bottom. Herdr's history position answers exactly while the history
 * revision holds; otherwise the row hashes are matched.
 */
export function detectTerminalScrollShift(
  prevHistory: TerminalHistoryViewport | undefined | null,
  nextHistory: TerminalHistoryViewport | undefined | null,
  prevHashes: ArrayLike<number>,
  nextHashes: ArrayLike<number>,
  maxShift = DEFAULT_MAX_SHIFT,
): number {
  if (prevHistory && nextHistory) {
    if (
      prevHistory.cols !== nextHistory.cols ||
      prevHistory.rows !== nextHistory.rows
    )
      return 0;
    if (prevHistory.revision === nextHistory.revision)
      return prevHistory.top - nextHistory.top;
    // Both frames stayed pinned to the live bottom while new output streamed:
    // never treat live output as a user scroll-down shift.
    const prevFromBottom = Math.max(
      0,
      prevHistory.total - prevHistory.rows - prevHistory.top,
    );
    const nextFromBottom = Math.max(
      0,
      nextHistory.total - nextHistory.rows - nextHistory.top,
    );
    if (prevFromBottom === 0 && nextFromBottom === 0) return 0;
  }
  return detectScrollShiftFromHashes(prevHashes, nextHashes, maxShift);
}

export function detectScrollShiftFromHashes(
  prevHashes: ArrayLike<number>,
  nextHashes: ArrayLike<number>,
  maxShift = DEFAULT_MAX_SHIFT,
): number {
  const rows = prevHashes.length;
  if (rows < 3 || nextHashes.length !== rows || maxShift <= 0) return 0;
  let equal = true;
  for (let i = 0; i < rows; i++)
    if (prevHashes[i] !== nextHashes[i]) {
      equal = false;
      break;
    }
  if (equal) return 0;
  const limit = Math.min(maxShift, Math.floor(rows / 2));
  if (limit <= 0) return 0;

  const dominant = findDominantHash(prevHashes, nextHashes);
  let zeroShiftNonUniform = 0;
  for (let i = 0; i < rows; i++) {
    const a = prevHashes[i];
    if (a === nextHashes[i] && (dominant === null || a !== dominant))
      zeroShiftNonUniform++;
  }

  const best = { shift: 0, nonUniform: 0, total: 0, tied: false };
  for (let k = 1; k <= limit; k++) {
    evaluateShift(prevHashes, nextHashes, k, dominant, best);
    evaluateShift(prevHashes, nextHashes, -k, dominant, best);
  }
  if (best.tied || best.shift === 0 || best.nonUniform <= zeroShiftNonUniform)
    return 0;
  return best.shift;
}

function evaluateShift(
  prevHashes: ArrayLike<number>,
  nextHashes: ArrayLike<number>,
  shift: number,
  dominant: number | null,
  best: { shift: number; nonUniform: number; total: number; tied: boolean },
) {
  const rows = prevHashes.length;
  const k = Math.abs(shift);
  const overlap = rows - k;
  let totalMatches = 0;
  let nonUniformOverlap = 0;
  let nonUniformMatches = 0;
  const distinct = new Set<number>();
  for (let i = 0; i < overlap; i++) {
    const a = shift > 0 ? prevHashes[i] : prevHashes[i + k];
    const b = shift > 0 ? nextHashes[i + k] : nextHashes[i];
    const same = a === b;
    if (same) totalMatches++;
    const nonUniform = dominant === null || a !== dominant || b !== dominant;
    if (!nonUniform) continue;
    nonUniformOverlap++;
    if (!same) continue;
    nonUniformMatches++;
    if (distinct.size < 64) distinct.add(a!);
  }
  // At least 80% of overlapping rows (and of non-uniform rows) must match,
  // over 2+ distinct non-uniform rows, so blank screens never match.
  if (
    totalMatches * 5 < overlap * 4 ||
    nonUniformMatches < 2 ||
    distinct.size < 2 ||
    nonUniformMatches * 5 < nonUniformOverlap * 4
  )
    return;
  if (
    nonUniformMatches > best.nonUniform ||
    (nonUniformMatches === best.nonUniform && totalMatches > best.total)
  ) {
    best.shift = shift;
    best.nonUniform = nonUniformMatches;
    best.total = totalMatches;
    best.tied = false;
  } else if (
    nonUniformMatches === best.nonUniform &&
    totalMatches === best.total
  ) {
    best.tied = true;
  }
}

/** A hash in strictly more than half of both frames' rows (blank rows). */
function findDominantHash(
  prevHashes: ArrayLike<number>,
  nextHashes: ArrayLike<number>,
): number | null {
  let candidate = 0;
  let balance = 0;
  for (const hashes of [prevHashes, nextHashes])
    for (let i = 0; i < hashes.length; i++) {
      const h = hashes[i]!;
      if (balance === 0) {
        candidate = h;
        balance = 1;
      } else balance += h === candidate ? 1 : -1;
    }
  let count = 0;
  for (const hashes of [prevHashes, nextHashes])
    for (let i = 0; i < hashes.length; i++)
      if (hashes[i] === candidate) count++;
  return count > prevHashes.length ? candidate : null;
}

/** Whether terminal input is only mouse reports (SGR or X10). */
export function isMouseReport(data: string): boolean {
  return /^(?:\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[M[\s\S]{3})+$/.test(data);
}

/** Whether terminal input has a mouse press or wheel report, not mere motion. */
export function isMousePressReport(data: string): boolean {
  for (const match of data.matchAll(
    /\x1b\[<(\d+);\d+;\d+([Mm])|\x1b\[M([\s\S])[\s\S]{2}/g,
  )) {
    if (match[2] === "m") continue;
    const code = match[1] ? Number(match[1]) : match[3]!.charCodeAt(0) - 32;
    // Bit 5 is motion; X10 releases report button 3.
    if (code & 0x20 || (!match[1] && (code & 0xc3) === 3)) continue;
    return true;
  }
  return false;
}

/**
 * Whether terminal input is only mouse wheel reports (SGR or X10), which a
 * full-screen app's scroll sends: they must not cancel its glide.
 */
export function isMouseWheelReport(data: string): boolean {
  if (!data) return false;
  const report = /\x1b\[<(\d+);\d+;\d+[Mm]|\x1b\[M([\s\S])[\s\S]{2}/y;
  let at = 0;
  while (at < data.length) {
    report.lastIndex = at;
    const match = report.exec(data);
    if (!match) return false;
    const code = match[1] ? Number(match[1]) : match[2]!.charCodeAt(0) - 32;
    if ((code & 0xe0) !== 0x40) return false;
    at = report.lastIndex;
  }
  return true;
}
