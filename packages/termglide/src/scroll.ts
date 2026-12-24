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

/**
 * The row Claude Code floats "Jump to bottom" over while it is scrolled up, or
 * -1. The label stays where it is and hides part of the text it lies on, so the
 * row is pinned chrome and never a row of the transcript. A digest gives it
 * `FLOATING_ROW` for a hash: the band of `detectBandShift` then ends above it.
 */
export function floatingRow(rows: readonly string[]): number {
  for (let row = rows.length - 1; row >= 0; row--)
    if (/ Jump to bottom \([^()]+\)(?: \u2193| |$)/.test(rows[row]!))
      return row;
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
  }: { preferredSign?: number; expectedShift?: number } = {},
): BandShift | null {
  const rows = prevHashes.length;
  if (
    rows < 8 ||
    currHashes.length !== rows ||
    prevNonBlank.length !== rows ||
    currNonBlank.length !== rows
  )
    return null;
  let regionBottom = rows - 1;
  while (
    regionBottom >= 0 &&
    currHashes[regionBottom] === prevHashes[regionBottom]
  )
    regionBottom--;
  if (regionBottom < 0) return null;
  let regionTop = 0;
  while (currHashes[regionTop] === prevHashes[regionTop]) regionTop++;
  // A blank line that sits still is no evidence of pinned chrome: paragraph
  // gaps land on the band's edge rows in both frames of many scrolls. Only
  // non-blank rows pin, so the band keeps the same bounds tick after tick.
  const blank = (r: number) => !currNonBlank[r] && !prevNonBlank[r];
  while (regionTop > 0 && blank(regionTop - 1)) regionTop--;
  while (regionBottom < rows - 1 && blank(regionBottom + 1)) regionBottom++;
  const height = regionBottom - regionTop + 1;
  if (height < TUI_MIN_REGION_ROWS) return null;

  const limit = height - TUI_MIN_REGION_ROWS;
  const sign = Math.sign(preferredSign);
  let best: { shift: number; score: number } | null = null;
  for (let k = 1; k <= limit; k++) {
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
  const distinct = new Set<number>();
  for (let r = first; r <= last; r++) {
    const p = r + (shift < 0 ? -k : k);
    const same = currHashes[r] === prevHashes[p];
    if (same) totalMatches++;
    if (!currNonBlank[r] && !prevNonBlank[p]) continue;
    nonBlankOverlap++;
    if (same && currNonBlank[r] && prevNonBlank[p]) {
      nonBlankMatches++;
      if (distinct.size < 2) distinct.add(currHashes[r]!);
    }
  }
  // Repeated identical rows (a box border) alone never make a scroll.
  if (
    nonBlankMatches < TUI_MIN_NON_BLANK_MATCHES ||
    distinct.size < 2 ||
    nonBlankMatches < nonBlankOverlap * TUI_MIN_NON_BLANK_RATIO ||
    totalMatches < overlap * TUI_MIN_TOTAL_RATIO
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
 */
export function locateScreen(
  text: BandDigest,
  screen: BandDigest,
  near = 0,
): number | null {
  const rows = screen.hashes.length;
  let best: { at: number; score: number } | null = null;
  const places = new Map<number, number[]>();
  for (let i = 0; i < text.hashes.length; i++)
    if (text.nonBlank[i]) {
      const list = places.get(text.hashes[i]!);
      if (list) list.push(i);
      else places.set(text.hashes[i]!, [i]);
    }
  // Rows that occur once in the text say where the screen could be.
  const votes = new Set<number>();
  for (let r = 0; r < rows; r++) {
    const list = screen.nonBlank[r] && places.get(screen.hashes[r]!);
    if (list && list.length <= 3) for (const i of list) votes.add(i - r);
  }
  for (const at of votes) {
    let ink = 0;
    let same = 0;
    for (let r = Math.max(0, -at); r < rows; r++) {
      const i = at + r;
      if (i >= text.hashes.length) break;
      if (!screen.nonBlank[r] && !text.nonBlank[i]) continue;
      ink++;
      if (screen.hashes[r] === text.hashes[i]) same++;
    }
    if (same < TUI_MIN_REGION_ROWS || same < ink * 0.8) continue;
    if (
      !best ||
      same > best.score ||
      (same === best.score && Math.abs(at - near) < Math.abs(best.at - near))
    )
      best = { at, score: same };
  }
  return best && best.at;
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
class WheelMotion implements Motion {
  private readonly a: number;
  private readonly b: number;
  private static readonly rate = 60;
  constructor(
    from: number,
    private readonly speed: number,
    private readonly start: number,
    readonly destination: number,
  ) {
    this.a = from - destination;
    this.b = speed + WheelMotion.rate * this.a;
  }
  private time(now: number) {
    const t = Math.max(0, now - this.start) / 1000;
    // Check both terms so crossing the target at speed doesn't stop the curve.
    return (Math.abs(this.a) + Math.abs(this.b) * t) *
      Math.exp(-WheelMotion.rate * t) <
      0.007 && t >= 0.1
      ? null
      : t;
  }
  position(now: number) {
    const t = this.time(now);
    return t === null
      ? this.destination
      : this.destination +
          (this.a + this.b * t) * Math.exp(-WheelMotion.rate * t);
  }
  velocity(now: number) {
    const t = this.time(now);
    return t === null
      ? 0
      : (this.speed - WheelMotion.rate * this.b * t) *
          Math.exp(-WheelMotion.rate * t);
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
  /**
   * Rows to remember on each side of the app's screen, for a host that carries
   * them over to the next gesture. It then also reads further ahead.
   */
  keep?: number;
}

/** Rows a gesture left around the screen, for the next one on the same screen. */
export interface KeptRows<Row> {
  above: readonly Row[];
  below: readonly Row[];
}

/** Surplus rows are returned once the gesture has been still this long. */
const REST_MS = 300;
/** Rows an app may gain or lose by itself while it scrolls. */
const PINNED_ROWS = 2;

/** Positive travel reveals older rows. Redraws only supply rows under the gesture. */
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
  /** How much of a row may still show past the app's end. */
  private lead: number;
  private motion: Motion | null = null;
  private dragging = true;
  private height: number;
  private readonly rowHeight: number;
  private readonly scale: number;
  private latency: number;
  private lastWanted = 0;
  private lastFrame: number;
  private lastMove: number;
  private dragSpeed = 0;
  private direction = 0;
  private extreme = 0;
  private blocked = 0;
  private flights: { rows: number; sent: number }[] = [];
  private receivedRows = false;
  private lastProgress = 0;
  private lastSent = 0;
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
    keep = 0,
    above = [],
    below = [],
  }: ScrollOptions & Partial<KeptRows<Row>>) {
    this.keep = keep;
    this.#above = [...above];
    this.#below = [...below];
    this.#end = end;
    this.lead = end ? 0 : 1;
    this.height = Math.max(1, height);
    this.rowHeight = rowHeight;
    this.scale = scale;
    this.#rowsPerWheel = rowsPerWheel;
    this.latency = Math.min(1000, Math.max(0, roundTripMs ?? 60));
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
  /** The height of the app's scrolling rows. */
  get rows() {
    return this.height;
  }
  get rowsPerWheel() {
    return this.#rowsPerWheel;
  }
  get offset() {
    return this.shown - this.drawn;
  }
  get inFlight() {
    return this.flights.length > 0 || this.requested !== this.drawn;
  }
  get active() {
    return this.dragging || !!this.motion || this.inFlight || this.offset !== 0;
  }
  get velocity() {
    return (
      this.motion?.velocity(Math.max(this.lastFrame, this.lastMove)) ??
      (this.dragging ? this.dragSpeed : 0)
    );
  }
  get preferredSign() {
    const first = this.flights[0];
    if (!first) return -Math.sign(this.burstWheels) || 0;
    const sign = Math.sign(first.rows);
    return this.flights.some((f) => Math.sign(f.rows) !== sign) ? 0 : -sign;
  }
  private get epsilon() {
    return 0.5 / Math.max(1, this.scale * this.rowHeight);
  }

  touch(now: number) {
    this.motion = null;
    this.#wanted = this.lastWanted = this.extreme = this.shown;
    this.dragging = true;
    this.direction = this.blocked = this.dragSpeed = 0;
    this.lastMove = now;
  }

  /** Whether the app may yet draw more the way it was asked to scroll. */
  private receives(now: number, waited: number) {
    return this.requested === this.drawn
      ? !this.end
      : !this.end && now - waited < this.latency * 2 + 50;
  }

  /**
   * Turning round where the app has stopped answering, at the end of its
   * content, starts from what is there and not from what was asked for.
   */
  private turn(sign: number) {
    if (this.end !== -sign) return;
    this.#end = 0;
    this.lead = 1;
    if (this.requested === this.drawn) return;
    this.#requested = this.drawn;
    this.finishBurst();
    this.motion = null;
    this.#wanted = this.lastWanted = this.extreme = this.shown;
  }

  drag(rows: number, now: number) {
    if (!Number.isFinite(rows) || !rows) return;
    const sign = Math.sign(rows);
    this.turn(sign);
    if (sign === this.blocked) return;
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
      // One sample says little about speed. Events may also come in bunches.
      this.dragSpeed = (rows * 1000) / Math.max(33, dt);
    } else {
      if ((this.wanted - this.extreme) * this.direction > 0)
        this.extreme = this.wanted;
      this.dragSpeed += (speed - this.dragSpeed) * (1 - Math.exp(-dt / 50));
    }
    this.lastMove = now;
  }

  release(velocity: number, now: number) {
    this.dragging = false;
    if (this.blocked) return;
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
  }

  nudge(rows: number, now: number) {
    if (!Number.isFinite(rows) || !rows) return;
    this.turn(Math.sign(rows));
    const curve = this.motion;
    const from = curve?.position(now) ?? this.wanted;
    const goal =
      (curve instanceof WheelMotion ? curve.destination : from) + rows;
    this.dragging = false;
    this.blocked = 0;
    this.direction = Math.sign(rows);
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
    if (!rows || !this.inFlight) return;
    if (height !== this.height) {
      this.#above = [];
      this.#below = [];
      this.height = height;
    }
    // Rows already seen, on both sides of the app's screen, as one text: a
    // scroll back over them needs no answer from the app.
    const keep = this.keep || height;
    if (rows > 0) {
      this.#above.splice(Math.max(0, this.above.length - rows));
      this.#below = [...exited, ...this.below].slice(
        0,
        this.keep || height - this.above.length,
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
    this.lead = 1;
    this.receivedRows = true;
    this.lastProgress = now;
    const sign = Math.sign(rows);
    let left = Math.abs(rows);
    while (left > 0) {
      const index = this.flights.findIndex((f) => Math.sign(f.rows) === sign);
      if (index < 0) break;
      // Earlier opposite reports cancelled part of a coalesced reversal.
      for (const earlier of this.flights.splice(0, index))
        left -= earlier.rows * sign;
      const flight = this.flights[0];
      const count = Math.min(left, Math.abs(flight.rows));
      this.latency +=
        (Math.min(1000, Math.max(0, now - flight.sent)) - this.latency) * 0.15;
      flight.rows -= sign * count;
      left -= count;
      if (!flight.rows) this.flights.shift();
    }
  }

  /** The app covered its last rows with a label: they are below its band now. */
  cover(rows: readonly Row[]) {
    this.#below = [...rows, ...this.below];
    this.height = Math.max(1, this.height - rows.length);
  }

  lostOverlap(now: number) {
    const curve = this.motion;
    this.#drawn = this.requested;
    this.#shown = this.lastWanted = this.#wanted = this.extreme = this.drawn;
    this.#above = [];
    this.#below = [];
    this.finishBurst();
    if (curve) this.retarget(curve, now);
  }

  private retarget(curve: Motion | null, now: number) {
    if (curve instanceof WheelMotion) {
      this.motion = new WheelMotion(
        this.wanted,
        curve.velocity(now),
        now,
        snap(curve.destination, this.rowsPerWheel, this.requested),
      );
    } else this.release(curve?.velocity(now) ?? 0, now);
  }

  private finishBurst() {
    this.flights = [];
    this.burstWheels = 0;
    this.burstOrigin = this.drawn;
    this.mixed = false;
  }
  private get surplus() {
    return (
      !this.mixed &&
      (this.drawn - this.requested) * Math.sign(this.burstWheels) > 0
    );
  }
  /** Takes the app's own position as the one asked for. */
  private accept(now: number) {
    this.#requested = this.drawn;
    if (this.dragging) return;
    this.#wanted = this.motion?.position(now) ?? this.wanted;
    this.retarget(this.motion, now);
  }

  private reconcile(now: number) {
    if (!this.burstWheels && !this.mixed) return;
    // Measure only complete, one-way bursts after both wire and screen quiet down.
    if (
      now - this.lastSent >= this.latency * 1.5 + 25 &&
      now - this.lastProgress >= 35
    ) {
      if (this.surplus) {
        const step = (this.drawn - this.burstOrigin) / this.burstWheels;
        if (Number.isInteger(step) && step >= 1 && step <= 6) {
          this.#rowsPerWheel = step;
          this.accept(now);
        }
      }
      // Every wheel was answered, yet the app is a row off: Claude Code pins
      // a question above its transcript, which takes a row or gives it back.
      if (
        this.requested !== this.drawn &&
        (!this.flights.length ||
          (Math.abs(this.requested - this.drawn) <= PINNED_ROWS &&
            this.receivedRows &&
            now - this.lastSent >= this.latency * 2 + 50))
      )
        this.accept(now);
      if (this.requested === this.drawn) {
        this.finishBurst();
        return;
      }
    }
    if (
      !this.inFlight ||
      now - this.lastProgress < Math.max(700, this.latency * 2 + 100)
    )
      return;
    this.blocked = Math.sign(this.requested - this.drawn);
    this.#requested = this.drawn;
    this.#rowsPerWheel = 1;
    this.finishBurst();
    this.#wanted = this.lastWanted = this.shown;
    this.motion = new ScrollMomentum({
      from: this.shown,
      velocity: 0,
      now,
      rowHeight: this.rowHeight,
      scale: this.scale,
      target: this.drawn,
    });
  }

  private goal(now: number, interval: number) {
    const goal = this.target(now, interval);
    // Rows asked for ahead stay until the gesture has really ended: a slow
    // or paused scroll would otherwise send them back and ask again.
    const sign =
      this.direction ||
      Math.sign((this.motion?.destination ?? this.requested) - this.wanted);
    return now - this.lastMove < REST_MS &&
      sign * (this.requested - this.wanted) > 0 &&
      sign * (goal - this.requested) < 0
      ? this.requested
      : goal;
  }

  /**
   * Rows to have ready beyond the top while scrolling into older ones. The
   * speed alone asks for too few when a flick follows a slow start. What a
   * gesture leaves unused goes back, but stays in `above` for the next.
   */
  private readAhead(needed: number) {
    if (!this.keep) return Math.min(this.height / 3, needed);
    const known = this.drawn + this.above.length - this.wanted;
    const kept = this.end > 0 || known >= this.height ? 0 : this.height / 2;
    return Math.min(this.height * 0.6, Math.max(needed, kept));
  }

  private target(now: number, interval: number) {
    const margin = this.height / 3;
    const horizon = this.latency + interval;
    if (this.motion) {
      const remaining = this.motion.destination - this.wanted;
      const travel =
        Math.abs(this.motion.position(now + horizon) - this.wanted) + 1;
      if (remaining > 0 && this.keep)
        return this.wanted + this.readAhead(travel);
      return (
        this.wanted +
        Math.sign(remaining) * Math.min(margin, travel, Math.abs(remaining))
      );
    }
    if (!this.dragging || now - this.lastMove >= 120 || !this.direction)
      return this.wanted;
    const sign = this.direction;
    const needed = (Math.max(0, this.dragSpeed * sign) * horizon) / 1000 + 1;
    const ahead = sign > 0 ? this.readAhead(needed) : Math.min(margin, needed);
    return sign * Math.max(sign * this.requested, sign * this.wanted + ahead);
  }

  /** One display tick returns the signed wheel count to send. */
  frame(now: number) {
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
    // Only previous lag decays. New travel passes through 1:1.
    const next =
      this.wanted + (this.shown - this.lastWanted) * Math.exp(-dt / 50);
    // Part of a row may lead the app while it can still answer. Past its first
    // or last row there is none, and the picture would have to come back.
    const waited = Math.max(this.lastProgress, this.flights[0]?.sent ?? 0);
    if (this.receives(now, waited)) this.lead = 1;
    else {
      const end = Math.sign(this.requested - this.drawn) || this.end;
      if (end !== this.end) {
        this.#end = end;
        this.lead = Math.max(1, (this.shown - this.drawn) * end);
      }
      this.lead *= Math.exp(-dt / 50);
      if (this.lead < this.epsilon) {
        this.lead = 0;
        // Rows remembered past the end are not there any more.
        if (end > 0) this.#above = [];
        else this.#below = [];
      }
    }
    const lower =
      this.drawn - (this.end < 0 ? this.lead : Math.max(1, this.below.length));
    const upper =
      this.drawn + (this.end > 0 ? this.lead : Math.max(1, this.above.length));
    let position =
      Math.abs(next - this.wanted) < this.epsilon ? this.wanted : next;
    if (this.wanted !== this.lastWanted)
      position =
        this.wanted > this.lastWanted
          ? Math.max(this.shown, position)
          : Math.min(this.shown, position);
    this.#shown = Math.min(upper, Math.max(lower, position));
    this.lastWanted = this.wanted;

    const goal = this.goal(now, Math.min(1000 / 30, dt));
    const step = this.rowsPerWheel;
    let wheels = (snap(goal, step, this.requested) - this.requested) / step;
    const cold = !this.receivedRows && !this.mixed && step === 1;
    // More at once could leave two screens without rows in common.
    const limit = cold
      ? Math.max(1, Math.floor(this.height / 4))
      : this.height - (this.keep ? TUI_MIN_REGION_ROWS + 2 : 0);
    const available = Math.floor(
      Math.max(0, limit - (this.requested - this.drawn) * Math.sign(wheels)) /
        step,
    );
    wheels = Math.sign(wheels) * Math.min(Math.abs(wheels), available);
    // Rows asked for ahead go back only once drawn. At the end of its content
    // an app ignores wheels that way but obeys every one that takes them back.
    const correcting =
      Math.sign(wheels) !== this.direction &&
      (this.requested - this.drawn) * wheels < 0;
    if (!wheels || this.surplus || this.blocked || correcting) return 0;
    if (!this.inFlight) this.lastProgress = now;
    if (this.burstWheels * wheels < 0) this.mixed = true;
    this.burstWheels += wheels;
    this.lastSent = now;
    const rows = wheels * step;
    this.#requested += rows;
    this.flights.push({ rows, sent: now });
    return wheels;
  }
}
