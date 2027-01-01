/**
 * Identities of a screen's rows. Hash the text only: programs restyle rows
 * that stay put or move, as Claude Code does under the mouse pointer.
 */
export interface BandDigest {
  hashes: ArrayLike<number>;
  nonBlank: ArrayLike<boolean | number>;
}

/** Stands for a row that a floating label covers. */
export const FLOATING_ROW = 2;

export function grokScreen(rows: readonly string[]) {
  return (
    rows.slice(0, 3).some((r) => /\[Dashboard\]\s*$/.test(r)) ||
    rows.slice(-4).some((r) => /\[unified\]\s*$/.test(r))
  );
}

/**
 * The row Claude Code or Grok Build floats a jump control over, or -1.
 * The label stays where it is and hides part of the text it lies on, so the
 * row is pinned chrome and never a row of the transcript. A digest gives it
 * `FLOATING_ROW` for a hash: the band of `detectBandShift` then ends above it.
 */
export function floatingRow(
  rows: readonly string[],
  grok = grokScreen(rows),
): number {
  for (let row = rows.length - 1; row >= 0; row--) {
    if (grok) {
      if (/\[↓\](?:\[stop\])?\s*$/.test(rows[row]!))
        return rows[row - 1]?.trim() === "▼" ? row - 1 : row;
      if (/^ *▼ *$/.test(rows[row]!) && /╭─|\[stop\]/.test(rows[row + 1] ?? ""))
        return row;
      continue;
    }
    if (/(?:^| )Jump to bottom \([^()]+\)(?: \u2193| |$)/.test(rows[row]!))
      return row;
  }
  return -1;
}

export type BandShift = {
  /** Inclusive first scrolling row. */
  regionTop: number;
  /** Inclusive last scrolling row. */
  regionBottom: number;
  /**
   * Signed row delta in viewport coordinates. Negative scrolled up into older history
   * (the band's lines moved down, new lines entered at `regionTop`), positive
   * scrolled toward newer content (lines moved up, entering at the bottom).
   */
  shiftLines: number;
};

const TUI_MIN_REGION_ROWS = 6;
const TUI_MIN_NON_BLANK_MATCHES = 3;
const TUI_MIN_NON_BLANK_RATIO = 0.55;
const TUI_MIN_TOTAL_RATIO = 0.5;
const MAX_GAIN = 6;

/**
 * Finds a whole-line scroll inside the band of rows that changed between two
 * frames, while the rows above and below it (pinned chrome) stayed put. A
 * non-zero `preferredSign` (the wheel's direction: -1 up, +1 down) only
 * accepts shifts that way, so streaming output never reads as the scroll.
 */
export function detectBandShift(
  { hashes: prevHashes, nonBlank: prevNonBlank }: BandDigest,
  { hashes: currHashes, nonBlank: currNonBlank }: BandDigest,
  {
    preferredSign = 0,
    expectedShift = 0,
    region,
  }: {
    preferredSign?: number;
    expectedShift?: number;
    region?: Pick<BandShift, "regionTop" | "regionBottom">;
  } = {},
): BandShift | null {
  const rows = prevHashes.length;
  if (
    rows < 8 ||
    currHashes.length !== rows ||
    prevNonBlank.length !== rows ||
    currNonBlank.length !== rows
  )
    return null;
  // A changing dashboard and spinner outside a known transcript must
  // neither count against a short overlap nor vote for a false shift.
  const first = region?.regionTop ?? 0;
  const last = region?.regionBottom ?? rows - 1;
  if (
    !Number.isInteger(first) ||
    !Number.isInteger(last) ||
    first < 0 ||
    last >= rows
  )
    return null;
  let regionBottom = last;
  while (
    regionBottom >= first &&
    currHashes[regionBottom] === prevHashes[regionBottom]
  )
    regionBottom--;
  if (regionBottom < first) return null;
  let regionTop = first;
  while (currHashes[regionTop] === prevHashes[regionTop]) regionTop++;
  // A blank line that sits still is no evidence of pinned chrome: paragraph
  // gaps land on the band's edge rows in both frames of many scrolls. Only
  // non-blank rows pin, so the band keeps the same bounds tick after tick.
  const blank = (r: number) => !currNonBlank[r] && !prevNonBlank[r];
  while (regionTop > first && blank(regionTop - 1)) regionTop--;
  while (regionBottom < last && blank(regionBottom + 1)) regionBottom++;
  const height = regionBottom - regionTop + 1;
  if (height < TUI_MIN_REGION_ROWS) return null;

  // Compact split panes (8-11 rows) allow a smaller overlap (4-5 rows) with
  // stricter match ratios so single 3-4 row wheels remain detectable.
  const minOverlap =
    height < 12 ? Math.max(4, Math.floor(height / 2)) : TUI_MIN_REGION_ROWS;
  const limit = height - minOverlap;
  const sign = Math.sign(preferredSign);
  let best: { shift: number; score: number } | null = null;
  for (let k = 1; k <= limit; k++) {
    // No later candidate has enough overlapping rows to tie this one.
    // A clean one-row shift on a tall grid needs just one comparison pass.
    if (best && best.score > height - k) break;
    for (const shift of [-k, k]) {
      if (sign !== 0 && Math.sign(shift) !== sign) continue;
      const score = scoreRegionShift(
        prevHashes,
        currHashes,
        prevNonBlank,
        currNonBlank,
        regionTop,
        regionBottom,
        shift,
      );
      if (
        score !== null &&
        (!best ||
          score > best.score ||
          (score === best.score &&
            Math.abs(shift - expectedShift) <
              Math.abs(best.shift - expectedShift)))
      )
        best = { shift, score };
    }
  }
  if (!best) return null;

  // Check both ends of the overlap. A spinner can change above or below
  // the transcript in either direction. The incoming edge has no match in
  // the new frame, so check its corresponding row in the old frame.
  const k = Math.abs(best.shift);
  const up = best.shift < 0;
  const moved = (r: number) =>
    up
      ? prevHashes[r] === currHashes[r + k]
      : currHashes[r] === prevHashes[r + k];
  const blankPair = (r: number) =>
    up
      ? !prevNonBlank[r] && !currNonBlank[r + k]
      : !currNonBlank[r] && !prevNonBlank[r + k];
  // Drop the edge rows that speak against the shift more than for it. One
  // match at the edge is no proof: the two rules of a prompt box, two rows
  // apart, look like a rule that moved by two.
  const excess = (
    row: (i: number) => number,
    isBlank: (i: number) => boolean,
  ) => {
    let score = 0;
    let best = 0;
    let cut = 0;
    for (let i = 0; i < height - k; i++) {
      if (isBlank(i)) continue;
      score += moved(row(i)) ? -1 : 1;
      if (score > best) {
        best = score;
        cut = i + 1;
      }
    }
    return cut;
  };
  const top = regionTop;
  const bottom = regionBottom;
  regionTop += excess(
    (i) => top + i,
    (i) => blankPair(top + i) || (up && blank(top + i)),
  );
  regionBottom -= excess(
    (i) => bottom - i - k,
    (i) => blankPair(bottom - i - k) || (!up && blank(bottom - i)),
  );
  if (
    regionBottom - regionTop + 1 < TUI_MIN_REGION_ROWS ||
    regionBottom - regionTop + 1 - k < minOverlap ||
    regionTop + k > regionBottom
  )
    return null;
  return { regionTop, regionBottom, shiftLines: best.shift };
}

/**
 * How well `shift` explains the non-blank rows, or null when it does not. Rows
 * it gets wrong count twice: in a table or a list, a small wrong shift can match
 * more rows than a large right one, but it also leaves many unexplained.
 */
function scoreRegionShift(
  prevHashes: ArrayLike<number>,
  currHashes: ArrayLike<number>,
  prevNonBlank: ArrayLike<boolean | number>,
  currNonBlank: ArrayLike<boolean | number>,
  regionTop: number,
  regionBottom: number,
  shift: number,
): number | null {
  const k = Math.abs(shift);
  // Scrolled up, curr[r] shows prev[r - k]; scrolled down, prev[r + k].
  const first = shift < 0 ? regionTop + k : regionTop;
  const last = shift < 0 ? regionBottom : regionBottom - k;
  const overlap = last - first + 1;
  if (overlap <= 0) return null;
  let totalMatches = 0;
  let nonBlankOverlap = 0;
  let nonBlankMatches = 0;
  let firstHash: number | undefined;
  let distinct = false;
  for (let r = first; r <= last; r++) {
    const p = r + (shift < 0 ? -k : k);
    const same = currHashes[r] === prevHashes[p];
    if (same) totalMatches++;
    if (!currNonBlank[r] && !prevNonBlank[p]) continue;
    nonBlankOverlap++;
    if (same && currNonBlank[r] && prevNonBlank[p]) {
      nonBlankMatches++;
      firstHash ??= currHashes[r]!;
      if (firstHash !== currHashes[r]) distinct = true;
    }
  }
  // Repeated identical rows (a box border) alone never make a scroll.
  // Compact overlaps (< 6 rows) demand higher match precision to avoid false positives.
  const strict = overlap < TUI_MIN_REGION_ROWS;
  const nonBlankRatio = strict ? 0.8 : TUI_MIN_NON_BLANK_RATIO;
  const totalRatio = strict ? 0.75 : TUI_MIN_TOTAL_RATIO;
  if (
    nonBlankMatches < TUI_MIN_NON_BLANK_MATCHES ||
    !distinct ||
    nonBlankMatches < nonBlankOverlap * nonBlankRatio ||
    totalMatches < overlap * totalRatio
  )
    return null;
  return nonBlankMatches - 2 * (nonBlankOverlap - nonBlankMatches);
}

/**
 * A measured band without the label at its end, or the band itself. The label
 * may come a moment after the scroll that called for it: the band then has to
 * give up the rows from there on, or they would be remembered with the label.
 */
export function clearOfLabel<
  Band extends Pick<BandShift, "regionTop" | "regionBottom">,
>(band: Band, label: number): Band {
  return label > band.regionTop &&
    label <= band.regionBottom &&
    band.regionBottom - label <= PINNED_ROWS
    ? { ...band, regionBottom: label - 1 }
    : band;
}

/** After a failed detection, distinguish a replacement from edits and streaming output. */
export function lostOverlap(
  previous: BandDigest,
  current: BandDigest,
  preferredSign = 0,
  region?: Pick<BandShift, "regionTop" | "regionBottom">,
) {
  let changed = 0,
    ink = 0;
  const last = region?.regionBottom ?? current.hashes.length - 1;
  for (let i = region?.regionTop ?? 0; i <= last; i++) {
    if (previous.hashes[i] === current.hashes[i]) continue;
    changed++;
    if (previous.nonBlank[i]) ink++;
  }
  return (
    changed >= TUI_MIN_REGION_ROWS &&
    ink >= TUI_MIN_NON_BLANK_MATCHES &&
    (!preferredSign ||
      !detectBandShift(previous, current, { preferredSign: -preferredSign }))
  );
}

/**
 * Finds a changed screen in a remembered text (rows above, on and below the
 * screen it was remembered with): the row of the text its first row stands on.
 * New output, or another client's scroll, moves the screen between gestures.
 * Requires distinct matched content and refuses ambiguous matches across
 * repeated blocks unless clearly anchored near `near`.
 */
