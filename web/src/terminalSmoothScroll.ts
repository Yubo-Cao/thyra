import type { TerminalHistoryViewport } from "./terminalHistorySelection";

/**
 * Frame-rate-independent sub-pixel smooth scrolling for scrollback panes, a
 * port of the Windows client's SmoothScrollEngine. Positive offsets move the
 * screen DOWN (toward older history, revealing rows above the viewport);
 * negative offsets move it UP (revealing rows below). Herdr only scrolls in
 * whole lines: the engine sends those as soon as they accumulate, keeps the
 * fractional rest as a resting offset, and absorbs each server shift into the
 * offset on the frame that draws it, so the screen never jumps.
 *
 * A precision touchpad already carries the OS's own momentum, so the screen
 * follows it 1:1 with no second filter. A mouse wheel glides at the speed its
 * notches arrive, so a steady roll scrolls at a steady speed instead of
 * lurching on every notch, and it slows into the last notch without passing it.
 */

export const SNAP_TAU_MS = 36;
export const DECAY_TAU_MS = 65;
export const RECONCILE_TIMEOUT_MS = 300;

/** Allow for the return trip and a coalesced screen update. A stalled link
 * must eventually release the speculative offset even if no frame arrives. */
export function scrollReconcileTimeout(samples: readonly number[]) {
  let ms = RECONCILE_TIMEOUT_MS;
  for (let i = Math.max(0, samples.length - 3); i < samples.length; i++) {
    if (Number.isFinite(samples[i])) ms = Math.max(ms, samples[i] * 2 + 100);
  }
  return Math.min(ms, 2000);
}

export const SNAP_EPSILON_PX = 0.2;
export const MIN_DT_MS = 1;
export const MAX_DT_MS = 50;
/** A precision gesture keeps its 1:1 gain this long after its last event. */
export const PRECISION_STICKY_MS = 500;

const LINE_STEP_EPSILON = 1e-6;
const MAX_CLAMP_LINES = 1_000_000;
/** Smallest pixel delta a stepped wheel notch reports (Windows: 100, 120). */
const WHEEL_NOTCH_MIN_PX = 80;
/** Mouse wheel pixels per line: about three lines per 100px notch. */
const WHEEL_MIN_PIXELS_PER_LINE = 24;
const WHEEL_CELL_FACTOR = 1.5;

/**
 * The cadence-locked glide shared by the wheel and full-screen app scrolls.
 * Notches (or app redraws) `CADENCE_MIN_MS`-`CADENCE_MAX_MS` apart form one
 * stream: it cruises at their arrival rate, nudged by how far behind it is.
 */
const CADENCE_MIN_MS = 12;
const CADENCE_MAX_MS = 260;
const CADENCE_ALPHA = 0.35;
/** A stream ends once no notch came for this many average intervals. */
const CADENCE_STOP_FACTOR = 1.45;
/** How fast the glide's speed follows its desired speed. */
const GLIDE_VELOCITY_TAU_MS = 18;
/** An isolated notch eases out over about this time constant. */
const GLIDE_SINGLE_TAU_MS = 55;
/** A stream that stopped eases into its last notch over this. */
const GLIDE_STOP_TAU_MS = 48;
/**
 * A cruise never runs faster than it could stop in this share of a notch
 * interval, so the last notch is never reached at full speed.
 */
const GLIDE_BRAKE_INTERVALS = 0.35;
const GLIDE_MIN_SPEED_PX_PER_MS = 0.06;
/** Glide steps split frames into slices no longer than a 240 Hz frame. */
const GLIDE_SUBSTEP_MS = 1000 / 240;
const WHEEL_DEFAULT_INTERVAL_MS = 95;
const WHEEL_MIN_INTERVAL_MS = 30;
const WHEEL_MAX_INTERVAL_MS = 180;
const WHEEL_START_SPEED_FACTOR = 0.65;

const DOM_DELTA_PIXEL = 0;
const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;

export type WheelLines = {
  /** Positive scrolls up into history, negative toward the live bottom. */
  lines: number;
  precision: boolean;
};