export function locateScreen(
  text: BandDigest,
  screen: BandDigest,
  near = 0,
): number | null {
  const rows = screen.hashes.length;
  if (rows === 0 || text.hashes.length === 0) return null;
  let best: { at: number; score: number } | null = null;
  let secondBest: { at: number; score: number } | null = null;
  const places = new Map<number, number[]>();
  for (let i = 0; i < text.hashes.length; i++)
    if (text.nonBlank[i]) {
      const list = places.get(text.hashes[i]!);
      if (list) list.push(i);
      else places.set(text.hashes[i]!, [i]);
    }
  // Rows that occur rarely in the text say where the screen could be.
  const votes = new Set<number>();
  for (let r = 0; r < rows; r++) {
    const list = screen.nonBlank[r] && places.get(screen.hashes[r]!);
    if (list && list.length <= 3) for (const i of list) votes.add(i - r);
  }
  const better = (
    a: { at: number; score: number },
    b: { at: number; score: number },
  ) =>
    a.score > b.score ||
    (a.score === b.score && Math.abs(a.at - near) < Math.abs(b.at - near));

  for (const at of votes) {
    let ink = 0;
    let same = 0;
    const distinct = new Set<number>();
    for (let r = Math.max(0, -at); r < rows; r++) {
      const i = at + r;
      if (i >= text.hashes.length) break;
      if (!screen.nonBlank[r] && !text.nonBlank[i]) continue;
      ink++;
      if (screen.hashes[r] === text.hashes[i]) {
        same++;
        if (distinct.size < 2) distinct.add(screen.hashes[r]!);
      }
    }
    if (same < TUI_MIN_REGION_ROWS || distinct.size < 2 || same < ink * 0.8)
      continue;
    const candidate = { at, score: same };
    if (!best || better(candidate, best)) {
      if (best) secondBest = best;
      best = candidate;
    } else if (!secondBest || better(candidate, secondBest)) {
      secondBest = candidate;
    }
  }
  if (!best) return null;
  if (
    secondBest &&
    Math.abs(best.at - secondBest.at) > 1 &&
    best.score - secondBest.score < 2
  ) {
    const bestDist = Math.abs(best.at - near);
    const secondDist = Math.abs(secondBest.at - near);
    if (bestDist >= secondDist || bestDist > rows) return null;
  }
  return best.at;
}

export function wheelBatches(lines: number, max = 8): number[] {
  if (
    !Number.isSafeInteger(lines) ||
    !Number.isInteger(max) ||
    max < 1 ||
    max > 8
  )
    throw new RangeError("Expected integer lines and a batch size from 1 to 8");
  const batches: number[] = [];
  while (lines) {
    const batch = Math.sign(lines) * Math.min(Math.abs(lines), max);
    batches.push(batch);
    lines -= batch;
  }
  return batches;
}

// Match Swift's rounding of negative ties.
function snap(value: number, step: number, anchor: number) {
  const base = anchor % step;
  const n = (value - base) / step;
  return base + Math.sign(n) * Math.round(Math.abs(n)) * step;
}

// Snap toward `anchor` on the `step` grid without ever overshooting `value`.
function snapToward(value: number, step: number, anchor: number) {
  return anchor + Math.trunc((value - anchor) / step) * step;
}

interface Motion {
  destination: number;
  position(now: number): number;
  velocity(now: number): number;
}

export interface MomentumOptions {
  from: number;
  velocity: number;
  now: number;
  rowHeight: number;
  scale: number;
  step?: number;
  anchor?: number;
  target?: number;
}

/** Times in milliseconds, speeds in rows per second. */
export class ScrollMomentum implements Motion {
  static readonly decay = -1000 * Math.log(0.998);
  readonly destination: number;
  readonly isRounding: boolean;
  private readonly distance: number;
  private readonly start: number;
  private readonly rate: number;
  private readonly threshold: number;
  constructor({
    from,
    velocity,
    now,
    rowHeight,
    scale,
    step = 1,
    anchor = 0,
    target,
  }: MomentumOptions) {
    const limit = 8000 / Math.max(1, rowHeight);
    const travel = Number.isFinite(velocity)
      ? Math.min(limit, Math.max(-limit, velocity)) / ScrollMomentum.decay
      : 0;
    const slow = Math.abs(travel) < 0.5;
    this.isRounding = slow;
    this.destination = target ?? snap(from + (slow ? 0 : travel), step, anchor);
    this.distance = this.destination - from;
    this.rate = slow ? 1 / 0.06 : ScrollMomentum.decay;
    this.start = now;
    this.threshold = 0.5 / Math.max(1, rowHeight * scale);
  }
  private remaining(now: number) {
    return (
      this.distance *
      Math.exp((-this.rate * Math.max(0, now - this.start)) / 1000)
    );
  }
  position(now: number) {
    const left = this.remaining(now);
    return Math.abs(left) < this.threshold
      ? this.destination
      : this.destination - left;
  }
  velocity(now: number) {
    return this.remaining(now) * this.rate;
  }
}

/** Speeds in rows/s. The carry formula is calibrated in points/s. */
export class FlickCarry {
  private caught = 0;
  private touched = 0;
  private moved = false;
  constructor(private readonly rowHeight = 1) {}
  catchFlick(speed: number, now: number) {
    this.caught = speed;
    this.touched = now;
    this.moved = false;
  }
  move(now: number) {
    if (this.moved) return;
    this.moved = true;
    if (now - this.touched > 100) this.caught = 0;
  }
  release(speed: number) {
    const caught = this.caught;
    this.caught = 0;
    if (
      !this.moved ||
      speed * caught <= 0 ||
      Math.abs(speed) < Math.abs(caught) / 2
    )
      return speed;
    const extra = Math.min(
      0.000816 * Math.abs(caught * this.rowHeight) ** 1.967,
      40000,
    );
    return speed + (Math.sign(speed) * extra) / this.rowHeight;
  }
}

// Critical damping: displacement (a + bt) exp(-wt), with t in seconds.
// At 32/s a notch travels 48% in 50 ms and 90% in 122 ms. Keep the
// analytic tail for retargeting, even after the last visible pixel.
export class WheelMotion implements Motion {
  private readonly speed: number;
  private readonly a: number;
  private readonly b: number;
  constructor(
    from: number,
    speed: number,
    private readonly start: number,
    readonly destination: number,
    private readonly rate = 32,
  ) {
    this.a = from - destination;
    // Carry velocity across notches, but never overshoot a clipped target
    // or continue travelling the wrong way after a reversal.
    const sign = Math.sign(-this.a);
    this.speed =
      sign * Math.max(0, Math.min(Math.abs(this.a) * rate, sign * speed));
    this.b = this.speed + rate * this.a;
  }
  private time(now: number) {
    const t = Math.max(0, now - this.start) / 1000;
    // Bounded carry makes the exponential tail monotonic.
    return (Math.abs(this.a) + Math.abs(this.b) * t) *
      Math.exp(-this.rate * t) <
      0.007 && t >= 0.1
      ? null
      : t;
  }
  position(now: number) {
    const t = this.time(now);
    return t === null
      ? this.destination
      : this.destination + (this.a + this.b * t) * Math.exp(-this.rate * t);
  }
  velocity(now: number) {
    const t = this.time(now);
    return t === null
      ? 0
      : (this.speed - this.rate * this.b * t) * Math.exp(-this.rate * t);
  }
}

/** A live-bottom animation is presentation debt, never a queue of writes.
 * `push` is called once per presented shift; `offset` is positive downwards.
 * Bound both the debt and the time spent chasing a fast producer. */
export class OutputGlide {
  static readonly maxRows = 8;
  private curve: WheelMotion | null = null;
  private last = -Infinity;
  private burst = 0;

  reset() {
    this.curve = null;
    this.last = -Infinity;
    this.burst = 0;
  }
  offset(now: number) {
    return this.curve?.position(now) ?? 0;
  }
  push(rows: number, now: number) {
    const gap = now - this.last;
    this.last = now;
    this.burst = gap < 40 ? this.burst + rows : rows;
    const from = this.offset(now) + rows;
    if (
      !Number.isInteger(rows) ||
      rows < 1 ||
      from > OutputGlide.maxRows ||
      this.burst > OutputGlide.maxRows ||
      (gap < 24 && this.burst >= 3)
    ) {
      this.curve = null;
      return 0;
    }
    const speed = this.curve?.velocity(now) ?? 0;
    this.curve = new WheelMotion(from, speed, now, 0, 42 + 6 * this.burst);
    return from;
  }
}

export interface ScrollOptions {
  height: number;
  rowHeight: number;
  scale: number;
  now: number;
  roundTripMs?: number | null;
  rowsPerWheel?: number;
  /** The `end` of the gesture before, on the same screen. */
  end?: number;
  /** Timestamp (ms) when `end` was originally recorded, preserved across gestures. */
  endAt?: number | null;
  /**
   * Rows to remember on each side of the app's screen, for a host that carries
   * them over to the next gesture.
   */
  keep?: number;
  /** Opt in only when this host can hide speculative app movement. */
  readAhead?: boolean;
  /** Reuse a gain measured on this same application and screen. */
  gainVerified?: boolean;
  /** Optional stricter calibration for apps with variable wheel gain. */
  coldWheelLimit?: number;
}

/** Rows a gesture left around the screen, for the next one on the same screen. */
export interface KeptRows<Row> {
  above: readonly Row[];
  below: readonly Row[];
}

/** Surplus pipelined rows are held until a pause lasts this long. */
const REST_MS = 720;
/** Rows an app may gain or lose by itself while it scrolls. */
const PINNED_ROWS = 2;
/** Upper bound on smoothed RTT estimate (supports severe cellular / satellite links). */
const MAX_LATENCY_MS = 5000;

/**
 * Positive travel reveals older rows. Redraws supply rows under the gesture.
 *
 * Invariants:
 * 1. Strict zero-blank coverage: `shown` never moves outside
 *    `[drawn - below.length, drawn + above.length]`.
 * 2. A host with retained rows can opt into a bounded read-ahead. Only the
 *    application moves past the gesture target; presentation never does.
 * 3. High-RTT & jitter resilient: latency and jitter are tracked separately so
 *    slow/variable links never prematurely bounce or drop late redraws.
 */
export class ScrollFollower<Row> {
  #wanted = 0;
  #shown = 0;
  #drawn = 0;
  #requested = 0;
  #rowsPerWheel: number;
  #above: Row[] = [];
  #below: Row[] = [];
  #end: number;
  private readonly keep: number;
  private readonly coldWheelLimit: number;
  private readAhead: boolean;
  private refill = false;
  private ahead = 0;
  private warming: "probe" | "fill" | "return" | null = null;
  private motion: Motion | null = null;
  private dragging = false;
  private height: number;
  private readonly rowHeight: number;
  private readonly scale: number;
  private latency: number;
  private latencyVar: number;
  private linkMs = 0;
  private lastWanted = 0;
  private recoverySpeed = 0;
  private lastFrame: number;
  private lastMove: number;
  private dragSpeed = 0;
  private dragSamples = 0;
  private direction = 0;
  private extreme = 0;
  private blocked = 0;
  private flights: { rows: number; sent: number }[] = [];
  private everReceivedRows = false;
  private burstProgressed = false;
  private steadyDeficit = 0;
  private steadyDeficitCount = 0;
  private steadyDeficitMark = 0;
  private pendingDecreaseStep = 0;
  private pendingDecreaseCount = 0;
  private overlapLosses = 0;
  private lastProgress = 0;
  private noProgressSince = 0;
  private lastSent = 0;
  private _endAt: number | null = null;
  private stallAt = -1;
  private stallSentAt = -1;
  private stallSign = 0;
  private stallRemaining = 0;
  private burstOrigin = 0;
  private burstWheels = 0;
  private mixed = false;