/**
 * Converts a wheel event to fractional lines (positive = up into history).
 * A precision touchpad (any pixel delta that is not a stepped notch) follows
 * the finger 1:1 in pixels; a mouse wheel notch scrolls about three lines.
 * Stepped wheels report line or page deltas, or exact multiples of 100 or
 * 120 pixels; once a gesture reads as precision it stays so for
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
  // Classify the original screen delta. CSS scaling must not turn a 50px
  // finger movement into a 100px wheel notch. Accelerated wheel events
  // within a burst need not be exact multiples of the first notch.
  const stepped =
    isWheelNotch(deltaY) ||
    (recentNotch && Math.abs(deltaY) >= WHEEL_NOTCH_MIN_PX);
  const precision =
    deltaMode === DOM_DELTA_PIXEL && (recentPrecision || !stepped);
  const pixelsPerLine = precision
    ? cell * followScale
    : Math.max(WHEEL_MIN_PIXELS_PER_LINE, cell * WHEEL_CELL_FACTOR);
  // One event never scrolls more than a screen, however fast the flick.
  const lines = Math.min(viewport, Math.abs(deltaY) / pixelsPerLine);
  return { lines: -Math.sign(deltaY) * lines, precision };
}

function isWheelNotch(deltaY: number) {
  const size = Math.abs(deltaY);
  return (
    size >= WHEEL_NOTCH_MIN_PX &&
    Number.isInteger(size) &&
    (size % 100 === 0 || size % 120 === 0)
  );
}

// Combine high-frequency events into one rate sample. Resetting the clock
// for every 8ms event would never reach the minimum sampling interval.
class ScrollCadence {
  private start = Number.NEGATIVE_INFINITY;
  private distance = 0;

  sample(now: number, pixels: number, restart: boolean) {
    const elapsed = now - this.start;
    if (restart || elapsed > CADENCE_MAX_MS || elapsed < 0) {
      this.start = now;
      this.distance = 0;
      return null;
    }
    this.distance += pixels;
    if (elapsed < CADENCE_MIN_MS) return undefined;
    const rate = this.distance / elapsed;
    this.start = now;
    this.distance = 0;
    return { elapsed, rate };
  }
}

/** Folds one interval sample into an average, seeding it from the first. */
function blendCadence(average: number, sample: number) {
  return average === 0 ? sample : average + (sample - average) * CADENCE_ALPHA;
}

type GlideStream = {
  /** Whether the scrolls keep coming (one landed within the stop window). */
  live: boolean;
  /** Whether a stream ran and has stopped; else the scroll was isolated. */
  stopped: boolean;
  ratePxPerMs: number;
  intervalMs: number;
  minBufferPx: number;
};

/**
 * A cadence-locked glide's next speed (px/ms) with `remainingPx` left, after
 * `dt` ms at `speed`. A live stream cruises at its arrival rate, nudged by
 * how far behind it is; a stream that stopped eases into its target without
 * speeding up; an isolated scroll eases out. The speed follows that target
 * smoothly, and never exceeds the speed it could stop from in time, so the
 * glide never reaches its target still moving.
 */
function nextGlideSpeed(
  speed: number,
  remainingPx: number,
  dt: number,
  stream: GlideStream,
  startFactor: number,
) {
  const brakeMs = stream.live
    ? GLIDE_BRAKE_INTERVALS * stream.intervalMs
    : stream.stopped
      ? GLIDE_STOP_TAU_MS
      : GLIDE_SINGLE_TAU_MS;
  const cap = Math.max(GLIDE_MIN_SPEED_PX_PER_MS, remainingPx / brakeMs);
  let desired = cap;
  if (stream.live) {
    const expected = Math.max(
      stream.minBufferPx,
      stream.ratePxPerMs * stream.intervalMs,
    );
    const ratio = clamp(remainingPx / expected, 0.7, 2);
    desired = stream.ratePxPerMs * (0.85 + 0.15 * ratio);
  } else if (stream.stopped) {
    desired = Math.min(Math.max(speed, GLIDE_MIN_SPEED_PX_PER_MS), cap);
  }
  const next =
    speed === 0
      ? desired * startFactor
      : speed + (desired - speed) * (1 - Math.exp(-dt / GLIDE_VELOCITY_TAU_MS));
  return Math.min(next, cap);
}

/** Splits `dt` into equal glide slices of at most `GLIDE_SUBSTEP_MS`. */
function glideSlices(dt: number) {
  const count = Math.max(1, Math.ceil(dt / GLIDE_SUBSTEP_MS - 1e-9));
  return { count, sliceMs: dt / count };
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

export class WebSmoothScrollEngine {
  private visualOffset = 0;
  private targetOffset = 0;
  private pendingLines = 0;
  private unreconciledLines = 0;
  // A reversal can cancel a request before its first frame arrives. The
  // bridge may send both legs separately, or just their net movement.
  private beforeReversal = 0;
  private reversalDeadline = 0;
  private sinceLastWheelMs = 0;
  /**
   * How the visual offset follows its target: glued to it (a precision
   * touchpad), gliding at the wheel's cadence, or easing over `easeTauMs`
   * (a boundary, a dropped line, a snap).
   */
  private motion: "track" | "wheel" | "ease" = "wheel";
  private easeTauMs = DECAY_TAU_MS;
  private animating = false;
  private lastPrecisionAt = Number.NEGATIVE_INFINITY;
  private wheelSpeedPxPerMs = 0;
  private wheelArrivalRatePxPerMs = 0;
  private wheelAvgIntervalMs = WHEEL_DEFAULT_INTERVAL_MS;
  private lastWheelAtMs = Number.NEGATIVE_INFINITY;
  private lastWheelSign = 0;
  private hasWheelStream = false;
  private sinceWheelNotchMs = 0;

  private readonly cadence = new ScrollCadence();
  private timeoutMs = RECONCILE_TIMEOUT_MS;

  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly timeout: () => number = () => RECONCILE_TIMEOUT_MS,
  ) {}

  get visualOffsetPx(): number {
    return this.visualOffset;
  }

  get targetOffsetPx(): number {
    return this.targetOffset;
  }

  get isAnimating(): boolean {
    return this.animating;
  }

  /** Precision input moves the screen directly, including during a fling. */
  get tracking(): boolean {
    return this.motion === "track";
  }

  get pendingServerLines(): number {
    return this.pendingLines;
  }

  get unreconciledServerLines(): number {
    return this.unreconciledLines;
  }

  /** Whether the screen shows, or is heading to, a non-zero offset. */
  get isShifted(): boolean {
    return (
      this.animating ||
      Math.abs(this.visualOffset) >= 0.05 ||
      Math.abs(this.targetOffset) >= 0.05
    );
  }

  /**
   * Takes a browser wheel event; returns the signed whole lines to send now
   * (positive = up into history), keeping the fractional remainder.
   */
  onWheel(
    deltaY: number,
    deltaMode: number,
    cellHeightPx: number,
    rows: number,
    linesAboveViewport = Number.MAX_SAFE_INTEGER,
    linesBelowViewport = Number.MAX_SAFE_INTEGER,
    touch = false,
    followScale = 1,
  ): number {
    const at = this.now();
    const { lines, precision } = wheelDeltaToLines(
      deltaY,
      deltaMode,
      cellHeightPx,
      rows,
      touch || at - this.lastPrecisionAt <= PRECISION_STICKY_MS,
      at - this.lastWheelAtMs <= WHEEL_MAX_INTERVAL_MS &&
        this.lastWheelSign === -Math.sign(deltaY),
      followScale,
    );
    if (precision) this.lastPrecisionAt = at;
    return this.onWheelLines(
      lines,
      precision,
      cellHeightPx,
      linesAboveViewport,
      linesBelowViewport,
    );
  }

  /** OnWheelDelta, given lines (positive = up) instead of a Win32 delta. */
  onWheelLines(
    deltaLines: number,
    precision: boolean,
    cellHeightPx: number,
    linesAboveViewport = Number.MAX_SAFE_INTEGER,
    linesBelowViewport = Number.MAX_SAFE_INTEGER,
  ): number {
    if (
      deltaLines === 0 ||
      !Number.isFinite(deltaLines) ||
      !Number.isFinite(cellHeightPx) ||
      cellHeightPx <= 0
    )
      return 0;
    const above = Math.max(0, Math.floor(linesAboveViewport));
    const below = Math.max(0, Math.floor(linesBelowViewport));
    const deltaPx = deltaLines * cellHeightPx;
    const maxUpPx =
      above >= MAX_CLAMP_LINES
        ? Number.POSITIVE_INFINITY
        : above * cellHeightPx;
    const maxDownPx =
      below >= MAX_CLAMP_LINES
        ? Number.POSITIVE_INFINITY
        : below * cellHeightPx;

    this.sinceLastWheelMs = 0;
    this.timeoutMs = this.timeout();

    const clampedStart = clamp(this.targetOffset, -maxDownPx, maxUpPx);
    const clampedEnd = clamp(clampedStart + deltaPx, -maxDownPx, maxUpPx);
    const appliedPx = clampedEnd - clampedStart;
    const appliedLines = appliedPx / cellHeightPx;
    this.targetOffset = clampedEnd === 0 ? 0 : clampedEnd;
    this.pendingLines += appliedLines;
    if (precision) this.trackPrecision();
    else this.noteWheelNotch(Math.sign(deltaLines), Math.abs(appliedPx));

    // Clamp against where the already dispatched requests will land. At
    // the live bottom a quick reversal must be able to undo an upward drag
    // before the bridge has shown the first line above it.
    const pending = this.unreconciledLines;
    const linesToSend = clamp(
      Math.sign(this.pendingLines) *
        Math.floor(Math.abs(this.pendingLines) + LINE_STEP_EPSILON),
      -Math.max(0, below + pending),
      Math.max(0, above - pending),
    );
    this.pendingLines -= linesToSend;
    if (Math.abs(this.pendingLines) < LINE_STEP_EPSILON) this.pendingLines = 0;
    if (pending * linesToSend < 0) {
      const at = this.now();
      if (
        at >= this.reversalDeadline ||
        this.beforeReversal * pending <= 0 ||
        Math.abs(pending) > Math.abs(this.beforeReversal)
      ) {
        this.beforeReversal = pending;
        this.reversalDeadline = at + this.timeoutMs;
      }
    }

    this.unreconciledLines += linesToSend;
    // Further motion can catch up to and pass the pre-reversal target.
    if (
      this.beforeReversal * this.unreconciledLines > 0 &&
      Math.abs(this.unreconciledLines) >= Math.abs(this.beforeReversal)
    )
      this.beforeReversal = 0;
    this.animating = this.needsAnimation(
      cellHeightPx,
      above === 0,
      below === 0,
    );
    return linesToSend === 0 ? 0 : linesToSend;
  }

  /** Absorbs any server shift (positive = server scrolled up) with no jump. */
  onServerShift(deltaRows: number, cellHeightPx: number): void {
    if (deltaRows === 0 || !Number.isFinite(cellHeightPx) || cellHeightPx <= 0)
      return;
    this.applyServerShift(deltaRows, cellHeightPx);
  }

  /**
   * Absorbs a server shift only while this engine has lines in flight in the
   * same direction, so live output or a jump to the bottom introduces no offset
   * and can never cause opposite-sign runaway drift.
   */
  tryReconcileServerShift(deltaRows: number, cellHeightPx: number): boolean {
    if (deltaRows === 0 || !Number.isFinite(cellHeightPx) || cellHeightPx <= 0)
      return false;
    const intermediate =
      this.beforeReversal * deltaRows > 0 && this.now() < this.reversalDeadline;
    const expected = intermediate
      ? this.beforeReversal
      : this.unreconciledLines;
    if (deltaRows * expected <= 0) return false;
    const maxExpected = Math.max(64, Math.abs(expected) * 2);
    if (Math.abs(deltaRows) > maxExpected) return false;
    const applied =
      Math.sign(deltaRows) * Math.min(Math.abs(deltaRows), Math.abs(expected));
    this.applyServerShift(applied, cellHeightPx);
    return true;
  }

  /**
   * Advances the interpolation by `dtMs` (clamped to 1-50 ms). Holds sub-line
   * resting offsets; after the link-adjusted timeout without a wheel or server
   * shift, drops whole lines the server never applied.
   */
  step(
    dtMs: number,
    cellHeightPx: number,
    atTopBoundary = false,
    atBottomBoundary = false,
  ): number {
    if (
      !Number.isFinite(dtMs) ||
      dtMs <= 0 ||
      !Number.isFinite(cellHeightPx) ||
      cellHeightPx <= 0
    )
      return this.visualOffset;
    const dt = clamp(dtMs, MIN_DT_MS, MAX_DT_MS);
    this.sinceLastWheelMs += dt;

    if (
      (this.targetOffset > 0 && atTopBoundary) ||
      (this.targetOffset < 0 && atBottomBoundary)
    ) {
      this.targetOffset = 0;
      this.pendingLines = 0;
      this.unreconciledLines = 0;
      this.beforeReversal = 0;
      this.easeTo(DECAY_TAU_MS);
    } else if (
      Math.abs(this.targetOffset) >= cellHeightPx - LINE_STEP_EPSILON &&
      this.sinceLastWheelMs >= this.timeoutMs
    ) {
      const lines = this.targetOffset / cellHeightPx;
      const wholeLines =
        lines >= 0
          ? Math.floor(lines + LINE_STEP_EPSILON)
          : Math.ceil(lines - LINE_STEP_EPSILON);
      let remainderPx = this.targetOffset - wholeLines * cellHeightPx;
      if (
        (remainderPx > 0 && atTopBoundary) ||
        (remainderPx < 0 && atBottomBoundary) ||
        Math.abs(remainderPx) < SNAP_EPSILON_PX
      )
        remainderPx = 0;
      this.targetOffset = remainderPx;
      this.pendingLines = remainderPx / cellHeightPx;
      this.unreconciledLines = 0;
      this.beforeReversal = 0;
      this.easeTo(DECAY_TAU_MS);
    }

    const diff = this.targetOffset - this.visualOffset;
    if (Math.abs(diff) < SNAP_EPSILON_PX || this.motion === "track") {
      this.visualOffset = this.targetOffset;
      this.wheelSpeedPxPerMs = 0;
      this.sinceWheelNotchMs += dt;
    } else if (this.motion === "wheel") {
      this.glideWheel(dt, cellHeightPx);
    } else {
      const alpha = 1 - Math.exp(-dt / this.easeTauMs);
      this.visualOffset += diff * alpha;
      if (Math.abs(this.targetOffset - this.visualOffset) < SNAP_EPSILON_PX)
        this.visualOffset = this.targetOffset;
      this.sinceWheelNotchMs += dt;
    }

    this.animating = this.needsAnimation(
      cellHeightPx,
      atTopBoundary,
      atBottomBoundary,
    );
    return this.visualOffset;
  }

  snapToZero(animate = true): void {
    this.beforeReversal = 0;
    this.targetOffset = 0;
    this.pendingLines = 0;
    this.unreconciledLines = 0;
    this.sinceLastWheelMs = 0;
    this.easeTo(SNAP_TAU_MS);
    if (!animate || Math.abs(this.visualOffset) < SNAP_EPSILON_PX) {
      this.visualOffset = 0;
      this.animating = false;
    } else {
      this.animating = true;
    }
  }

  reset(): void {
    this.beforeReversal = 0;
    this.visualOffset = 0;
    this.targetOffset = 0;
    this.pendingLines = 0;
    this.unreconciledLines = 0;
    this.sinceLastWheelMs = 0;
    this.motion = "wheel";
    this.easeTauMs = DECAY_TAU_MS;
    this.animating = false;
    this.lastPrecisionAt = Number.NEGATIVE_INFINITY;
    this.endWheelStream();
    this.lastWheelAtMs = Number.NEGATIVE_INFINITY;
    this.sinceWheelNotchMs = 0;
  }

  /** A precision touchpad already glides: the screen follows it 1:1. */
  private trackPrecision() {
    this.motion = "track";
    this.visualOffset = this.targetOffset;
    this.endWheelStream();
    this.lastWheelAtMs = Number.NEGATIVE_INFINITY;
  }

  /** Times a wheel notch that moved the target `appliedPx` toward `sign`. */
  private noteWheelNotch(sign: number, appliedPx: number) {
    const at = this.now();
    if (this.motion !== "wheel" || sign !== this.lastWheelSign) {
      // A reversal (or a wheel after a touchpad) starts from rest.
      this.endWheelStream();
      this.lastWheelAtMs = Number.NEGATIVE_INFINITY;
    }
    this.motion = "wheel";
    this.lastWheelSign = sign;
    const sample = this.cadence.sample(
      at,
      appliedPx,
      !Number.isFinite(this.lastWheelAtMs),
    );
    if (sample) {
      this.wheelAvgIntervalMs = clamp(
        this.wheelAvgIntervalMs +
          (sample.elapsed - this.wheelAvgIntervalMs) * CADENCE_ALPHA,
        WHEEL_MIN_INTERVAL_MS,
        WHEEL_MAX_INTERVAL_MS,
      );
      this.wheelArrivalRatePxPerMs = blendCadence(
        this.wheelArrivalRatePxPerMs,
        sample.rate,
      );
      this.hasWheelStream = this.wheelArrivalRatePxPerMs > 0;
    } else if (sample === null) {
      this.hasWheelStream = false;
      this.wheelArrivalRatePxPerMs = 0;
    }
    this.lastWheelAtMs = at;
    this.sinceWheelNotchMs = 0;
  }

  private endWheelStream() {
    this.wheelSpeedPxPerMs = 0;
    this.hasWheelStream = false;
    this.wheelArrivalRatePxPerMs = 0;
    this.wheelAvgIntervalMs = WHEEL_DEFAULT_INTERVAL_MS;
    this.lastWheelSign = 0;
  }

  private easeTo(tauMs: number) {
    this.motion = "ease";
    this.easeTauMs = tauMs;
    this.wheelSpeedPxPerMs = 0;
  }

  /** Glides toward the target at the wheel's cadence, never passing it. */
  private glideWheel(dt: number, cellHeightPx: number) {
    const { count, sliceMs } = glideSlices(dt);
    for (let slice = 0; slice < count; slice++) {
      this.sinceWheelNotchMs += sliceMs;
      const diff = this.targetOffset - this.visualOffset;
      const remaining = Math.abs(diff);
      if (remaining < SNAP_EPSILON_PX) {
        this.sinceWheelNotchMs += (count - slice - 1) * sliceMs;
        break;
      }
      const live =
        this.hasWheelStream &&
        this.sinceWheelNotchMs <= this.wheelAvgIntervalMs * CADENCE_STOP_FACTOR;
      this.wheelSpeedPxPerMs = nextGlideSpeed(
        this.wheelSpeedPxPerMs,
        remaining,
        sliceMs,
        {
          live,
          stopped: this.hasWheelStream && !live,
          ratePxPerMs: this.wheelArrivalRatePxPerMs,
          intervalMs: this.wheelAvgIntervalMs,
          minBufferPx: cellHeightPx,
        },
        WHEEL_START_SPEED_FACTOR,
      );
      this.visualOffset +=
        Math.sign(diff) * Math.min(remaining, this.wheelSpeedPxPerMs * sliceMs);
    }
    if (Math.abs(this.targetOffset - this.visualOffset) < SNAP_EPSILON_PX) {
      this.visualOffset = this.targetOffset;
      this.wheelSpeedPxPerMs = 0;
    }
  }

  private applyServerShift(deltaRows: number, cellHeightPx: number) {
    const shiftPx = deltaRows * cellHeightPx;
    this.visualOffset -= shiftPx;
    this.targetOffset -= shiftPx;
    this.unreconciledLines -= deltaRows;
    this.beforeReversal =
      this.unreconciledLines && this.beforeReversal * deltaRows > 0
        ? this.beforeReversal - deltaRows
        : 0;
    this.sinceLastWheelMs = 0;
    if (
      Math.abs(this.targetOffset) < SNAP_EPSILON_PX &&
      Math.abs(this.pendingLines) < LINE_STEP_EPSILON
    )
      this.targetOffset = 0;
    if (Math.abs(this.targetOffset - this.visualOffset) < SNAP_EPSILON_PX)
      this.visualOffset = this.targetOffset;
    this.animating = this.needsAnimation(cellHeightPx, false, false);
  }

  private needsAnimation(
    cellHeightPx: number,
    atTopBoundary: boolean,
    atBottomBoundary: boolean,
  ): boolean {
    if (Math.abs(this.targetOffset - this.visualOffset) >= SNAP_EPSILON_PX)
      return true;
    if (
      (this.targetOffset > 0 && atTopBoundary) ||
      (this.targetOffset < 0 && atBottomBoundary)
    )
      return true;
    return (
      cellHeightPx > 0 &&
      Math.abs(this.targetOffset) >= cellHeightPx - LINE_STEP_EPSILON
    );
  }
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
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

/**
 * One scroll of a full-screen app's own scrolling band (Claude Code's
 * transcript), between rows of pinned chrome (its prompt box and footer).
 */
export type TuiScrollRegionShift = {
  /** Inclusive first scrolling row. */
  regionTop: number;
  /** Inclusive last scrolling row. */
  regionBottom: number;
  /**
   * Signed row delta in viewport coordinates, the reverse of
   * `detectTerminalScrollShift`: negative scrolled up into older history
   * (the band's lines moved down, new lines entered at `regionTop`), positive
   * scrolled toward newer content (lines moved up, entering at the bottom).
   */
  shiftLines: number;
};

const TUI_MIN_REGION_ROWS = 6;
const TUI_MAX_SHIFT = 18;
const TUI_MIN_NON_BLANK_MATCHES = 3;
const TUI_MIN_NON_BLANK_RATIO = 0.55;
const TUI_MIN_TOTAL_RATIO = 0.5;

/**
 * Finds a whole-line scroll inside the band of rows that changed between two
 * frames, while the rows above and below it (pinned chrome) stayed put. A
 * non-zero `preferredSign` (the wheel's direction: -1 up, +1 down) only
 * accepts shifts that way, so streaming output never reads as the scroll.
 */
export function detectTuiScrollRegionShift(
  prevHashes: ArrayLike<number>,
  currHashes: ArrayLike<number>,
  prevNonBlank: ArrayLike<number>,
  currNonBlank: ArrayLike<number>,
  preferredSign = 0,
): TuiScrollRegionShift | null {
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

  const limit = Math.min(TUI_MAX_SHIFT, Math.floor(height / 2));
  const sign = Math.sign(preferredSign);
  let best: { shift: number; nonBlank: number } | null = null;
  for (let k = 1; k <= limit; k++) {
    for (const shift of [-k, k]) {
      if (sign !== 0 && Math.sign(shift) !== sign) continue;
      const nonBlank = scoreRegionShift(
        prevHashes,
        currHashes,
        prevNonBlank,
        currNonBlank,
        regionTop,
        regionBottom,
        shift,
      );
      // Ascending |shift|: a tie keeps the smaller one.
      if (nonBlank > (best?.nonBlank ?? 0)) best = { shift, nonBlank };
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
  while (
    regionTop + k <= regionBottom &&
    !moved(regionTop) &&
    !(up && blank(regionTop))
  )
    regionTop++;
  while (
    regionBottom - k >= regionTop &&
    !moved(regionBottom - k) &&
    !(!up && blank(regionBottom))
  )
    regionBottom--;
  if (
    regionBottom - regionTop + 1 < TUI_MIN_REGION_ROWS ||
    regionTop + k > regionBottom
  )
    return null;
  return { regionTop, regionBottom, shiftLines: best.shift };
}

/** Non-blank rows `shift` explains, or 0 when the match is not convincing. */
function scoreRegionShift(
  prevHashes: ArrayLike<number>,
  currHashes: ArrayLike<number>,
  prevNonBlank: ArrayLike<number>,
  currNonBlank: ArrayLike<number>,
  regionTop: number,
  regionBottom: number,
  shift: number,
): number {
  const k = Math.abs(shift);
  // Scrolled up, curr[r] shows prev[r - k]; scrolled down, prev[r + k].
  const first = shift < 0 ? regionTop + k : regionTop;
  const last = shift < 0 ? regionBottom : regionBottom - k;
  const overlap = last - first + 1;
  if (overlap <= 0) return 0;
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
    return 0;
  return nonBlankMatches;
}

export const TUI_SNAP_EPSILON_PX = 0.35;
const TUI_MAX_GLIDE_LINES = 12;
const TUI_DEFAULT_INTERVAL_MS = 80;
const TUI_MIN_INTERVAL_MS = 24;
const TUI_MAX_INTERVAL_MS = 180;
const TUI_MIN_RATE_PX_PER_MS = 0.12;
const TUI_MAX_RATE_PX_PER_MS = 8;
const TUI_MIN_BUFFER_PX = 18;
const TUI_START_SPEED_FACTOR = 0.7;
/** How far a continuing scroll's band edges may move and still glide on. */
export const TUI_BAND_SLACK_ROWS = 2;

/**
 * Glides a full-screen app's scrolled band to its new rows. The band is
 * drawn shifted by `offsetPx` (positive moves it down), starting where the
 * previous frame showed its lines and gliding to 0; `exitingRows` are the
 * lines the scroll pushed out, drawn just above the band (positive offset)
 * or just below it (negative), top to bottom, so it never shows a gap.
 * Scrolls that keep coming glide at the speed they arrive, so the band moves
 * steadily between the app's jumps instead of lurching at each one.
 */
export class TuiRegionSmoothScroll<Row = unknown> {
  regionTop = 0;
  regionBottom = -1;
  offsetPx = 0;
  active = false;
  lastTimeMs = 0;
  exitingRows: Row[] = [];
  private speedPxPerMs = 0;
  private arrivalRatePxPerMs = 0;
  private avgIntervalMs = TUI_DEFAULT_INTERVAL_MS;
  private hasStream = false;
  private lastShiftAtMs = Number.NEGATIVE_INFINITY;
  private readonly cadence = new ScrollCadence();

  /**
   * The band `shift` glides: while a same-way glide goes on, its established
   * band, so an edge row that matched by chance in one frame never restarts
   * it. Exited rows are taken at these bounds.
   */
  bandFor(shift: TuiScrollRegionShift): TuiScrollRegionShift {
    const continues =
      this.active &&
      Math.sign(this.offsetPx) === Math.sign(shift.shiftLines) &&
      Math.abs(this.regionTop - shift.regionTop) <= TUI_BAND_SLACK_ROWS &&
      Math.abs(this.regionBottom - shift.regionBottom) <= TUI_BAND_SLACK_ROWS;
    return continues
      ? {
          regionTop: this.regionTop,
          regionBottom: this.regionBottom,
          shiftLines: shift.shiftLines,
        }
      : shift;
  }

  /**
   * Absorbs a scroll the app just drew: `exitedRows` are the previous
   * frame's rows that left the band `bandFor(shift)`, top to bottom.
   */
  onServerShift(
    detected: TuiScrollRegionShift,
    cellHeightPx: number,
    exitedRows: readonly Row[],
    nowMs = performance.now(),
  ): void {
    const shift = this.bandFor(detected);
    const k = Math.abs(shift.shiftLines);
    const height = shift.regionBottom - shift.regionTop + 1;
    if (
      k === 0 ||
      height <= 0 ||
      !Number.isFinite(cellHeightPx) ||
      cellHeightPx <= 0
    )
      return;
    const continues = shift !== detected;
    if (continues) {
      // Glide up to this frame first, so the scroll never pauses for it.
      const elapsed = nowMs - this.lastTimeMs;
      if (Number.isFinite(elapsed) && elapsed > 0)
        this.glide(this.lastTimeMs, Math.min(elapsed, MAX_DT_MS));
    } else {
      this.offsetPx = 0;
      this.exitingRows = [];
      this.speedPxPerMs = 0;
    }
    const sample = this.cadence.sample(nowMs, k * cellHeightPx, !continues);
    if (sample === null) {
      this.hasStream = false;
      this.arrivalRatePxPerMs = 0;
      this.avgIntervalMs = TUI_DEFAULT_INTERVAL_MS;
    } else if (sample) {
      this.avgIntervalMs = clamp(
        this.avgIntervalMs +
          (sample.elapsed - this.avgIntervalMs) * CADENCE_ALPHA,
        TUI_MIN_INTERVAL_MS,
        TUI_MAX_INTERVAL_MS,
      );
      this.arrivalRatePxPerMs = clamp(
        blendCadence(this.arrivalRatePxPerMs, sample.rate),
        TUI_MIN_RATE_PX_PER_MS,
        TUI_MAX_RATE_PX_PER_MS,
      );
      this.hasStream = true;
    }
    this.lastShiftAtMs = nowMs;
    this.regionTop = shift.regionTop;
    this.regionBottom = shift.regionBottom;
    const maxPx = Math.min(height, TUI_MAX_GLIDE_LINES) * cellHeightPx;
    this.offsetPx = clamp(
      this.offsetPx + shift.shiftLines * cellHeightPx,
      -maxPx,
      maxPx,
    );
    // Lines that left earlier lie farther out than the ones leaving now.
    this.exitingRows =
      shift.shiftLines > 0
        ? [...this.exitingRows, ...exitedRows]
        : [...exitedRows, ...this.exitingRows];
    const keep = Math.ceil(Math.abs(this.offsetPx) / cellHeightPx);
    if (this.exitingRows.length > keep)
      this.exitingRows =
        shift.shiftLines > 0
          ? this.exitingRows.slice(this.exitingRows.length - keep)
          : this.exitingRows.slice(0, keep);
    this.lastTimeMs = nowMs;
    this.active = this.offsetPx !== 0;
    if (!this.active) this.reset();
  }

  /** Glides the offset toward 0; returns whether the glide goes on. */
  tick(nowMs = performance.now()): boolean {
    if (!this.active) return false;
    const elapsed = nowMs - this.lastTimeMs;
    const from = this.lastTimeMs;
    this.lastTimeMs = nowMs;
    const dt = clamp(
      Number.isFinite(elapsed) ? elapsed : 0,
      MIN_DT_MS,
      MAX_DT_MS,
    );
    this.glide(from, dt);
    if (Math.abs(this.offsetPx) < TUI_SNAP_EPSILON_PX) {
      this.reset();
      return false;
    }
    return true;
  }

  reset(): void {
    this.regionTop = 0;
    this.regionBottom = -1;
    this.offsetPx = 0;
    this.active = false;
    this.exitingRows = [];
    this.speedPxPerMs = 0;
    this.arrivalRatePxPerMs = 0;
    this.avgIntervalMs = TUI_DEFAULT_INTERVAL_MS;
    this.hasStream = false;
    this.lastShiftAtMs = Number.NEGATIVE_INFINITY;
  }

  /** Moves the offset `dt` ms from `fromMs` toward 0, never past it. */
  private glide(fromMs: number, dt: number) {
    const { count, sliceMs } = glideSlices(dt);
    for (let slice = 1; slice <= count; slice++) {
      const remaining = Math.abs(this.offsetPx);
      if (remaining < TUI_SNAP_EPSILON_PX) return;
      const sinceShift = fromMs + slice * sliceMs - this.lastShiftAtMs;
      const live =
        this.hasStream &&
        sinceShift <= this.avgIntervalMs * CADENCE_STOP_FACTOR;
      this.speedPxPerMs = nextGlideSpeed(
        this.speedPxPerMs,
        remaining,
        sliceMs,
        {
          live,
          stopped: this.hasStream && !live,
          ratePxPerMs: this.arrivalRatePxPerMs,
          intervalMs: this.avgIntervalMs,
          minBufferPx: TUI_MIN_BUFFER_PX,
        },
        TUI_START_SPEED_FACTOR,
      );
      this.offsetPx -=
        Math.sign(this.offsetPx) *
        Math.min(remaining, this.speedPxPerMs * sliceMs);
    }
  }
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

/**
 * Drives a step function once per display frame while it reports more work,
 * timing each step from the frame timestamps. Idle costs nothing: no frame
 * is requested until `start()`.
 */
export function createSmoothScrollLoop(
  tick: (dtMs: number, now: number) => boolean,
  schedule: (callback: (now: number) => void) => number = (callback) =>
    requestAnimationFrame(callback),
  unschedule: (handle: number) => void = (handle) =>
    cancelAnimationFrame(handle),
) {
  let handle: number | null = null;
  let last: number | null = null;
  const frame = (now: number) => {
    handle = null;
    const dt = last === null ? 1000 / 120 : now - last;
    last = now;
    if (tick(dt, now)) handle = schedule(frame);
    else last = null;
  };
  return {
    get running() {
      return handle !== null;
    },
    start() {
      if (handle === null) handle = schedule(frame);
    },
    stop() {
      if (handle !== null) unschedule(handle);
      handle = null;
      last = null;
    },
  };
}