  constructor({
    height,
    rowHeight,
    scale,
    now,
    roundTripMs,
    rowsPerWheel = 1,
    end = 0,
    endAt,
    keep = 0,
    readAhead = false,
    gainVerified = false,
    coldWheelLimit = 4,
    above = [],
    below = [],
  }: ScrollOptions & Partial<KeptRows<Row>>) {
    this.keep = keep;
    this.coldWheelLimit = coldWheelLimit;
    this.readAhead = readAhead && keep > 0;
    this.everReceivedRows = gainVerified;
    this.#above = [...above];
    this.#below = [...below];
    this.#end = end;
    this._endAt = end
      ? typeof endAt === "number" && Number.isFinite(endAt) && endAt >= 0
        ? endAt
        : now
      : null;
    this.height = Math.max(1, height);
    this.rowHeight = rowHeight;
    this.scale = scale;
    this.#rowsPerWheel = Math.max(
      1,
      Math.min(MAX_GAIN, Math.round(rowsPerWheel)),
    );
    this.latency = Math.min(MAX_LATENCY_MS, Math.max(0, roundTripMs ?? 60));
    this.linkMs = this.latency;
    this.latencyVar = Math.min(150, this.latency * 0.3);
    this.lastFrame = this.lastMove = now;
  }

  get shown() {
    return this.#shown;
  }
  get wanted() {
    return this.#wanted;
  }
  get drawn() {
    return this.#drawn;
  }
  get requested() {
    return this.#requested;
  }
  get above(): readonly Row[] {
    return this.#above;
  }
  get below(): readonly Row[] {
    return this.#below;
  }
  /** The way (1 older, -1 newer) the app has stopped answering, or 0. */
  get end() {
    return this.#end;
  }
  /** Original timestamp (ms) when `end` was recorded, or null when clear. */
  get endAt(): number | null {
    return this._endAt;
  }
  /** The height of the app's scrolling rows. */
  get rows() {
    return this.height;
  }
  get rowsPerWheel() {
    return this.#rowsPerWheel;
  }
  get gainVerified() {
    return (
      this.everReceivedRows &&
      !this.overlapLosses &&
      !this.pendingDecreaseCount &&
      !this.stallSign
    );
  }
  /** Undo only speculative travel, not a user's unfulfilled request. */
  get correction() {
    if (this.warming && this.requested > 0)
      return -Math.ceil(this.requested / this.rowsPerWheel);
    if (!this.ahead || !this.readAhead) return 0;
    const target = this.motion?.destination ?? this.wanted;
    const rows =
      this.requested - snap(target, this.rowsPerWheel, this.requested);
    return this.ahead * rows > 0 ? -rows / this.rowsPerWheel : 0;
  }
  get offset() {
    return this.shown - this.drawn;
  }
  get inFlight() {
    return this.flights.length > 0 || this.requested !== this.drawn;
  }
  get active() {
    return (
      !!this.warming ||
      this.dragging ||
      !!this.motion ||
      this.inFlight ||
      this.offset !== 0
    );
  }
  private get slowLink() {
    return Math.max(
      0,
      Math.min(1, (Math.max(this.linkMs, this.latency) - 300) / 700),
    );
  }
  /** Leave a full probe's overlap even after wheel quantization. Don't
   * extend the pinned idle round trip; expand only during real travel. */
  private get watermark() {
    const rows = Math.min(
      this.keep,
      this.height - TUI_MIN_REGION_ROWS - 3,
      Math.floor(
        this.height *
          ((this.rowsPerWheel === 1 ? 0.55 : 0.45) +
            (this.warming ? 0 : this.slowLink * 0.28)),
      ),
    );
    return Math.floor(rows / this.rowsPerWheel) * this.rowsPerWheel;
  }
  /** Start a pinned fetch at the live bottom. Any gesture takes it over. */
  prewarm() {
    if (
      !this.readAhead ||
      this.active ||
      this.above.length ||
      this.below.length ||
      this.drawn ||
      this.end > 0 ||
      this.watermark <= this.rowsPerWheel ||
      this.overlapLosses
    )
      return false;
    this.warming = "probe";
    this.ahead = 1;
    return true;
  }
  disableReadAhead() {
    this.readAhead = this.refill = false;
    this.warming = null;
  }
  enableReadAhead() {
    this.readAhead = this.keep > 0;
  }
  get velocity() {
    return (
      this.motion?.velocity(Math.max(this.lastFrame, this.lastMove)) ??
      (this.dragging ? this.dragSpeed : 0)
    );
  }
  get preferredSign() {
    const first = this.flights[0];
    if (!first) {
      if (this.burstWheels) return -Math.sign(this.burstWheels);
      if (this.stallSign) return -this.stallSign;
      return 0;
    }
    const sign = Math.sign(first.rows);
    return this.flights.some((f) => Math.sign(f.rows) !== sign) ? 0 : -sign;
  }
  /** True while expecting either an in-flight/burst redraw or a late reply after a stall timeout. */
  acceptsRedraw(now: number) {
    if (this.inFlight) return true;
    if (this.stallAt >= 0 && now - this.stallAt <= MAX_LATENCY_MS) return true;
    if (this.burstWheels !== 0 || this.mixed) {
      return (
        now - this.lastSent < this.quietWait || now - this.lastProgress < 40
      );
    }
    return false;
  }
  /** Remaining milliseconds until `acceptsRedraw(now)` expires, or 0 if already expired. */
  redrawWaitMs(now: number) {
    let wait = 0;
    if (this.inFlight) {
      wait = Math.max(
        wait,
        this.endWait - Math.max(0, now - this.noProgressSince),
        50,
      );
    }
    if (this.stallAt >= 0) {
      const elapsed = now - this.stallAt;
      if (elapsed <= MAX_LATENCY_MS) {
        wait = Math.max(wait, MAX_LATENCY_MS - Math.max(0, elapsed) + 1);
      }
    }
    if (this.burstWheels !== 0 || this.mixed) {
      wait = Math.max(
        wait,
        this.quietWait - Math.max(0, now - this.lastSent),
        40 - Math.max(0, now - this.lastProgress),
      );
    }
    return Math.max(0, wait);
  }
  private clearStall() {
    this.stallAt = -1;
    this.stallSentAt = -1;
    this.stallSign = 0;
    this.stallRemaining = 0;
  }
  /** Current smoothed RTT + jitter margin in ms. */
  get estimatedRttMs() {
    return this.latency + 2 * this.latencyVar;
  }
  private get rto() {
    // Coalesced replies can make the follower's samples look much faster
    // than the link. Keep the current independent ping as a jitter floor.
    return Math.max(this.latency + 3 * this.latencyVar, this.linkMs * 1.4);
  }
  private get quietWait() {
    return Math.min(
      MAX_LATENCY_MS,
      Math.max(
        45,
        this.linkMs * 1.5,
        this.latency * 1.5 + this.latencyVar + 25,
      ),
    );
  }
  private get endWait() {
    return Math.min(12_000, Math.max(600, this.rto * 2.5 + 150));
  }
  private get epsilon() {
    return 0.5 / Math.max(1, this.scale * this.rowHeight);
  }
  private clampShown() {
    const lower = this.#drawn - this.#below.length;
    const upper = this.#drawn + this.#above.length;
    this.#shown = Math.min(upper, Math.max(lower, this.#shown));
  }
  private maybeExpireEnd(now: number) {
    if (
      this.#end !== 0 &&
      this._endAt !== null &&
      now - this._endAt >= Math.max(2500, this.endWait * 2)
    ) {
      this.#end = 0;
      this.blocked = 0;
      this._endAt = null;
    }
  }

  touch(now: number) {
    this.warming = null;
    this.refill = false;
    this.maybeExpireEnd(now);
    this.motion = null;
    this.#wanted = this.lastWanted = this.extreme = this.shown;
    this.dragging = true;
    this.direction = this.blocked = this.dragSpeed = this.dragSamples = 0;
    this.overlapLosses = 0;
    this.lastMove = now;
  }

  /**
   * Turning round where the app has stopped answering, at the end of its
   * content, starts from what is there and not from what was asked for.
   */
  private turn(sign: number) {
    if (this.end !== -sign) return;
    this.#end = 0;
    this._endAt = null;
    this.overlapLosses = 0;
    if (this.requested === this.drawn) return;
    this.#requested = this.drawn;
    this.finishBurst();
    this.motion = null;
    this.#wanted = this.lastWanted = this.extreme = this.shown;
  }

  drag(rows: number, now: number) {
    if (!Number.isFinite(rows) || !rows) return;
    this.warming = null;
    this.refill = rows > 0 || !this.below.length;
    this.dragging = true;
    this.maybeExpireEnd(now);
    const sign = Math.sign(rows);
    if (this.stallSign !== 0 && sign !== this.stallSign) {
      this.clearStall();
    }
    this.turn(sign);
    if (sign === this.blocked || sign === this.#end) return;
    if (this.blocked) {
      this.motion = null;
      this.direction = this.blocked = 0;
    }
    const dt = Math.max(1000 / 120, now - this.lastMove);
    const speed = (rows * 1000) / dt;
    this.#wanted += rows;
    if (
      !this.direction ||
      (this.direction !== sign && Math.abs(this.wanted - this.extreme) >= 0.5)
    ) {
      this.direction = sign;
      this.extreme = this.wanted;
      this.dragSamples = 1;
      this.overlapLosses = 0;
      // One sample says little about speed. Events may also come in bunches.
      this.dragSpeed = (rows * 1000) / Math.max(33, dt);
    } else {
      if ((this.wanted - this.extreme) * this.direction > 0)
        this.extreme = this.wanted;
      this.dragSamples = Math.min(10, this.dragSamples + 1);
      this.dragSpeed += (speed - this.dragSpeed) * (1 - Math.exp(-dt / 50));
    }
    this.lastMove = now;
  }

  release(velocity: number, now: number) {
    this.dragging = false;
    this.dragSamples = 0;
    this.overlapLosses = 0;
    if (this.blocked || (velocity && Math.sign(velocity) === this.#end)) {
      if (this.shown === this.drawn) {
        this.motion = null;
        this.#wanted = this.lastWanted = this.shown;
      }
      return;
    }
    const curve = new ScrollMomentum({
      from: this.wanted,
      velocity,
      now,
      rowHeight: this.rowHeight,
      scale: this.scale,
      step: this.rowsPerWheel,
      anchor: this.requested,
    });
    this.motion = curve.destination === this.wanted ? null : curve;
    if (this.motion) {
      const sign = Math.sign(this.motion.destination - this.wanted);
      if (sign > 0 || (sign < 0 && !this.below.length)) this.refill = true;
    }
  }

  nudge(rows: number, now: number) {
    if (!Number.isFinite(rows) || !rows) return;
    this.warming = null;
    // A known newer strip normally ends at the live bottom. Don't refill
    // just because this detent used its last row.
    this.refill = rows > 0 || !this.below.length;
    // Discrete wheel notches always exit dragging mode, even at a cached end.
    this.dragging = false;
    this.dragSamples = 0;
    this.maybeExpireEnd(now);
    const sign = Math.sign(rows);
    if (this.stallSign !== 0 && sign !== this.stallSign) {
      this.clearStall();
    }
    this.turn(sign);
    if (sign === this.#end) return;
    const curve = this.motion;
    const from = curve?.position(now) ?? this.wanted;
    const goal =
      (curve instanceof WheelMotion && (curve.destination - from) * rows > 0
        ? curve.destination
        : from) + rows;
    this.blocked = 0;
    this.overlapLosses = 0;
    this.direction = sign;
    this.lastMove = now;
    this.motion = new WheelMotion(
      from,
      curve?.velocity(now) ?? 0,
      now,
      snap(goal, this.rowsPerWheel, this.requested),
    );
  }

  /** Exited rows are in screen order. Positive travel sheds the bottom rows. */
  redraw(rows: number, exited: readonly Row[], height: number, now: number) {
    if (!rows) return;
    if (
      !this.inFlight &&
      (this.burstWheels !== 0 || this.mixed) &&
      now - this.lastSent >= this.quietWait &&
      now - this.lastProgress >= 40
    ) {
      this.finishBurst();
    }
    // Accept both active-burst replies (including surplus replies from gain > 1
    // after flights already emptied) and genuine late replies after a timeout.
    const late = !this.inFlight && !this.burstWheels && !this.mixed;
    if (
      late &&
      !this.acceptsRedraw(now) &&
      !this.active &&
      !this.blocked &&
      !this.#end
    )
      return;
    if (height !== this.height) {
      this.#above = [];
      this.#below = [];
      this.height = Math.max(1, height);
    }
    // Rows already seen, on both sides of the app's screen, as one text: a
    // scroll back over them needs no answer from the app.
    const keep = this.keep || this.height;
    if (rows > 0) {
      this.#above.splice(Math.max(0, this.above.length - rows));
      this.#below = [...exited, ...this.below].slice(
        0,
        this.keep || Math.max(0, this.height - this.above.length),
      );
    } else {
      this.#below.splice(0, -rows);
      const above = [...this.above, ...exited];
      this.#above = above.slice(
        Math.max(0, above.length + (this.keep ? 0 : this.below.length) - keep),
      );
    }
    this.#drawn += rows;
    this.#end = 0;
    this._endAt = null;
    // A split first answer has not yet confirmed the gain.
    this.everReceivedRows ||= (this.drawn - this.requested) * rows >= 0;
    this.overlapLosses = 0;
    this.lastProgress = this.noProgressSince = now;
    // Enforce zero-blank coverage synchronously after every cache mutation.
    this.clampShown();

    if (late) {
      if (this.stallSentAt >= 0) {
        const sample = Math.min(
          MAX_LATENCY_MS,
          Math.max(0, now - this.stallSentAt),
        );
        const error = Math.abs(sample - this.latency);
        // Adapt faster on a confirmed sudden latency spike so follow-up bursts
        // don't immediately time out again.
        this.latency += (sample - this.latency) * 0.35;
        this.latencyVar += (error - this.latencyVar) * 0.35;
        this.stallSentAt = -1;
      }
      if (this.stallAt >= 0) {
        if (Math.sign(rows) === this.stallSign) {
          this.stallRemaining = Math.max(
            0,
            this.stallRemaining - Math.abs(rows),
          );
        } else {
          this.stallRemaining = 0;
        }
        if (this.stallRemaining === 0) {
          this.clearStall();
        }
      }
      this.blocked = 0;
      this.#requested = this.#drawn;
      this.pendingDecreaseStep = 0;
      this.pendingDecreaseCount = 0;
      this.finishBurst();
      // Rebase destination onto the newly arrived screen so we glide forward
      // into the legitimate late movement instead of reversing it.
      if (!this.dragging) {
        if (this.motion) {
          const dest = this.motion.destination;
          const movingSameWay = (dest - this.#drawn) * Math.sign(rows) > 0;
          if (!movingSameWay) {
            this.#wanted = this.lastWanted = this.extreme = this.#drawn;
            this.motion =
              Math.abs(this.#shown - this.#drawn) < this.epsilon
                ? null
                : new ScrollMomentum({
                    from: this.#shown,
                    velocity: 0,
                    now,
                    rowHeight: this.rowHeight,
                    scale: this.scale,
                    target: this.#drawn,
                  });
          } else {
            this.retarget(this.motion, now);
          }
        } else {
          this.#wanted = this.lastWanted = this.extreme = this.#drawn;
          if (Math.abs(this.#shown - this.#drawn) >= this.epsilon) {
            this.motion = new ScrollMomentum({
              from: this.#shown,
              velocity: 0,
              now,
              rowHeight: this.rowHeight,
              scale: this.scale,
              target: this.#drawn,
            });
          }
        }
      } else if (
        (this.#drawn - this.#wanted) * Math.sign(rows) > 0 &&
        (this.direction === 0 || this.direction === Math.sign(rows))
      ) {
        // A timeout clamped #wanted while the finger stayed down; rebase onto
        // the newly arrived screen so the late tail never emits a reverse wheel.
        this.#wanted = this.lastWanted = this.extreme = this.#drawn;
      }
      return;
    }

    this.burstProgressed = true;
    this.clearStall();
    const sign = Math.sign(rows);
    if (
      this.readAhead &&
      !this.warming &&
      this.motion instanceof ScrollMomentum &&
      this.end !== sign
    ) {
      const remaining = this.motion.destination - this.#drawn;
      if (
        sign * remaining > this.rowsPerWheel &&
        (sign > 0 || !this.below.length)
      ) {
        this.refill = true;
      }
    }
    let left = Math.abs(rows);
    while (left > 0) {
      const index = this.flights.findIndex((f) => Math.sign(f.rows) === sign);
      if (index < 0) break;
      // Earlier opposite reports cancelled part of a coalesced reversal.
      for (const earlier of this.flights.splice(0, index))
        left -= earlier.rows * sign;
      const flight = this.flights[0];
      if (!flight) break;
      const count = Math.min(left, Math.abs(flight.rows));
      const sample = Math.min(MAX_LATENCY_MS, Math.max(0, now - flight.sent));
      const error = Math.abs(sample - this.latency);
      this.latency += (sample - this.latency) * 0.15;
      this.latencyVar += (error - this.latencyVar) * 0.25;
      flight.rows -= sign * count;
      left -= count;
      if (!flight.rows) this.flights.shift();
    }
    const deficit = this.#requested - this.#drawn;
    if (
      deficit !== 0 &&
      Math.abs(deficit) <= PINNED_ROWS &&
      Math.sign(deficit) === sign
    ) {
      if (deficit === this.steadyDeficit) {
        // Count another redraw carrying the same deficit only after `drawn`
        // strictly surpasses the prior requested watermark, proving a later
        // wheel dispatched after the deficit began was answered 1:1 rather
        // than an earlier multi-row flight finishing in partial chunks.
        if ((this.#drawn - this.steadyDeficitMark) * sign > 0) {
          this.steadyDeficitCount++;
          this.steadyDeficitMark = this.#requested;
        }
      } else {
        this.steadyDeficit = deficit;
        this.steadyDeficitCount = 1;
        this.steadyDeficitMark = this.#requested;
      }
    } else {
      this.steadyDeficit = 0;
      this.steadyDeficitCount = 0;
      this.steadyDeficitMark = 0;
    }
  }

  /** Chrome can take a row at either edge (sticky question and floating label). */
  cover(rows: readonly Row[], head: readonly Row[] = []) {
    if (head.length) this.#above = [...this.above, ...head];
    this.#below = [...rows, ...this.below];
    this.height = Math.max(1, this.height - rows.length - head.length);
    this.clampShown();
  }
  uncover(head: number, tail: number) {
    if (head) this.#above.splice(Math.max(0, this.above.length - head));
    if (tail) this.#below.splice(0, tail);
    this.height += head + tail;
    this.clampShown();
  }

  lostOverlap(now: number) {
    this.warming = null;
    this.refill = this.everReceivedRows = false;
    this.ahead = 0;
    const curve = this.motion;
    const prevWanted = this.#wanted;
    // Re-anchor cleanly to the app's newly observed screen without fabricating
    // fresh momentum or leaving phantom uncached offsets.
    this.#drawn = this.requested;
    this.#shown = this.lastWanted = this.#wanted = this.extreme = this.drawn;
    this.#above = [];
    this.#below = [];
    this.finishBurst();
    this.overlapLosses++;
    // Terminate momentum cleanly after repeated unmeasurable overlap losses
    // (e.g., compact split pane whose single wheel exceeds max overlap).
    if (!curve || this.overlapLosses >= 3) {
      this.motion = null;
      return;
    }
    const origDir = Math.sign(curve.destination - prevWanted);
    if (origDir !== 0 && (curve.destination - this.#drawn) * origDir <= 0) {
      this.motion = null;
      return;
    }
    this.retarget(curve, now, prevWanted);
  }

  private retarget(
    curve: Motion | null,
    now: number,
    prevWanted = this.wanted,
  ) {
    if (!curve) return;
    const target = snapToward(
      curve.destination,
      this.rowsPerWheel,
      this.requested,
    );
    const origDir = Math.sign(curve.destination - prevWanted);
    const remaining = target - this.wanted;
    if (
      Math.abs(remaining) < this.epsilon ||
      (origDir !== 0 && remaining * origDir < 0)
    ) {
      this.motion = null;
      this.settleToReachable(now);
      return;
    }
    if (curve instanceof WheelMotion) {
      this.motion = new WheelMotion(
        this.wanted,
        curve.velocity(now),
        now,
        target,
      );
      return;
    }
    const vel =
      curve instanceof ScrollMomentum && curve.isRounding
        ? 0
        : curve.velocity(now);
    // Always target the finite original destination rather than calling
    // release() again, which would fabricate fresh fling momentum forever.
    this.motion = new ScrollMomentum({
      from: this.wanted,
      velocity: vel,
      now,
      rowHeight: this.rowHeight,
      scale: this.scale,
      target,
    });
  }

  private finishBurst() {
    this.flights = [];
    this.burstWheels = 0;
    this.burstOrigin = this.drawn;
    this.burstProgressed = false;
    this.steadyDeficit = 0;
    this.steadyDeficitCount = 0;
    this.steadyDeficitMark = 0;
    this.mixed = false;
  }
  private get surplus() {
    return (
      !this.mixed &&
      (this.drawn - this.requested) * Math.sign(this.burstWheels) > 0
    );
  }
  private settleToReachable(now: number) {
    const reachable = snapToward(this.#wanted, this.rowsPerWheel, this.#drawn);
    if (Math.abs(reachable - this.#wanted) >= this.epsilon) {
      this.motion = new ScrollMomentum({
        from: this.#wanted,
        velocity: 0,
        now,
        rowHeight: this.rowHeight,
        scale: this.scale,
        target: reachable,
      });
      return;
    }
    this.#wanted = reachable;
    if (
      reachable === this.#drawn &&
      Math.abs(this.#shown - reachable) >= this.epsilon
    ) {
      this.motion = new ScrollMomentum({
        from: this.#shown,
        velocity: 0,
        now,
        rowHeight: this.rowHeight,
        scale: this.scale,
        target: reachable,
      });
    }
  }
  /** Takes the app's own position as the one asked for. */
  private accept(now: number) {
    this.#requested = this.drawn;
    if (this.dragging || this.warming) return;
    this.#wanted = this.motion?.position(now) ?? this.wanted;
    if (this.motion) {
      this.retarget(this.motion, now);
      return;
    }
    this.settleToReachable(now);
  }

  private reconcile(now: number) {
    if (this.mixed && !this.inFlight) this.finishBurst();
    if (this.warming === "return" && !this.drawn) {
      // The top may have truncated a wheel. Its inverse is then clipped
      // by the original live bottom, even though fewer rows arrived.
      this.#requested = 0;
      this.finishBurst();
      return;
    }
    if (!this.burstWheels && !this.mixed) {
      // Ensure a delayed gain change or finished motion can never strand an
      // unreachable visual offset once idle.
      if (
        !this.dragging &&
        !this.motion &&
        !this.inFlight &&
        Math.abs(this.#wanted - this.#drawn) >= this.epsilon
      ) {
        this.settleToReachable(now);
      }
      return;
    }
    // A short speculative reply found the edge, not a gain decrease or
    // a new destination. Wait for split replies as for a normal burst.
    const sign = Math.sign(this.requested - this.drawn);
    const destination = this.motion?.destination ?? this.wanted;
    if (
      this.ahead === sign &&
      sign * (this.drawn - destination) > 0 &&
      now - this.noProgressSince >= this.endWait
    ) {
      this.#requested = this.drawn;
      this.finishBurst();
      this.refill = false;
      this.ahead = 0;
      if (this.warming) this.warming = "return";
      return;
    }
    // Measure only complete, one-way bursts after both wire and screen quiet down.
    if (
      now - this.lastSent >= this.quietWait &&
      now - this.lastProgress >= 40
    ) {
      if (
        !this.mixed &&
        this.burstWheels !== 0 &&
        this.burstProgressed &&
        this.drawn !== this.requested
      ) {
        const delta = this.drawn - this.burstOrigin;
        const step = delta / this.burstWheels;
        if (
          Number.isInteger(step) &&
          step >= 1 &&
          step <= MAX_GAIN &&
          step !== this.#rowsPerWheel
        ) {
          const increasing = step > this.#rowsPerWheel;
          const increaseQuiet = increasing && !this.flights.length;
          // Decreasing gain requires full endWait silence AND two independent
          // user bursts confirming the lower gain so a delayed partial tail of
          // an in-flight burst never halves gain or triggers duplicate wheels.
          const quietForDecrease =
            !increasing &&
            now - this.lastSent >= this.endWait &&
            now - this.noProgressSince >= this.endWait;
          if (increaseQuiet) {
            this.#rowsPerWheel = step;
            this.pendingDecreaseStep = 0;
            this.pendingDecreaseCount = 0;
            this.accept(now);
          } else if (quietForDecrease) {
            if (this.pendingDecreaseStep === step) {
              this.pendingDecreaseCount++;
            } else {
              this.pendingDecreaseStep = step;
              this.pendingDecreaseCount = 1;
            }
            if (this.pendingDecreaseCount >= 2) {
              this.#rowsPerWheel = step;
              this.pendingDecreaseStep = 0;
              this.pendingDecreaseCount = 0;
              this.accept(now);
            } else {
              // First incomplete burst timeout (single- or multi-wheel): settle
              // cleanly at the drawn position without reducing gain or emitting
              // a speculative duplicate wheel, while arming the late-redraw
              // observation window so delayed partial tails still land cleanly.
              const pendingFlight = this.flights[0];
              if (pendingFlight) {
                this.stallAt = now;
                this.stallSentAt = pendingFlight.sent;
                this.stallSign = Math.sign(pendingFlight.rows);
                this.stallRemaining = Math.abs(this.#requested - this.#drawn);
              }
              this.#requested = this.drawn;
              this.finishBurst();
              this.#wanted = this.lastWanted = this.drawn;
              this.motion =
                this.dragging ||
                Math.abs(this.#shown - this.#drawn) < this.epsilon
                  ? null
                  : new ScrollMomentum({
                      from: this.#shown,
                      velocity: 0,
                      now,
                      rowHeight: this.rowHeight,
                      scale: this.scale,
                      target: this.#drawn,
                    });
              return;
            }
          }
        }
      }
      // Every wheel was answered, yet the app is a row or two off (e.g. a
      // pinned question grew or shrank). Never accept unresolved flights
      // early before `endWait`; only classify an unresolved <= PINNED_ROWS
      // deficit as a pinned-row shift after full `endWait` silence AND >= 3
      // independent subsequent redraws carried that exact same deficit.
      const steadyPinnedShift =
        Math.abs(this.requested - this.drawn) <= PINNED_ROWS &&
        this.steadyDeficitCount >= 3 &&
        now - this.lastSent >= this.endWait &&
        now - this.noProgressSince >= this.endWait;
      if (
        this.requested !== this.drawn &&
        (!this.flights.length || steadyPinnedShift)
      ) {
        this.accept(now);
      }
      if (this.requested === this.drawn) {
        if (!this.mixed && this.burstProgressed && !this.flights.length) {
          this.pendingDecreaseStep = 0;
          this.pendingDecreaseCount = 0;
        }
        this.finishBurst();
        return;
      }
    }
    if (!this.inFlight || now - this.noProgressSince < this.endWait) return;
    this.warming = null;
    this.refill = false;
    this.ahead = 0;
    this.blocked = sign;
    this.#end = sign;
    this._endAt = now;
    this.stallAt = now;
    this.stallSentAt = this.flights[0]?.sent ?? this.lastSent;
    this.stallSign = sign;
    this.stallRemaining = Math.abs(this.#requested - this.#drawn);
    // Rows remembered past a confirmed end are stale (e.g. truncated or live bottom).
    if (sign > 0) this.#above = [];
    else if (sign < 0) this.#below = [];
    this.clampShown();
    this.#requested = this.drawn;
    this.finishBurst();
    this.#wanted = this.lastWanted = this.shown;
    this.motion =
      this.shown === this.drawn
        ? null
        : new ScrollMomentum({
            from: this.shown,
            velocity: 0,
            now,
            rowHeight: this.rowHeight,
            scale: this.scale,
            target: this.drawn,
          });
  }

  private goal(now: number, interval: number) {
    if (this.warming) {
      if (this.inFlight) return this.requested;
      if (this.warming === "probe") {
        if (!this.drawn) return this.rowsPerWheel;
        this.warming = "fill";
      }
      if (this.warming === "fill") {
        // The host pins the original screen, so a verified one-row app
        // can cross more than one overlap window. Each leg still waits
        // for a complete, aligned reply before taking another step.
        const target =
          this.rowsPerWheel === 1
            ? Math.min(
                this.keep,
                64,
                Math.max(24, Math.floor(this.height * 1.25)),
              )
            : this.watermark;
        if (this.drawn < target) return target;
      }
      this.warming = this.drawn ? "return" : null;
      return (
        this.drawn -
        Math.ceil(this.drawn / this.rowsPerWheel) * this.rowsPerWheel
      );
    }
    const goal = this.target(now, interval);
    // Rows pipelined during an active gesture stay until the gesture rests:
    // a brief pause would otherwise send them back and immediately re-ask.
    const sign =
      this.direction ||
      Math.sign((this.motion?.destination ?? this.requested) - this.wanted);
    const edge = sign > 0 ? this.above.length : this.below.length;
    const flight = sign * (this.requested - this.drawn);
    const advance = sign * (goal - this.requested);
    if (
      this.refill &&
      this.readAhead &&
      sign &&
      this.gainVerified &&
      (!this.mixed || this.preferredSign === -sign) &&
      (sign > 0 || !this.below.length) &&
      this.end !== sign &&
      this.watermark > 0
    ) {
      // Flights crossing cached rows don't extend the edge until they
      // pass it. Count only the projected *new* coverage past the goal.
      const projected = Math.max(edge, flight);
      const known = projected + sign * (this.drawn - goal);
      // A deep cache can extend past the entire safe flight window. Start
      // crossing it during sustained motion, before a refill is due: the
      // first trip can only move the live origin, not extend the cache.
      const limit = this.height - TUI_MIN_REGION_ROWS - 3;
      const crossing =
        edge > limit && flight > 0 && advance > 0 && known < 2 * this.watermark;
      const distance = Math.min(
        limit,
        this.keep + sign * (this.shown - this.drawn),
        this.watermark + sign * (goal - this.drawn),
      );
      const fill = Math.floor(distance / this.rowsPerWheel) * this.rowsPerWheel;
      if (
        (crossing || known < this.watermark * (0.8 + this.slowLink * 0.2)) &&
        fill > Math.max(flight, sign * (goal - this.drawn))
      ) {
        this.refill = false;
        this.ahead = sign;
        return this.drawn + sign * fill;
      }
    }
    // While an earlier batch is crossing known rows, combine subsequent
    // pixels into one wheel batch. Every Ink shift changes the GPU strip's
    // origin; replay the current strip until a reply or a full batch.
    if (
      this.readAhead &&
      flight > 0 &&
      advance > 0 &&
      advance < 8 &&
      flight + advance <= edge
    )
      return this.requested;
    const restWait = this.readAhead
      ? Math.max(REST_MS, Math.min(2500, this.linkMs * 1.25))
      : 300;
    return (now - this.lastMove < restWait ||
      (this.ahead === sign && (this.dragging || this.motion))) &&
      sign * (this.requested - this.wanted) > 0 &&
      sign * (goal - this.requested) < 0
      ? this.requested
      : goal;
  }

  private target(now: number, interval: number) {
    const margin = Math.max(
      this.rowsPerWheel * 2,
      Math.min(this.height * 0.45, this.height / 3 + this.rowsPerWheel),
    );
    const horizon =
      Math.max(
        this.latency + this.latencyVar,
        this.linkMs * (1 + 0.35 * this.slowLink),
      ) + interval;
    const extra =
      this.readAhead && this.gainVerified
        ? this.slowLink * this.height * 0.25
        : 0;
    if (this.motion) {
      const remaining = this.motion.destination - this.wanted;
      if (!remaining) return this.wanted;
      const travel =
        Math.abs(this.motion.position(now + horizon) - this.wanted) +
        Math.max(1, 0.5 * this.rowsPerWheel);
      // Never request past the motion's committed destination!
      return (
        this.wanted +
        Math.sign(remaining) *
          Math.min(margin + extra, travel, Math.abs(remaining))
      );
    }
    if (!this.dragging || now - this.lastMove >= 120 || !this.direction)
      return this.wanted;
    const sign = this.direction;
    // Only pipeline ahead on a sustained continuous drag, never on a single
    // short nudge that the user might immediately stop after.
    if (this.dragSamples < 3) return this.wanted;
    const speed = Math.max(0, this.dragSpeed * sign);
    if (speed < 1.5) return this.wanted;
    // Include at least one row (or half a wheel step) so the row currently
    // being uncovered is already in flight with zero blank frames.
    const needed =
      (speed * horizon) / 1000 + Math.max(1, 0.5 * this.rowsPerWheel);
    const ahead = Math.min(this.height / 3 + extra, needed);
    if (this.readAhead) return this.wanted + sign * ahead;
    return (
      sign *
      Math.max(sign * this.requested, sign * (this.wanted + sign * ahead))
    );
  }

  /** One display tick returns the signed wheel count to send. */
  frame(now: number, roundTripMs?: number | null) {
    if (roundTripMs != null && Number.isFinite(roundTripMs))
      this.linkMs = Math.max(0, Math.min(MAX_LATENCY_MS, roundTripMs));
    const dt = Math.max(0, now - this.lastFrame);
    this.lastFrame = now;
    this.reconcile(now);
    if (this.motion) {
      this.#wanted = this.motion.position(now);
      if (
        this.wanted === this.motion.destination &&
        (!(this.motion instanceof WheelMotion) || !this.motion.velocity(now))
      )
        this.motion = null;
    }
    // Only catch up after actual starvation. With cached rows, precision
    // travel and the analytic spring both pass through unchanged.
    const lag = this.shown - this.lastWanted;
    let next = this.wanted;
    if (lag) {
      // Smooth just the missing distance. Carry recovery velocity between
      // frames, but restart at rest after hitting a coverage boundary.
      const recovery = new WheelMotion(
        lag,
        this.recoverySpeed,
        0,
        0,
        Math.min(32, (120 - this.slowLink * 42) / Math.abs(lag)),
      );
      // A large batch can wake a suspended draw clock. Recover at most
      // one row of debt on the first tick; never throttle fresh finger travel.
      const elapsed = this.slowLink ? Math.min(dt, 1000 / 60) : dt;
      const recovered = recovery.position(elapsed) - lag;
      next +=
        lag +
        (this.slowLink
          ? Math.max(-0.85, Math.min(0.85, recovered))
          : recovered);
      this.recoverySpeed = recovery.velocity(elapsed);
    }

    // Strict zero-blank coverage: never visually translate into uncached rows.
    const lower = this.drawn - this.below.length;
    const upper = this.drawn + this.above.length;
    let position =
      Math.abs(next - this.wanted) < this.epsilon ? this.wanted : next;
    if (this.wanted !== this.lastWanted)
      position =
        this.wanted > this.lastWanted
          ? Math.max(this.shown, position)
          : Math.min(this.shown, position);
    this.#shown = Math.min(upper, Math.max(lower, position));
    if (this.shown !== next || !lag) this.recoverySpeed = 0;
    this.lastWanted = this.wanted;

    const goal = this.goal(now, Math.min(1000 / 30, dt));
    const step = this.rowsPerWheel;
    let wheels = (snap(goal, step, this.requested) - this.requested) / step;
    const cold = !this.everReceivedRows && !this.mixed && step === 1;
    // Guarantee overlap even under max plausible wheel gain (MAX_GAIN = 6)
    // during cold probes, and keep >= TUI_MIN_REGION_ROWS + 2 overlap rows
    // once gain is known so coalesced high-RTT replies never lose alignment.
    const safeLimit = Math.max(step, this.height - (TUI_MIN_REGION_ROWS + 2));
    const coldLimit = Math.max(
      1,
      Math.min(
        this.coldWheelLimit,
        Math.floor((this.height - (TUI_MIN_REGION_ROWS + 2)) / MAX_GAIN),
      ),
    );
    const limit = cold
      ? Math.min(safeLimit, coldLimit)
      : this.warming
        ? Math.min(safeLimit, Math.max(step, Math.floor(this.height * 0.68)))
        : safeLimit;
    const direction = Math.sign(wheels);
    let pending = (this.requested - this.drawn) * direction;
    // Opposite flights can land in separate paints. Don't borrow their
    // overlap allowance to send a reversal larger than an entire band.
    if (this.readAhead && (this.mixed || pending < 0))
      pending = this.flights.reduce(
        (sum, f) => sum + Math.max(0, direction * f.rows),
        0,
      );
    const available = Math.floor(Math.max(0, limit - pending) / step);
    wheels = Math.sign(wheels) * Math.min(Math.abs(wheels), available);
    // Rows asked for ahead go back only once drawn. At the end of its content
    // an app ignores wheels that way but obeys every one that takes them back.
    const correcting =
      Math.sign(wheels) !== this.direction &&
      (this.requested - this.drawn) * wheels < 0;
    if (!wheels || this.surplus || this.blocked || correcting) return 0;
    if (!this.inFlight) {
      // A clean return is a new one-way burst, not an ambiguous mixture
      // of reports. Only opposite directions still on the wire are mixed.
      if (this.burstWheels * wheels < 0) this.finishBurst();
      this.lastProgress = now;
      this.noProgressSince = now;
    }
    if (this.burstWheels * wheels < 0) this.mixed = true;
    this.burstWheels += wheels;
    this.lastSent = now;
    const rows = wheels * step;
    this.#requested += rows;
    this.flights.push({ rows, sent: now });
    return wheels;
  }
}

/* ============================================================================
 * Shared Main-Screen Smooth Scroll Model + >= 2x Prefetch Watermarks
 * ========================================================================== */

export interface LocalScrollOptions {
  rows: number;
  total: number;
  top: number;
  rowHeight: number;
  scale: number;
  now: number;
  /** Contiguous materialized/cached row interval `[availableStart, availableEnd)`. */
  availableStart?: number;
  availableEnd?: number;
  /** Start directly in active touch-drag mode (for models created on touch/drag start). */
  dragging?: boolean;
}

export interface LocalPrefetchWindow {
  /** Whether additional rows should be materialized/fetched now. */
  needed: boolean;
  /** Inclusive start absolute line to ensure cached. */
  start: number;
  /** Exclusive end absolute line to ensure cached. */
  end: number;
  /** Low-watermark rows required on the primary scroll side (>= 2 * rows). */
  lowWatermark: number;
  /** High-watermark rows targeted on refill (>= 3 * rows). */
  highWatermark: number;
}

export interface LocalScrollFrame {
  shownTop: number;
  wantedTop: number;
  /** Nearest whole row in `[0, maxTop]` for committing the engine viewport. */
  commitTop: number;
  /**
   * Visual offset in rows relative to `commitTop` (positive shifts content
   * down to reveal older rows above `commitTop`).
   */
  offsetRows: number;
  active: boolean;
  velocity: number;
  atTop: boolean;
  atBottom: boolean;
}

/**
 * Bounded absolute-position smooth scroll model for main-screen scrollback.
 * Shared across web and Apple clients so both obey identical physics:
 * - Zero outward remainder at boundaries (`top === 0` or `top === maxTop`),
 *   so immediate inward reversal responds on the very first pixel.
 * - Strict zero-blank coverage clamping against `[availableStart, availableEnd)`.
 * - Adaptive >= 2x screen height prefetch watermark computation.
 *
 * Sign convention matches {@link ScrollFollower}: positive drag/nudge/velocity
 * scrolls into OLDER rows (decreasing `top` toward 0); negative scrolls toward
 * NEWER rows (increasing `top` toward `maxTop`).
 */
export class LocalScrollModel {
  private rows: number;
  private total: number;
  private availableStart: number;
  private availableEnd: number;
  private wantedTop: number;
  private shownTop: number;
  private readonly rowHeight: number;
  private readonly scale: number;
  private motion: Motion | null = null;
  private dragging = false;
  private dragSpeed = 0;
  private direction = 0;
  private lastFrame: number;
  private lastMove: number;

  constructor({
    rows,
    total,
    top,
    rowHeight,
    scale,
    now,
    availableStart,
    availableEnd,
    dragging = false,
  }: LocalScrollOptions) {
    this.rows = Math.max(1, rows);
    this.total = Math.max(this.rows, total);
    const clamped = this.clampTop(top);
    this.availableStart = Math.max(0, availableStart ?? clamped);
    this.availableEnd = Math.min(
      this.total,
      availableEnd ?? clamped + this.rows,
    );
    this.wantedTop = this.shownTop = clamped;
    this.rowHeight = Math.max(1, rowHeight);
    this.scale = Math.max(1, scale);
    this.dragging = dragging;
    this.lastFrame = this.lastMove = now;
  }

  get maxTop() {
    return Math.max(0, this.total - this.rows);
  }
  get shown() {
    return this.shownTop;
  }
  get wanted() {
    return this.wantedTop;
  }
  /** Only detents and page keys have a known, committed whole-row target.
   * A renderer can upload several trailing rows once and glide over them. */
  get steppedTop(): number | null {
    return this.motion instanceof WheelMotion ? -this.motion.destination : null;
  }
  get active() {
    return (
      this.dragging ||
      !!this.motion ||
      Math.abs(this.shownTop - Math.round(this.shownTop)) > this.epsilon ||
      Math.abs(this.shownTop - this.wantedTop) > this.epsilon
    );
  }
  get velocity() {
    // Positive = scrolling older (decreasing top).
    return (
      this.motion?.velocity(Math.max(this.lastFrame, this.lastMove)) ??
      (this.dragging ? this.dragSpeed : 0)
    );
  }
  private get epsilon() {
    return 0.5 / Math.max(1, this.scale * this.rowHeight);
  }

  private clampTop(value: number) {
    return Math.min(this.maxTop, Math.max(0, value));
  }

  private clampCoverage(value: number) {
    const minVisible = this.clampTop(this.availableStart);
    const maxVisible = this.clampTop(
      Math.max(minVisible, this.availableEnd - this.rows),
    );
    return Math.min(maxVisible, Math.max(minVisible, this.clampTop(value)));
  }

  /**
   * Synchronize bounds and materialized coverage after live output or a
   * prefetch refill. Preserves live-bottom tracking when pinned at bottom.
   */
  sync({
    rows,
    total,
    availableStart,
    availableEnd,
    anchorTop,
  }: {
    rows: number;
    total: number;
    availableStart?: number;
    availableEnd?: number;
    anchorTop?: number;
  }) {
    const wasAtBottom = this.maxTop - this.wantedTop <= this.epsilon;
    const prevMax = this.maxTop;
    this.rows = Math.max(1, rows);
    this.total = Math.max(this.rows, total);
    if (typeof availableStart === "number" && Number.isFinite(availableStart)) {
      this.availableStart = Math.max(0, Math.min(this.total, availableStart));
    }
    if (typeof availableEnd === "number" && Number.isFinite(availableEnd)) {
      this.availableEnd = Math.max(
        this.availableStart,
        Math.min(this.total, availableEnd),
      );
    }
    if (
      typeof anchorTop === "number" &&
      Number.isFinite(anchorTop) &&
      !this.dragging &&
      !this.motion
    ) {
      this.wantedTop = this.shownTop = this.clampTop(anchorTop);
    } else if (
      wasAtBottom &&
      this.maxTop > prevMax &&
      !this.dragging &&
      !this.motion
    ) {
      this.wantedTop = this.shownTop = this.maxTop;
    } else {
      this.wantedTop = this.clampTop(this.wantedTop);
      this.shownTop = this.clampCoverage(this.shownTop);
    }
  }

  touch(now: number) {
    this.motion = null;
    this.wantedTop = this.shownTop;
    this.dragging = true;
    this.dragSpeed = 0;
    this.direction = 0;
    this.lastMove = now;
  }

  /** Positive `rows` scrolls toward older history (smaller `top`). */
  drag(rows: number, now: number) {
    if (!Number.isFinite(rows) || !rows) return;
    this.dragging = true;
    const dt = Math.max(1000 / 120, now - this.lastMove);
    const nextWanted = this.clampTop(this.wantedTop - rows);
    const actualDelta = this.wantedTop - nextWanted;
    this.wantedTop = nextWanted;
    // Drop outward remainder & velocity cleanly at boundaries so inward
    // reversal responds immediately on the next tick.
    if (actualDelta === 0) {
      this.dragSpeed = 0;
      this.lastMove = now;
      return;
    }
    const speed = (actualDelta * 1000) / dt;
    const sign = Math.sign(actualDelta);
    if (this.direction !== sign) {
      this.direction = sign;
      this.dragSpeed = (actualDelta * 1000) / Math.max(33, dt);
    } else {
      this.dragSpeed += (speed - this.dragSpeed) * (1 - Math.exp(-dt / 50));
    }
    this.lastMove = now;
  }

  /** Positive `velocity` flings toward older history (smaller `top`). */
  release(velocity: number, now: number) {
    this.dragging = false;
    // Reject outward flings when already sitting on a boundary.
    if (
      (velocity > 0 && this.wantedTop <= this.epsilon) ||
      (velocity < 0 && this.maxTop - this.wantedTop <= this.epsilon)
    ) {
      this.wantedTop = this.clampTop(Math.round(this.wantedTop));
      this.motion = null;
      return;
    }
    // Convert to signed travel in `ScrollMomentum` space (positive = older = -top).
    // Snap offset-from-bottom symmetrically so exact `.5` ties break away from
    // the live bottom (matching ScrollFollower), while keeping `this.motion` in
    // invariant absolute `-top` coordinates if live output arrives mid-glide.
    const travelFrom = -this.wantedTop;
    const limit = 8000 / Math.max(1, this.rowHeight);
    const travel = Number.isFinite(velocity)
      ? Math.min(limit, Math.max(-limit, velocity)) / ScrollMomentum.decay
      : 0;
    const slow = Math.abs(travel) < 0.5;
    const offsetFromBottom = this.maxTop - this.wantedTop + (slow ? 0 : travel);
    const snappedOffset =
      Math.sign(offsetFromBottom) * Math.round(Math.abs(offsetFromBottom));
    const clampedDestTop = this.clampTop(this.maxTop - snappedOffset);
    if (Math.abs(clampedDestTop - this.wantedTop) < this.epsilon) {
      this.wantedTop = clampedDestTop;
      this.motion = null;
      return;
    }
    this.motion = new ScrollMomentum({
      from: travelFrom,
      velocity,
      now,
      rowHeight: this.rowHeight,
      scale: this.scale,
      target: -clampedDestTop,
    });
  }

  /** Positive `rows` nudges toward older history (smaller `top`). */
  nudge(rows: number, now: number) {
    if (!Number.isFinite(rows) || !rows) return;
    const curve = this.motion;
    const fromTravel = curve ? curve.position(now) : -this.wantedTop;
    const baseTravel =
      curve instanceof WheelMotion &&
      (curve.destination - fromTravel) * rows > 0
        ? curve.destination
        : fromTravel;
    const rawGoalTop = -(baseTravel + rows);
    const goalTop = this.clampTop(Math.round(rawGoalTop));
    this.dragging = false;
    this.direction = Math.sign(rows);
    this.lastMove = now;
    if (Math.abs(goalTop + fromTravel) < this.epsilon) {
      this.wantedTop = goalTop;
      this.motion = null;
      return;
    }
    this.motion = new WheelMotion(
      fromTravel,
      curve?.velocity(now) ?? 0,
      now,
      -goalTop,
    );
  }

  jumpTo(top: number) {
    const clamped = this.clampTop(top);
    this.motion = null;
    this.dragging = false;
    this.dragSpeed = 0;
    this.wantedTop = this.shownTop = clamped;
  }

  frame(now: number): LocalScrollFrame {
    this.lastFrame = now;
    if (this.motion) {
      const pos = this.motion.position(now);
      this.wantedTop = this.clampTop(-pos);
      const done =
        pos === this.motion.destination &&
        (!(this.motion instanceof WheelMotion) || !this.motion.velocity(now));
      if (done) this.motion = null;
    }
    this.shownTop = this.clampCoverage(this.wantedTop);

    const commitTop = this.clampTop(Math.round(this.shownTop));
    const offsetRows = commitTop - this.shownTop;
    return {
      shownTop: this.shownTop,
      wantedTop: this.wantedTop,
      commitTop,
      offsetRows: Math.abs(offsetRows) < this.epsilon ? 0 : offsetRows,
      active: this.active,
      velocity: this.velocity,
      atTop: this.shownTop <= this.epsilon,
      atBottom: this.maxTop - this.shownTop <= this.epsilon,
    };
  }

  /**
   * Computes the target absolute row interval `[start, end)` to keep cached,
   * guaranteeing >= `minScreens` (default 2x) screen heights above and below
   * the current viewport and expanding under high velocity or network latency.
   */
  prefetchRange(latencyMs = 60, minScreens = 2): LocalPrefetchWindow {
    const r = this.rows;
    const delay = Math.max(0, Math.min(MAX_LATENCY_MS, latencyMs));
    const baseScreens = Math.max(
      minScreens,
      delay >= 2000 ? 4 : delay >= 1000 ? 3 : 0,
    );
    const lookahead = Math.ceil(
      (Math.abs(this.velocity) * (delay + Math.max(150, delay * 0.4))) / 1000,
    );
    const lowWatermark = Math.max(Math.ceil(r * baseScreens), lookahead + r);
    const highWatermark = Math.max(
      Math.ceil(r * (baseScreens + 1)),
      lowWatermark + Math.max(r, Math.ceil(lookahead / 2)),
    );
    const viewStart = Math.floor(this.shownTop);
    const viewEnd = Math.ceil(this.shownTop) + r;
    const needAbove = Math.max(0, viewStart - lowWatermark);
    const needBelow = Math.min(this.total, viewEnd + lowWatermark);
    const targetStart = Math.max(0, viewStart - highWatermark);
    const targetEnd = Math.min(this.total, viewEnd + highWatermark);
    const missingAbove = this.availableStart > needAbove;
    const missingBelow = this.availableEnd < needBelow;
    return {
      needed: missingAbove || missingBelow,
      start: targetStart,
      end: targetEnd,
      lowWatermark,
      highWatermark,
    };
  }
}

/* ============================================================================
 * Shared Cross-Pane Scroll Transcript Cache (LRU, Memory-Bounded)
 * ========================================================================== */

export interface StoredPaneTranscript<Row> {
  cols: number;
  rows: number;
  band: Pick<BandShift, "regionTop" | "regionBottom"> | null;
  rowsPerWheel: number;
  gainVerified?: boolean;
  end: number;
  /** Original timestamp (ms) when `end` was recorded, or null. */
  endAt?: number | null;
  above: Row[];
  screen: Row[];
  below: Row[];
  /** Parallel digest arrays for `above`, `screen`, `below`. */
  aboveHashes: number[];
  aboveNonBlank: boolean[];
  screenHashes: number[];
  screenNonBlank: boolean[];
  belowHashes: number[];
  belowNonBlank: boolean[];
  lastUsedAt: number;
  lastRefreshedAt: number;
}

export interface RestoredPaneTranscript<Row> {
  band: Pick<BandShift, "regionTop" | "regionBottom">;
  rowsPerWheel: number;
  gainVerified?: boolean;
  end: number;
  endAt: number | null;
  above: Row[];
  below: Row[];
}

export interface CrossPaneScrollStoreOptions {
  maxPanes?: number;
  maxTotalRows?: number;
  maxRowsPerPane?: number;
}

/**
 * Connection-scoped LRU cache for TUI transcripts, learned wheel gain, and
 * band geometry across panes. Eviction returns evicted row payloads so native
 * hosts can release textures/bitmaps immediately without leaking memory.
 */
export class CrossPaneScrollStore<Row> {
  private readonly maxPanes: number;
  private readonly maxTotalRows: number;
  private readonly maxRowsPerPane: number;
  private readonly entries = new Map<string, StoredPaneTranscript<Row>>();
  private totalRows = 0;

  constructor({
    maxPanes = 24,
    maxTotalRows = 12_000,
    maxRowsPerPane = 2_000,
  }: CrossPaneScrollStoreOptions = {}) {
    this.maxPanes = Math.max(1, Math.floor(maxPanes));
    this.maxTotalRows = Math.max(1, Math.floor(maxTotalRows));
    this.maxRowsPerPane = Math.max(
      1,
      Math.min(this.maxTotalRows, Math.floor(maxRowsPerPane)),
    );
  }

  get paneCount() {
    return this.entries.size;
  }
  get rowCount() {
    return this.totalRows;
  }

  has(key: string) {
    return this.entries.has(key);
  }

  peek(key: string): StoredPaneTranscript<Row> | undefined {
    return this.entries.get(key);
  }

  private entryRowCount(entry: StoredPaneTranscript<Row>) {
    return entry.above.length + entry.screen.length + entry.below.length;
  }

  private collectRows(entry: StoredPaneTranscript<Row>): Row[] {
    return [...entry.above, ...entry.screen, ...entry.below];
  }

  /**
   * Save or update a pane's transcript and learned scroll parameters.
   * Returns any row payloads evicted due to per-pane/global LRU caps or
   * replaced without being referenced by the stored entry.
   */
  save(
    key: string,
    input: StoredPaneTranscript<Row>,
    collectEvicted = true,
  ): Row[] {
    const evicted: Row[] = [];
    const existing = this.entries.get(key);
    if (existing) {
      this.totalRows -= this.entryRowCount(existing);
      this.entries.delete(key);
    }

    // Account for screen rows and enforce BOTH maxRowsPerPane and maxTotalRows
    // on the stored entry itself so totalRows never exceeds maxTotalRows.
    const entryCap = Math.min(this.maxRowsPerPane, this.maxTotalRows);
    let screen = input.screen;
    let screenHashes = input.screenHashes;
    let screenNonBlank = input.screenNonBlank;
    if (screen.length > entryCap) {
      evicted.push(...screen.slice(entryCap));
      screen = screen.slice(0, entryCap);
      screenHashes = screenHashes.slice(0, entryCap);
      screenNonBlank = screenNonBlank.slice(0, entryCap);
    }
    const sideBudget = Math.max(0, entryCap - screen.length);
    let above = input.above;
    let aboveHashes = input.aboveHashes;
    let aboveNonBlank = input.aboveNonBlank;
    let below = input.below;
    let belowHashes = input.belowHashes;
    let belowNonBlank = input.belowNonBlank;
    if (above.length + below.length > sideBudget) {
      const half = Math.floor(sideBudget / 2);
      const keepBelow = Math.min(
        below.length,
        half + Math.max(0, half - above.length),
      );
      const keepAbove = Math.min(above.length, sideBudget - keepBelow);
      if (above.length > keepAbove) {
        const drop = above.length - keepAbove;
        evicted.push(...above.slice(0, drop));
        above = above.slice(drop);
        aboveHashes = aboveHashes.slice(drop);
        aboveNonBlank = aboveNonBlank.slice(drop);
      }
      if (below.length > keepBelow) {
        evicted.push(...below.slice(keepBelow));
        below = below.slice(0, keepBelow);
        belowHashes = belowHashes.slice(0, keepBelow);
        belowNonBlank = belowNonBlank.slice(0, keepBelow);
      }
    }

    const stored: StoredPaneTranscript<Row> = {
      ...input,
      endAt: input.end ? (input.endAt ?? input.lastUsedAt) : null,
      above,
      aboveHashes,
      aboveNonBlank,
      screen,
      screenHashes,
      screenNonBlank,
      below,
      belowHashes,
      belowNonBlank,
    };
    if (existing && collectEvicted) {
      for (const oldRow of this.collectRows(existing)) {
        evicted.push(oldRow);
      }
    }
    this.entries.set(key, stored);
    this.totalRows += this.entryRowCount(stored);
    evicted.push(...this.evictIfNeeded(key));
    return collectEvicted ? this.finalizeEvicted(evicted) : [];
  }

  private finalizeEvicted(evicted: readonly Row[]): Row[] {
    if (evicted.length === 0) return [];
    const retained = new Set<Row>();
    for (const entry of this.entries.values()) {
      for (const row of entry.above) retained.add(row);
      for (const row of entry.screen) retained.add(row);
      for (const row of entry.below) retained.add(row);
    }
    const uniqueEvicted = new Set<Row>();
    for (const row of evicted) {
      if (!retained.has(row)) uniqueEvicted.add(row);
    }
    return Array.from(uniqueEvicted);
  }

  /**
   * Re-anchor a cached pane against its current screen digest after returning
   * from another pane or after background activity. Validates geometry first
   * and uses confidence-checked {@link locateScreen} when the screen shifted.
   */
  restore(
    key: string,
    current: BandDigest,
    cols: number,
    rows: number,
    now: number,
    floating = -1,
  ): RestoredPaneTranscript<Row> | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    // Refresh LRU order.
    this.entries.delete(key);
    entry.lastUsedAt = now;
    this.entries.set(key, entry);

    if (entry.cols !== cols || !entry.band || entry.band.regionBottom >= rows) {
      return null;
    }
    const band = clearOfLabel(entry.band, floating);
    const bandHeight = band.regionBottom - band.regionTop + 1;
    if (bandHeight < TUI_MIN_REGION_ROWS) return null;

    const screenHashes: number[] = [];
    const screenNonBlank: boolean[] = [];
    for (let r = band.regionTop; r <= band.regionBottom; r++) {
      screenHashes.push(current.hashes[r]!);
      screenNonBlank.push(!!current.nonBlank[r]);
    }
    if (
      screenHashes.length === entry.screenHashes.length &&
      screenHashes.every((h, i) => h === entry.screenHashes[i])
    ) {
      return {
        band,
        rowsPerWheel: entry.rowsPerWheel,
        gainVerified: entry.gainVerified,
        end: entry.end,
        endAt: entry.end ? (entry.endAt ?? entry.lastUsedAt) : null,
        above: entry.above,
        below: entry.below,
      };
    }

    const allRows = [...entry.above, ...entry.screen, ...entry.below];
    const allHashes = [
      ...entry.aboveHashes,
      ...entry.screenHashes,
      ...entry.belowHashes,
    ];
    const allNonBlank = [
      ...entry.aboveNonBlank,
      ...entry.screenNonBlank,
      ...entry.belowNonBlank,
    ];
    const at = locateScreen(
      { hashes: allHashes, nonBlank: allNonBlank },
      { hashes: screenHashes, nonBlank: screenNonBlank },
      entry.above.length,
    );
    if (at === null) return null;
    const above = allRows.slice(0, Math.max(0, at));
    const below = allRows.slice(at + screenHashes.length);
    const nextEnd = (entry.end < 0 ? below : above).length > 0 ? 0 : entry.end;
    return {
      band,
      rowsPerWheel: entry.rowsPerWheel,
      gainVerified: entry.gainVerified,
      // If rows now exist past a previously recorded end, the end is stale.
      end: nextEnd,
      endAt: nextEnd ? (entry.endAt ?? entry.lastUsedAt) : null,
      above,
      below,
    };
  }

  /**
   * Merge a passive background snapshot of an inactive pane so its cached
   * transcript stays warm and anchored to live output without perturbing it.
   * Preserves higher-quality styled rows on matches, never wipes a valid
   * transcript when a lower-quality plain preview fails to align, and removes
   * entries whose geometry is genuinely invalid.
   */
  updatePassive(
    key: string,
    screenRows: Row[],
    digest: BandDigest,
    cols: number,
    rows: number,
    now: number,
    floating = -1,
  ): Row[] {
    const existing = this.entries.get(key);
    if (!existing) return [];
    if (
      existing.cols !== cols ||
      !existing.band ||
      existing.band.regionBottom >= rows
    ) {
      // Geometry is genuinely incompatible: remove the entry instead of
      // leaving an empty zombie that falsely satisfies `has(key)`.
      return this.delete(key);
    }
    const band = clearOfLabel(existing.band, floating);
    if (band.regionBottom - band.regionTop + 1 < TUI_MIN_REGION_ROWS) {
      return this.delete(key);
    }

    const screenHashes: number[] = [];
    const screenNonBlank: boolean[] = [];
    for (let r = band.regionTop; r <= band.regionBottom; r++) {
      screenHashes.push(digest.hashes[r]!);
      screenNonBlank.push(!!digest.nonBlank[r]);
    }
    // Exact screen match: keep existing higher-quality styled rows untouched.
    if (
      screenHashes.length === existing.screenHashes.length &&
      screenHashes.every((h, i) => h === existing.screenHashes[i])
    ) {
      existing.band = band;
      existing.lastRefreshedAt = now;
      return [];
    }

    const allOldRows = [
      ...existing.above,
      ...existing.screen,
      ...existing.below,
    ];
    const allOldHashes = [
      ...existing.aboveHashes,
      ...existing.screenHashes,
      ...existing.belowHashes,
    ];
    const allOldNonBlank = [
      ...existing.aboveNonBlank,
      ...existing.screenNonBlank,
      ...existing.belowNonBlank,
    ];
    const at = locateScreen(
      { hashes: allOldHashes, nonBlank: allOldNonBlank },
      { hashes: screenHashes, nonBlank: screenNonBlank },
      existing.above.length,
    );
    if (at === null) {
      // Do not erase a valid transcript just because a plain passive preview
      // could not be aligned; leave it for authoritative live restore().
      existing.lastRefreshedAt = now;
      return [];
    }
    const bandScreen = screenRows.slice(band.regionTop, band.regionBottom + 1);
    // Preserve already-cached styled rows wherever hashes match.
    const mergedScreen: Row[] = bandScreen.map((row, idx) => {
      const oldIdx = at + idx;
      if (
        oldIdx >= 0 &&
        oldIdx < allOldRows.length &&
        allOldHashes[oldIdx] === screenHashes[idx]
      ) {
        return allOldRows[oldIdx]!;
      }
      return row;
    });
    const aboveCount = Math.max(0, at);
    const belowStart = at + mergedScreen.length;
    const nextAbove = allOldRows.slice(0, aboveCount);
    const nextBelow = allOldRows.slice(belowStart);
    const nextEnd =
      (existing.end < 0 ? nextBelow : nextAbove).length > 0 ? 0 : existing.end;
    return this.save(key, {
      ...existing,
      band,
      end: nextEnd,
      endAt: nextEnd ? (existing.endAt ?? existing.lastUsedAt) : null,
      above: nextAbove,
      aboveHashes: allOldHashes.slice(0, aboveCount),
      aboveNonBlank: allOldNonBlank.slice(0, aboveCount),
      screen: mergedScreen,
      screenHashes,
      screenNonBlank,
      below: nextBelow,
      belowHashes: allOldHashes.slice(belowStart),
      belowNonBlank: allOldNonBlank.slice(belowStart),
      lastRefreshedAt: now,
    });
  }

  delete(key: string): Row[] {
    const entry = this.entries.get(key);
    if (!entry) return [];
    this.entries.delete(key);
    this.totalRows -= this.entryRowCount(entry);
    return this.finalizeEvicted(this.collectRows(entry));
  }

  clear(): Row[] {
    const evicted: Row[] = [];
    for (const entry of this.entries.values()) {
      evicted.push(...this.collectRows(entry));
    }
    this.entries.clear();
    this.totalRows = 0;
    return this.finalizeEvicted(evicted);
  }

  private evictIfNeeded(keepKey: string): Row[] {
    const evicted: Row[] = [];
    for (const [key, entry] of this.entries) {
      if (
        this.entries.size <= this.maxPanes &&
        this.totalRows <= this.maxTotalRows
      ) {
        break;
      }
      if (key === keepKey) continue;
      this.entries.delete(key);
      this.totalRows -= this.entryRowCount(entry);
      evicted.push(...this.collectRows(entry));
    }
    return evicted;
  }
}

/* ============================================================================
 * Shared Background Inactive-Pane Refresh Planner
 * ========================================================================== */

export interface BackgroundPaneCandidate {
  key: string;
  active: boolean;
  /** Pane is currently visible in a split alongside the active pane. */
  visible?: boolean;
  /** Pane is an immediate tab/workspace neighbor of the active pane. */
  adjacent?: boolean;
  /** Last time the user interacted with or viewed this pane (ms). */
  lastUsedAt: number;
  /** Last time the pane produced output or activity (ms). */
  lastActivityAt: number;
  /** Last time this pane's cache was successfully refreshed (ms), or 0 if never. */
  lastRefreshedAt: number;
  /** First time this pane became eligible for background refresh (ms), for unvisited aging. */
  firstEligibleAt?: number;
  /** Last time a refresh was attempted (including failures/empty results), or 0. */
  lastAttemptedAt?: number;
  /** Consecutive failed or empty refresh attempts for exponential backoff. */
  failureCount?: number;
  /** Whether the pane already has cached content. */
  cached: boolean;
}

export interface BackgroundRefreshState {
  now: number;
  /** True while the user is scrolling or typing in the foreground pane. */
  userBusy: boolean;
  lowBandwidth: boolean;
  rttMs: number;
  inFlightCount: number;
  inFlightKeys?: ReadonlySet<string>;
}

/**
 * Shared scheduling policy for keeping inactive panes' cached scroll content
 * fresh in the background without hurting active-pane scroll performance or
 * saturating slow/high-RTT links.
 */
export class BackgroundRefreshPlanner {
  static readonly ACTIVITY_DEBOUNCE_MS = 2_000;
  static readonly ACTIVITY_COOLDOWN_MS = 5_000;
  static readonly SLOW_ACTIVITY_COOLDOWN_MS = 15_000;
  static readonly EXTREME_ACTIVITY_COOLDOWN_MS = 30_000;
  static readonly NORMAL_INTERVAL_MS = 20_000;
  static readonly SLOW_INTERVAL_MS = 45_000;
  static readonly EXTREME_INTERVAL_MS = 90_000;
  static readonly MAX_BACKOFF_MS = 300_000;
  private singleSlotNonUnvisitedStreak = 0;
  private fairnessStreak = 0;

  /**
   * Number of passive `history_lines` to request on attach/preload so every
   * pane opens with at least 2-3x screen height of scrollback ready immediately.
   */
  static historyBudget(
    rows: number,
    lowBandwidth: boolean,
    rttMs = 60,
  ): number {
    const safeRows = Math.max(12, Math.round(rows) || 24);
    if (lowBandwidth) return Math.max(100, safeRows * 2);
    const multiplier =
      rttMs >= 1800
        ? 8
        : rttMs >= 900
          ? 6
          : rttMs >= 400
            ? 5
            : rttMs >= 250
              ? 4
              : 3;
    return Math.min(1000, Math.max(180, safeRows * multiplier));
  }

  /** Maximum concurrent passive background refreshes for current link quality. */
  static maxConcurrency(lowBandwidth: boolean, rttMs: number): number {
    if (lowBandwidth || rttMs >= 200) return 1;
    return 2;
  }

  /**
   * Selects up to the available concurrency slots of inactive panes to refresh
   * passively right now. Returns `[]` immediately while the user is busy.
   */
  plan(
    candidates: readonly BackgroundPaneCandidate[],
    state: BackgroundRefreshState,
  ): string[] {
    if (state.userBusy) return [];
    const maxConcurrent = BackgroundRefreshPlanner.maxConcurrency(
      state.lowBandwidth,
      state.rttMs,
    );
    const slots = Math.max(0, maxConcurrent - Math.max(0, state.inFlightCount));
    if (slots === 0) return [];

    const extreme = state.rttMs >= 1500;
    const slow = state.lowBandwidth || state.rttMs >= 250;
    const minInterval = extreme
      ? BackgroundRefreshPlanner.EXTREME_INTERVAL_MS
      : slow
        ? BackgroundRefreshPlanner.SLOW_INTERVAL_MS
        : BackgroundRefreshPlanner.NORMAL_INTERVAL_MS;
    const activityCooldown = extreme
      ? BackgroundRefreshPlanner.EXTREME_ACTIVITY_COOLDOWN_MS
      : slow
        ? BackgroundRefreshPlanner.SLOW_ACTIVITY_COOLDOWN_MS
        : BackgroundRefreshPlanner.ACTIVITY_COOLDOWN_MS;

    type Scored = {
      key: string;
      priority: number;
      unvisited: boolean;
      neverAttempted: boolean;
      lastAttempt: number;
      lastRefreshedAt: number;
      failures: number;
      recency: number;
    };
    const scored: Scored[] = [];
    for (const c of candidates) {
      if (c.active) continue;
      if (state.inFlightKeys?.has(c.key)) continue;
      const lastAttempt = Math.max(c.lastAttemptedAt ?? 0, c.lastRefreshedAt);
      const sinceAttempt = lastAttempt > 0 ? state.now - lastAttempt : Infinity;
      // Exponential backoff after failed or empty refreshes prevents one broken
      // pane from monopolizing every tick.
      const failures = Math.max(0, c.failureCount ?? 0);
      if (failures > 0) {
        const backoff = Math.min(
          BackgroundRefreshPlanner.MAX_BACKOFF_MS,
          minInterval * 2 ** Math.min(4, failures - 1),
        );
        if (sinceAttempt < backoff) continue;
      }
      const unvisited = c.lastRefreshedAt <= 0;
      const neverAttempted = unvisited && lastAttempt <= 0;
      const age = unvisited
        ? Math.max(0, state.now - (c.firstEligibleAt ?? 0))
        : Math.max(0, state.now - c.lastRefreshedAt);
      const hasNewActivity =
        c.lastActivityAt > c.lastRefreshedAt &&
        state.now - c.lastActivityAt >=
          BackgroundRefreshPlanner.ACTIVITY_DEBOUNCE_MS &&
        sinceAttempt >= activityCooldown;
      const stale =
        (unvisited || age >= minInterval) && sinceAttempt >= minInterval;
      if (c.cached && !hasNewActivity && !stale) continue;
      // On slow/low-bandwidth links, only refresh already-cached panes when
      // they actually had new activity (or are visible splits).
      if (slow && c.cached && !hasNewActivity && !c.visible) continue;

      let priority = 0;
      if (c.visible) priority += 400;
      else if (c.adjacent) priority += 200;
      if (!c.cached) priority += 100;
      if (neverAttempted) priority += 150;
      if (hasNewActivity) priority += 50;
      // Fairness aging prevents adjacent/split/recently-refreshed panes from
      // starving older or never-refreshed panes.
      if (unvisited) {
        const unvisitedBonus =
          c.firstEligibleAt !== undefined
            ? Math.min(750, Math.floor(age / 10_000) * 50)
            : 250;
        priority += unvisitedBonus;
      } else if (age > minInterval) {
        priority += Math.min(
          450,
          Math.floor((age - minInterval) / 10_000) * 50,
        );
      }
      // Penalize panes that already failed/returned empty so a cluster of
      // empty/failing siblings cannot starve never-attempted distant panes.
      if (failures > 0) {
        priority -= Math.min(500, failures * 150);
      }
      scored.push({
        key: c.key,
        priority,
        unvisited,
        neverAttempted,
        lastAttempt,
        lastRefreshedAt: c.lastRefreshedAt,
        failures,
        recency: Math.max(c.lastUsedAt, c.lastActivityAt),
      });
    }

    scored.sort(
      (a, b) =>
        b.priority - a.priority ||
        Number(b.neverAttempted) - Number(a.neverAttempted) ||
        a.lastAttempt - b.lastAttempt ||
        a.lastRefreshedAt - b.lastRefreshedAt ||
        b.recency - a.recency,
    );
    const pickBestNeverAttempted = () => scored.find((s) => s.neverAttempted);
    const effectiveLastAttempt = (s: Scored) =>
      s.lastAttempt + Math.min(300_000, s.failures * 60_000);
    const pickStalest = () => {
      let stalest: Scored | undefined;
      let stalestEff = Infinity;
      for (const s of scored) {
        const eff = effectiveLastAttempt(s);
        if (
          !stalest ||
          eff < stalestEff ||
          (eff === stalestEff &&
            (s.lastAttempt < stalest.lastAttempt ||
              (s.lastAttempt === stalest.lastAttempt &&
                s.lastRefreshedAt < stalest.lastRefreshedAt)))
        ) {
          stalest = s;
          stalestEff = eff;
        }
      }
      return stalest;
    };
    if (slots >= 2) {
      const picked = scored.slice(0, slots);
      const bestNever = pickBestNeverAttempted();
      if (bestNever && !picked.some((p) => p.neverAttempted)) {
        picked[slots - 1] = bestNever;
        this.singleSlotNonUnvisitedStreak = 0;
        this.fairnessStreak = 0;
      } else {
        const pickedKeys = new Set(picked.map((p) => p.key));
        const stalest = pickStalest();
        if (stalest && pickedKeys.has(stalest.key)) {
          this.fairnessStreak = 0;
        } else if (stalest && this.fairnessStreak >= 1) {
          picked[slots - 1] = stalest;
          this.fairnessStreak = 0;
        } else {
          this.fairnessStreak++;
        }
      }
      return picked.map((item) => item.key);
    }
    const first = scored[0];
    if (!first) return [];
    const bestNever = pickBestNeverAttempted();
    // Always prioritize truly never-attempted panes over previously-attempted
    // empty/failing siblings when rotating single-slot refreshes.
    if (first.neverAttempted) {
      this.singleSlotNonUnvisitedStreak = 0;
      this.fairnessStreak = 0;
      return [first.key];
    }
    if (bestNever) {
      if (this.singleSlotNonUnvisitedStreak >= 2 || first.unvisited) {
        this.singleSlotNonUnvisitedStreak = 0;
        this.fairnessStreak = 0;
        return [bestNever.key];
      }
      this.singleSlotNonUnvisitedStreak++;
      this.fairnessStreak++;
      return [first.key];
    }
    // Periodically yield one slot to the stalest eligible candidate (penalizing
    // repeatedly failing/empty panes so they cannot starve healthy distant panes).
    const stalest = pickStalest();
    if (stalest && stalest.key !== first.key && this.fairnessStreak >= 2) {
      this.fairnessStreak = 0;
      this.singleSlotNonUnvisitedStreak = 0;
      return [stalest.key];
    }
    if (stalest && stalest.key === first.key) {
      this.fairnessStreak = 0;
    } else {
      this.fairnessStreak++;
    }
    this.singleSlotNonUnvisitedStreak++;
    return [first.key];
  }
}
