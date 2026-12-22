import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ConnectionClient } from "./api";
import {
  createTerminalSmoothScroll,
  type TerminalRefs,
} from "./components/terminal/terminalSession";
import type { RenderState, TerminalEngine } from "./terminalEngine";
import type { TerminalPresentationFrame } from "./terminalEndpointPresentation";
import {
  createSmoothScrollLoop,
  DECAY_TAU_MS,
  detectScrollShiftFromHashes,
  detectTerminalScrollShift,
  detectTuiScrollRegionShift,
  isMousePressReport,
  isMouseReport,
  isMouseWheelReport,
  MAX_DT_MS,
  MIN_DT_MS,
  PRECISION_STICKY_MS,
  RECONCILE_TIMEOUT_MS,
  scrollReconcileTimeout,
  SNAP_EPSILON_PX,
  SNAP_TAU_MS,
  snapScrollOffsetToDevicePixel,
  TUI_SNAP_EPSILON_PX,
  TuiRegionSmoothScroll,
  WebSmoothScrollEngine,
  wheelDeltaToLines,
} from "./terminalSmoothScroll";

const CELL = 20;

/** Steps the engine at `hz` for `ms`, returning every visual offset. */
function run(
  engine: WebSmoothScrollEngine,
  ms: number,
  hz = 120,
  atTop = false,
  atBottom = false,
) {
  const dt = 1000 / hz;
  const offsets: number[] = [];
  for (let t = 0; t < ms - 1e-9; t += dt)
    offsets.push(engine.step(dt, CELL, atTop, atBottom));
  return offsets;
}

describe("WebSmoothScrollEngine constants", () => {
  test("match the tuned engine", () => {
    expect(SNAP_TAU_MS).toBe(36);
    expect(DECAY_TAU_MS).toBe(65);
    expect(RECONCILE_TIMEOUT_MS).toBe(300);
    expect(PRECISION_STICKY_MS).toBe(500);
    expect(SNAP_EPSILON_PX).toBe(0.2);
    expect(MIN_DT_MS).toBe(1);
    expect(MAX_DT_MS).toBe(50);
  });
});

describe("half-line resting", () => {
  test("a half-line trackpad drag rests at the half line with no work left", () => {
    const engine = new WebSmoothScrollEngine(() => 0);
    // 10px of finger travel at 20px cells: half a line up, nothing to send.
    expect(engine.onWheel(-10, 0, CELL, 30)).toBe(0);
    expect(engine.targetOffsetPx).toBeCloseTo(10);
    expect(engine.pendingServerLines).toBeCloseTo(0.5);
    run(engine, 200);
    expect(engine.visualOffsetPx).toBe(10);
    expect(engine.isAnimating).toBe(false);
    // Idle frames (if any arrive) hold it exactly.
    run(engine, 2000);
    expect(engine.visualOffsetPx).toBe(10);
    expect(engine.unreconciledServerLines).toBe(0);
  });

  test("sends whole lines as they accumulate and keeps the remainder", () => {
    const engine = new WebSmoothScrollEngine(() => 0);
    expect(engine.onWheel(-14, 0, CELL, 30)).toBe(0);
    expect(engine.onWheel(-14, 0, CELL, 30)).toBe(1);
    expect(engine.pendingServerLines).toBeCloseTo(0.4);
    expect(engine.unreconciledServerLines).toBe(1);
    expect(engine.onWheel(14, 0, CELL, 30)).toBe(0);
    expect(engine.pendingServerLines).toBeCloseTo(-0.3);
    expect(engine.onWheel(14, 0, CELL, 30)).toBe(-1);
    expect(engine.unreconciledServerLines).toBe(0);
    expect(engine.pendingServerLines).toBeCloseTo(0);
  });

  test("a precision drag follows at once, a wheel notch glides", () => {
    const precision = new WebSmoothScrollEngine(() => 0);
    const wheel = new WebSmoothScrollEngine(() => 0);
    precision.onWheelLines(0.5, true, CELL);
    wheel.onWheelLines(0.5, false, CELL);
    expect(precision.visualOffsetPx).toBe(10);
    expect(wheel.visualOffsetPx).toBe(0);
    run(precision, 16);
    run(wheel, 16);
    expect(precision.visualOffsetPx).toBe(10);
    expect(wheel.visualOffsetPx).toBeGreaterThan(0);
    expect(wheel.visualOffsetPx).toBeLessThan(10);
  });
});

describe("frame-rate independence", () => {
  test("60, 120, 144 and 240 Hz trace the same curve", () => {
    const at = (hz: number, ms: number) => {
      const engine = new WebSmoothScrollEngine(() => 0);
      engine.onWheelLines(0.75, false, CELL);
      run(engine, ms, hz);
      return engine.visualOffsetPx;
    };
    // Durations every rate divides into whole frames.
    const cases: [number, number[]][] = [
      [50, [120]],
      [100, [60, 120]],
      [125, [120, 144]],
    ];
    for (const [ms, rates] of cases) {
      const reference = at(240, ms);
      expect(reference).toBeGreaterThan(0);
      expect(reference).toBeLessThan(15);
      for (const hz of rates)
        expect(Math.abs(at(hz, ms) - reference)).toBeLessThan(0.05);
    }
  });

  test("clamps long frame gaps to 50ms and ignores empty ones", () => {
    const engine = new WebSmoothScrollEngine(() => 0);
    engine.onWheelLines(0.75, false, CELL);
    engine.step(1000, CELL);
    const once = engine.visualOffsetPx;
    const reference = new WebSmoothScrollEngine(() => 0);
    reference.onWheelLines(0.75, false, CELL);
    reference.step(50, CELL);
    expect(once).toBeCloseTo(reference.visualOffsetPx, 10);
    expect(engine.step(0, CELL)).toBe(once);
    expect(engine.step(Number.NaN, CELL)).toBe(once);
  });
});

describe("server reconciliation", () => {
  test("waits for a high latency reply without bouncing back, but still times out", () => {
    const timeout = () => scrollReconcileTimeout([25, 360, 280]);
    expect(timeout()).toBe(820);
    expect(scrollReconcileTimeout([360, 25, 12, 22])).toBe(300);
    expect(scrollReconcileTimeout([Infinity, 9000])).toBe(2000);
    const engine = new WebSmoothScrollEngine(() => 0, timeout);
    engine.onWheelLines(3, true, CELL);
    run(engine, 520);
    expect(engine.visualOffsetPx).toBe(3 * CELL);
    expect(engine.tryReconcileServerShift(3, CELL)).toBe(true);
    expect(engine.visualOffsetPx).toBe(0);
    engine.onWheelLines(3, true, CELL);
    run(engine, 1500);
    expect(engine.visualOffsetPx).toBe(0);
    expect(engine.unreconciledServerLines).toBe(0);
  });

  test("a delayed reversal still absorbs the two legs of a cancelled scroll", () => {
    let now = 0;
    const engine = new WebSmoothScrollEngine(
      () => now,
      () => 820,
    );
    engine.onWheelLines(3, true, CELL, 100, 0);
    engine.onWheelLines(-3, true, CELL, 100, 0);
    now = 440;
    expect(engine.tryReconcileServerShift(3, CELL)).toBe(true);
    expect(engine.tryReconcileServerShift(-3, CELL)).toBe(true);
    expect(engine.visualOffsetPx).toBe(0);
  });

  test("a reversal at the live bottom can overtake its upward drag", () => {
    let time = 0;
    const engine = new WebSmoothScrollEngine(() => time);
    expect(engine.onWheelLines(3, true, CELL, 100, 0)).toBe(3);
    expect(engine.onWheelLines(-3, true, CELL, 100, 0)).toBe(-3);
    expect(engine.unreconciledServerLines).toBe(0);
    expect(engine.visualOffsetPx).toBe(0);
    // If the bridge emits both frames, neither should move the visible text.
    expect(engine.tryReconcileServerShift(3, CELL)).toBe(true);
    expect(engine.visualOffsetPx).toBe(-3 * CELL);
    expect(engine.tryReconcileServerShift(-3, CELL)).toBe(true);
    expect(engine.visualOffsetPx).toBe(0);
    // A cancelled pair that never came must not absorb unrelated output.
    expect(engine.onWheelLines(-2, true, CELL, 0, 100)).toBe(-2);
    expect(engine.onWheelLines(2, true, CELL, 0, 100)).toBe(2);
    time += RECONCILE_TIMEOUT_MS + 1;
    expect(engine.tryReconcileServerShift(-2, CELL)).toBe(false);
  });

  test("a coalesced reversal absorbs only the net motion", () => {
    const engine = new WebSmoothScrollEngine(() => 0);
    expect(engine.onWheelLines(4, true, CELL, 100, 0)).toBe(4);
    expect(engine.onWheelLines(-2, true, CELL, 100, 0)).toBe(-2);
    expect(engine.tryReconcileServerShift(2, CELL)).toBe(true);
    expect(engine.visualOffsetPx).toBe(0);
    expect(engine.tryReconcileServerShift(2, CELL)).toBe(false);
    // Continue past the first request before the coalesced frame arrives.
    engine.onWheelLines(2, true, CELL, 100, 0);
    engine.onWheelLines(-1, true, CELL, 100, 0);
    engine.onWheelLines(4, true, CELL, 100, 0);
    expect(engine.tryReconcileServerShift(5, CELL)).toBe(true);
    expect(engine.visualOffsetPx).toBe(0);
  });

  test("absorbs the server's whole-line shift with zero visual jump", () => {
    const engine = new WebSmoothScrollEngine(() => 0);
    expect(engine.onWheelLines(1.5, false, CELL)).toBe(1);
    run(engine, 24);
    // Where absolute line 100 shows with the viewport top at 110.
    const lineY = (top: number) => (100 - top) * CELL + engine.visualOffsetPx;
    const before = lineY(110);
    expect(engine.tryReconcileServerShift(1, CELL)).toBe(true);
    expect(lineY(109)).toBeCloseTo(before, 10);
    expect(engine.targetOffsetPx).toBeCloseTo(10);
    expect(engine.unreconciledServerLines).toBe(0);
    run(engine, 400);
    expect(engine.visualOffsetPx).toBe(10);
    expect(engine.isAnimating).toBe(false);
  });

  test("ignores shifts it did not ask for (live output, jumps)", () => {
    const engine = new WebSmoothScrollEngine(() => 0);
    engine.onWheelLines(0.5, true, CELL);
    run(engine, 200);
    expect(engine.tryReconcileServerShift(-1, CELL)).toBe(false);
    expect(engine.visualOffsetPx).toBe(10);
    engine.onWheelLines(1, false, CELL);
    expect(engine.unreconciledServerLines).toBe(1);
    expect(engine.tryReconcileServerShift(500, CELL)).toBe(false);
    expect(engine.tryReconcileServerShift(0, CELL)).toBe(false);
  });

  test("never bounces back or inverts its target on a fast fling", () => {
    for (const lag of [0, 2, 5, 12]) {
      const engine = new WebSmoothScrollEngine(() => 0);
      const inFlight: number[] = [];
      let top = 1000;
      // Where absolute line 990 shows: it may only ever move down.
      let lastY = (990 - top) * CELL;
      let minTarget = Number.POSITIVE_INFINITY;
      for (let frame = 0; frame < 300; frame++) {
        inFlight.push(frame < 91 ? engine.onWheelLines(0.9, false, CELL) : 0);
        // The server answers `lag` frames late, sometimes in one burst.
        if (frame % 3 === 0 && inFlight.length > lag) {
          const applied = inFlight.splice(0, inFlight.length - lag);
          const lines = applied.reduce((sum, value) => sum + value, 0);
          if (lines) {
            const y = (990 - top) * CELL + engine.visualOffsetPx;
            expect(engine.tryReconcileServerShift(lines, CELL)).toBe(true);
            top -= lines;
            expect((990 - top) * CELL + engine.visualOffsetPx).toBeCloseTo(
              y,
              9,
            );
          }
        }
        engine.step(1000 / 120, CELL);
        const y = (990 - top) * CELL + engine.visualOffsetPx;
        expect(y).toBeGreaterThanOrEqual(lastY - 1e-9);
        lastY = y;
        minTarget = Math.min(minTarget, engine.targetOffsetPx);
      }
      expect(minTarget).toBeGreaterThanOrEqual(0);
      // Every line went to the server; a sub-line rest remains.
      expect(top).toBe(1000 - 81);
      expect(engine.visualOffsetPx).toBeCloseTo(0.9 * CELL, 6);
      expect(engine.isAnimating).toBe(false);
    }
  });

  test("drops whole lines the server never applied after the timeout", () => {
    const engine = new WebSmoothScrollEngine(() => 0);
    expect(engine.onWheelLines(2.5, false, CELL)).toBe(2);
    run(engine, RECONCILE_TIMEOUT_MS - 20);
    expect(engine.targetOffsetPx).toBeCloseTo(50);
    expect(engine.isAnimating).toBe(true);
    run(engine, 40);
    expect(engine.targetOffsetPx).toBeCloseTo(10);
    expect(engine.pendingServerLines).toBeCloseTo(0.5);
    expect(engine.unreconciledServerLines).toBe(0);
    run(engine, 600);
    expect(engine.visualOffsetPx).toBeCloseTo(10);
    expect(engine.isAnimating).toBe(false);
  });
});

describe("boundaries", () => {
  test("clamps to the lines above and below the viewport", () => {
    const engine = new WebSmoothScrollEngine(() => 0);
    expect(engine.onWheelLines(3, false, CELL, 1, 0)).toBe(1);
    expect(engine.targetOffsetPx).toBe(CELL);
    expect(engine.onWheelLines(3, false, CELL, 1, 0)).toBe(0);
    expect(engine.targetOffsetPx).toBe(CELL);
    const bottom = new WebSmoothScrollEngine(() => 0);
    expect(bottom.onWheelLines(-2, false, CELL, 10, 0)).toBe(0);
    expect(bottom.targetOffsetPx).toBe(0);
    expect(bottom.isAnimating).toBe(false);
  });

  test("glides back to zero past the top or bottom of history", () => {
    const engine = new WebSmoothScrollEngine(() => 0);
    engine.onWheelLines(0.5, true, CELL);
    run(engine, 100, 120, true);
    expect(engine.targetOffsetPx).toBe(0);
    run(engine, 400, 120, true);
    expect(engine.visualOffsetPx).toBe(0);
    expect(engine.isAnimating).toBe(false);
    const down = new WebSmoothScrollEngine(() => 0);
    down.onWheelLines(-0.5, true, CELL);
    run(down, 500, 120, false, true);
    expect(down.visualOffsetPx).toBe(0);
  });

  test("snapToZero animates or jumps, and reset forgets everything", () => {
    const engine = new WebSmoothScrollEngine(() => 0);
    engine.onWheelLines(0.5, true, CELL);
    run(engine, 200);
    engine.snapToZero(true);
    expect(engine.isAnimating).toBe(true);
    run(engine, 400);
    expect(engine.visualOffsetPx).toBe(0);
    engine.onWheelLines(1.5, false, CELL);
    run(engine, 30);
    engine.snapToZero(false);
    expect(engine.visualOffsetPx).toBe(0);
    expect(engine.unreconciledServerLines).toBe(0);
    expect(engine.isAnimating).toBe(false);
    engine.onWheelLines(1.5, false, CELL);
    engine.reset();
    expect(engine.isShifted).toBe(false);
    expect(engine.pendingServerLines).toBe(0);
  });
});

describe("wheelDeltaToLines", () => {
  test("accelerated notches stay on the wheel curve and keep the same gain", () => {
    let now = 0;
    const engine = new WebSmoothScrollEngine(() => now);
    for (const pixels of [100, 135, 175, 200, 120]) {
      engine.onWheel(-pixels, 0, CELL, 50);
      expect(engine.tracking).toBe(false);
      now += 8;
      engine.step(8, CELL);
    }
    expect(engine.targetOffsetPx).toBeCloseTo(730 / 1.5);
    expect(engine.visualOffsetPx).toBeLessThan(engine.targetOffsetPx);
    now += 600;
    engine.onWheel(-135, 0, CELL, 50);
    expect(engine.tracking).toBe(true);
  });

  test("scaling a view changes finger travel without reclassifying the device", () => {
    expect(wheelDeltaToLines(-50, 0, CELL, 30, false, false, 0.5)).toEqual({
      lines: 5,
      precision: true,
    });
    expect(wheelDeltaToLines(-120, 0, CELL, 30, false, false, 0.75)).toEqual({
      lines: 4,
      precision: false,
    });
  });

  test("8ms and 16ms wheel bursts at the same speed glide at comparable rates", () => {
    const lag = (period: number) => {
      let now = 0;
      const engine = new WebSmoothScrollEngine(() => now);
      for (; now < 320; now += 8) {
        if (now % period === 0) engine.onWheelLines(period / 8, false, CELL);
        engine.step(8, CELL);
      }
      return engine.targetOffsetPx - engine.visualOffsetPx;
    };
    expect(Math.abs(lag(8) - lag(16))).toBeLessThan(2 * CELL);
  });

  test("a trackpad follows the finger and a notch scrolls about three lines", () => {
    expect(wheelDeltaToLines(-10, 0, 18, 30)).toEqual({
      lines: 10 / 18,
      precision: true,
    });
    const notch = wheelDeltaToLines(100, 0, 18, 30);
    expect(notch.precision).toBe(false);
    expect(notch.lines).toBeCloseTo(-100 / 27);
    expect(wheelDeltaToLines(-120, 0, 24, 30).lines).toBeCloseTo(120 / 36);
    // A fast flick inside a trackpad gesture keeps its 1:1 gain.
    expect(wheelDeltaToLines(-60, 0, 18, 30, true)).toEqual({
      lines: 60 / 18,
      precision: true,
    });
  });

  test("only stepped 100 or 120 pixel notches read as a mouse wheel", () => {
    for (const deltaY of [100, -120, 200, -240, 360, 600])
      expect(wheelDeltaToLines(deltaY, 0, 18, 30).precision).toBe(false);
    // Fast touchpad swipes, smooth wheels and scaled notches stay 1:1.
    for (const deltaY of [-45, 30, -80, 99, 100.5, -133.33, 160, 50, 60])
      expect(wheelDeltaToLines(deltaY, 0, 18, 30)).toEqual({
        lines: -deltaY / 18,
        precision: true,
      });
    // Mid-gesture, even a notch-sized delta keeps the touchpad's gain.
    expect(wheelDeltaToLines(-120, 0, 18, 30, true).precision).toBe(true);
    expect(wheelDeltaToLines(-1, 1, 18, 30, true).precision).toBe(false);
  });

  test("line and page modes, and never more than a screen per event", () => {
    expect(wheelDeltaToLines(3, 1, 18, 30).lines).toBe(-3);
    expect(wheelDeltaToLines(-1, 2, 18, 30).lines).toBe(30);
    expect(wheelDeltaToLines(-5000, 0, 18, 30).lines).toBe(30);
    expect(wheelDeltaToLines(0, 0, 18, 30).lines).toBe(0);
  });

  test("precision stays sticky through a gesture via onWheel", () => {
    let clock = 0;
    const engine = new WebSmoothScrollEngine(() => clock);
    engine.onWheel(-20, 0, CELL, 30);
    clock += 8;
    // 120px alone reads as a wheel notch; mid-gesture it stays 1:1.
    engine.onWheel(-120, 0, CELL, 30);
    expect(engine.targetOffsetPx).toBeCloseTo(140);
    expect(engine.visualOffsetPx).toBe(engine.targetOffsetPx);
    clock += PRECISION_STICKY_MS - 8;
    engine.onWheel(-120, 0, CELL, 30);
    expect(engine.targetOffsetPx).toBeCloseTo(260);
    // Once the gesture ends, a notch glides at the wheel's gain.
    clock += PRECISION_STICKY_MS + 1;
    engine.onWheel(-120, 0, CELL, 30);
    expect(engine.targetOffsetPx).toBeCloseTo(260 + (120 / 30) * CELL);
    expect(engine.visualOffsetPx).toBeCloseTo(260);
  });
});

describe("detectTerminalScrollShift", () => {
  const history = (top: number, revision = 1) => ({
    revision,
    top,
    total: 200,
    cols: 80,
    rows: 6,
  });

  test("reads the shift from Herdr's history while the revision holds", () => {
    expect(detectTerminalScrollShift(history(100), history(97), [], [])).toBe(
      3,
    );
    expect(detectTerminalScrollShift(history(97), history(100), [], [])).toBe(
      -3,
    );
    expect(
      detectTerminalScrollShift(
        history(100),
        { ...history(97), cols: 81 },
        [],
        [],
      ),
    ).toBe(0);
  });

  test("matches row hashes when the revision moved", () => {
    const prev = [11, 12, 13, 14, 15, 16];
    const up = [21, 22, 11, 12, 13, 14];
    const down = [13, 14, 15, 16, 31, 32];
    expect(
      detectTerminalScrollShift(history(100), history(90, 2), prev, up),
    ).toBe(2);
    expect(detectScrollShiftFromHashes(prev, down)).toBe(-2);
    expect(detectScrollShiftFromHashes(prev, prev)).toBe(0);
  });

  test("never matches blank or ambiguous screens", () => {
    expect(
      detectScrollShiftFromHashes([7, 7, 7, 7, 7, 7], [7, 7, 7, 7, 7, 9]),
    ).toBe(0);
    expect(
      detectScrollShiftFromHashes([1, 2, 1, 2, 1, 2], [2, 1, 2, 1, 2, 1]),
    ).toBe(0);
    expect(detectScrollShiftFromHashes([1, 2], [2, 3])).toBe(0);
  });
});

describe("detectTuiScrollRegionShift", () => {
  /** Transcript lines `from..`, as distinct row hashes. */
  const transcript = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => 1000 + from + i);
  const PROMPT = [9001, 9002, 9003, 9004, 9005, 9006, 9007];
  const detect = (prev: number[], curr: number[], sign?: number) =>
    detectTuiScrollRegionShift(
      Uint32Array.from(prev),
      Uint32Array.from(curr),
      new Uint8Array(prev.length).fill(1),
      new Uint8Array(curr.length).fill(1),
      sign,
    );

  test("finds Claude Code's transcript scrolling above its pinned prompt", () => {
    // 51 rows: 44 transcript rows over a 7-row prompt box and status bar.
    const prev = [...transcript(100, 44), ...PROMPT];
    const curr = [...transcript(97, 44), ...PROMPT];
    const expected = { regionTop: 0, regionBottom: 43, shiftLines: -3 };
    expect(detect(prev, curr, -1)).toEqual(expected);
    expect(detect(prev, curr)).toEqual(expected);
    // The wheel turned the other way: not this scroll.
    expect(detect(prev, curr, 1)).toBeNull();
  });

  test("finds a scroll down between a pinned header and footer", () => {
    const header = [7001, 7002];
    const footer = PROMPT.slice(0, 6);
    const prev = [...header, ...transcript(100, 43), ...footer];
    const curr = [...header, ...transcript(104, 43), ...footer];
    expect(detect(prev, curr, 1)).toEqual({
      regionTop: 2,
      regionBottom: 44,
      shiftLines: 4,
    });
  });

  test("trims a pinned row that changed with the scroll", () => {
    const prev = [...transcript(100, 44), ...PROMPT.slice(0, 6), 8001];
    const curr = [...transcript(97, 44), ...PROMPT.slice(0, 6), 8002];
    expect(detect(prev, curr, -1)).toEqual({
      regionTop: 0,
      regionBottom: 43,
      shiftLines: -3,
    });
  });

  test("keeps a changing status and header outside both scroll directions", () => {
    const prev = [8001, ...transcript(100, 44), 9001, ...PROMPT];
    for (const shift of [-3, 3, 15, -15]) {
      const curr = [8002, ...transcript(100 + shift, 44), 9002, ...PROMPT];
      expect(detect(prev, curr, shift)).toEqual({
        regionTop: 1,
        regionBottom: 44,
        shiftLines: shift,
      });
    }
  });

  test("never reads a spinner or streaming output as a scroll", () => {
    const prev = [...transcript(100, 44), ...PROMPT];
    // The spinner above the prompt ticked.
    const spinner = [...prev];
    spinner[43] = 5555;
    expect(detect(prev, spinner, -1)).toBeNull();
    // Output streamed into the blank rows under the transcript.
    const blank = 42;
    const before = [
      ...transcript(100, 30),
      ...Array(14).fill(blank),
      ...PROMPT,
    ];
    const after = [...transcript(100, 38), ...Array(6).fill(blank), ...PROMPT];
    const nonBlank = (hashes: number[]) =>
      Uint8Array.from(hashes, (hash) => (hash === blank ? 0 : 1));
    for (const sign of [-1, 0, 1])
      expect(
        detectTuiScrollRegionShift(
          Uint32Array.from(before),
          Uint32Array.from(after),
          nonBlank(before),
          nonBlank(after),
          sign,
        ),
      ).toBeNull();
    // A redraw that rewrote the transcript.
    const rewritten = [...transcript(500, 44), ...PROMPT];
    expect(detect(prev, rewritten)).toBeNull();
    // Output that scrolled the transcript while the wheel turned up.
    expect(detect(prev, [...transcript(101, 44), ...PROMPT], -1)).toBeNull();
  });

  test("never matches a band of blank or repeated rows", () => {
    const blank = new Uint8Array(20);
    const prev = Uint32Array.from({ length: 20 }, (_, i) => (i < 12 ? 7 : i));
    const curr = Uint32Array.from({ length: 20 }, (_, i) => (i < 12 ? 7 : i));
    curr[0] = 8;
    curr[11] = 9;
    expect(detectTuiScrollRegionShift(prev, curr, blank, blank)).toBeNull();
    const border = Uint32Array.from({ length: 20 }, (_, i) => (i < 12 ? 3 : i));
    const shifted = Uint32Array.from(border);
    shifted[0] = 4;
    shifted[11] = 5;
    const ones = new Uint8Array(20).fill(1);
    expect(detectTuiScrollRegionShift(border, shifted, ones, ones)).toBeNull();
  });

  test("blank paragraph gaps on the band's edges never pin it", () => {
    // Claude Code's transcript: a blank line after every two lines, so a
    // three-line scroll leaves every blank row where a blank row was.
    const BLANK = 42;
    const doc = (line: number) => (line % 3 === 1 ? BLANK : 1000 + line);
    const frame = (from: number) => [
      ...Array.from({ length: 44 }, (_, i) => doc(from + i)),
      ...PROMPT,
    ];
    const nonBlank = (hashes: number[]) =>
      Uint8Array.from(hashes, (hash) => (hash === BLANK ? 0 : 1));
    const scroll = (from: number, to: number, sign: number) => {
      const prev = frame(from);
      const curr = frame(to);
      return detectTuiScrollRegionShift(
        Uint32Array.from(prev),
        Uint32Array.from(curr),
        nonBlank(prev),
        nonBlank(curr),
        sign,
      );
    };
    // Row 0 blank in every frame (from % 3 === 1).
    for (let from = 100; from > 85; from -= 3)
      expect(scroll(from, from - 3, -1)).toEqual({
        regionTop: 0,
        regionBottom: 43,
        shiftLines: -3,
      });
    // Row 43, just above the prompt box's rule, blank in every frame.
    for (let from = 99; from > 84; from -= 3) {
      expect(doc(from + 43)).toBe(BLANK);
      expect(scroll(from, from - 3, -1)).toEqual({
        regionTop: 0,
        regionBottom: 43,
        shiftLines: -3,
      });
      expect(scroll(from - 3, from, 1)).toEqual({
        regionTop: 0,
        regionBottom: 43,
        shiftLines: 3,
      });
    }
  });

  test("a blank row under a pinned header joins the band, the header stays", () => {
    const BLANK = 42;
    const header = [7001, BLANK];
    const prev = [...header, ...transcript(100, 42), ...PROMPT];
    const curr = [...header, ...transcript(97, 42), ...PROMPT];
    const nonBlank = (hashes: number[]) =>
      Uint8Array.from(hashes, (hash) => (hash === BLANK ? 0 : 1));
    expect(
      detectTuiScrollRegionShift(
        Uint32Array.from(prev),
        Uint32Array.from(curr),
        nonBlank(prev),
        nonBlank(curr),
        -1,
      ),
    ).toEqual({ regionTop: 1, regionBottom: 43, shiftLines: -3 });
  });

  test("returns null at a boundary (identical frames) or for tiny screens", () => {
    const frame = [...transcript(100, 44), ...PROMPT];
    expect(detect(frame, frame, -1)).toBeNull();
    expect(detect([1, 2, 3, 4, 5, 6, 7], [9, 1, 2, 3, 4, 5, 6])).toBeNull();
    expect(detect(frame, frame.slice(1))).toBeNull();
  });
});

describe("TuiRegionSmoothScroll", () => {
  const up = { regionTop: 0, regionBottom: 43, shiftLines: -3 };
  const tick = (glide: TuiRegionSmoothScroll<string>, from: number) => {
    const offsets: number[] = [];
    for (let t = from + 1000 / 120; glide.tick(t); t += 1000 / 120)
      offsets.push(glide.offsetPx);
    offsets.push(glide.offsetPx);
    return offsets;
  };

  test("starts where the previous frame showed the band and glides to 0", () => {
    const glide = new TuiRegionSmoothScroll<string>();
    glide.onServerShift(up, CELL, ["x41", "x42", "x43"], 0);
    expect(glide.active).toBe(true);
    // Line p of the old frame now sits at row p + 3, drawn at p.
    expect(glide.offsetPx).toBe(up.shiftLines * CELL);
    expect((5 + 3) * CELL + glide.offsetPx).toBe(5 * CELL);
    expect(glide.exitingRows).toEqual(["x41", "x42", "x43"]);
    const offsets = tick(glide, 0);
    // Monotonic, never past 0, settled in well under 250ms.
    let previous = up.shiftLines * CELL;
    for (const offset of offsets) {
      expect(offset).toBeGreaterThanOrEqual(previous);
      expect(offset).toBeLessThanOrEqual(0);
      previous = offset;
    }
    expect(offsets[offsets.length - 1]).toBe(0);
    expect(offsets.length * (1000 / 120)).toBeLessThan(250);
    expect(glide.active).toBe(false);
    expect(glide.exitingRows).toEqual([]);
  });

  test("the same glide at 60, 120 and 240 Hz", () => {
    const at = (hz: number, ms: number) => {
      const glide = new TuiRegionSmoothScroll<string>();
      glide.onServerShift(up, CELL, [], 0);
      for (let t = 1000 / hz; t <= ms + 1e-9; t += 1000 / hz) glide.tick(t);
      return glide.offsetPx;
    };
    for (const ms of [50, 100]) {
      const reference = at(240, ms);
      expect(reference).toBeLessThan(-TUI_SNAP_EPSILON_PX);
      for (const hz of [60, 120])
        expect(Math.abs(at(hz, ms) - reference)).toBeLessThan(0.05);
    }
  });

  test("a scroll down starts below and keeps the leaving rows above", () => {
    const glide = new TuiRegionSmoothScroll<string>();
    glide.onServerShift(
      { regionTop: 2, regionBottom: 44, shiftLines: 4 },
      CELL,
      ["a", "b", "c", "d"],
      0,
    );
    expect(glide.offsetPx).toBe(4 * CELL);
    const offsets = tick(glide, 0);
    for (let i = 1; i < offsets.length; i++)
      expect(offsets[i]!).toBeLessThanOrEqual(offsets[i - 1]!);
    expect(Math.min(...offsets)).toBe(0);
  });

  test("compounds same-way scrolls with no jump, keeping the rows in view", () => {
    const glide = new TuiRegionSmoothScroll<string>();
    glide.onServerShift(up, CELL, ["a41", "a42", "a43"], 0);
    glide.tick(16);
    const before = glide.offsetPx;
    // Where the old exiting row "a41" (index 0) draws, below the band.
    const exitY = (index: number) => (44 + index) * CELL + glide.offsetPx;
    const a41 = exitY(0);
    glide.onServerShift({ ...up, shiftLines: -2 }, CELL, ["b42", "b43"], 16);
    expect(glide.offsetPx).toBeCloseTo(before - 2 * CELL, 9);
    expect(glide.exitingRows[0]).toBe("b42");
    const index = glide.exitingRows.indexOf("a41");
    if (index >= 0) expect(exitY(index)).toBeCloseTo(a41, 9);
    expect(glide.exitingRows.length).toBe(
      Math.ceil(Math.abs(glide.offsetPx) / CELL),
    );
    // A fling caps at 12 lines.
    for (let i = 0; i < 10; i++)
      glide.onServerShift({ ...up, shiftLines: -6 }, CELL, [], 16);
    expect(glide.offsetPx).toBe(-12 * CELL);
  });

  test("glides on through a band edge that moved a row or two", () => {
    const glide = new TuiRegionSmoothScroll<string>();
    glide.onServerShift(up, CELL, ["a41", "a42", "a43"], 0);
    glide.tick(16);
    let before = glide.offsetPx;
    // A blank row matched by chance: the band read one row shorter.
    const shorter = { regionTop: 1, regionBottom: 42, shiftLines: -3 };
    expect(glide.bandFor(shorter)).toEqual(up);
    glide.onServerShift(shorter, CELL, ["b41", "b42", "b43"], 16);
    expect(glide.offsetPx).toBeCloseTo(before - 3 * CELL, 9);
    expect(glide.regionTop).toBe(0);
    expect(glide.regionBottom).toBe(43);
    glide.tick(32);
    before = glide.offsetPx;
    glide.onServerShift(
      { regionTop: 2, regionBottom: 41, shiftLines: -1 },
      CELL,
      ["c43"],
      32,
    );
    expect(glide.offsetPx).toBeCloseTo(before - CELL, 9);
    expect(glide.regionTop).toBe(0);
    expect(glide.regionBottom).toBe(43);
    expect(glide.exitingRows[0]).toBe("c43");
    // Three rows off is another band: it starts over.
    const other = { regionTop: 3, regionBottom: 43, shiftLines: -2 };
    expect(glide.bandFor(other)).toBe(other);
    glide.onServerShift(other, CELL, ["d42", "d43"], 32);
    expect(glide.offsetPx).toBe(-2 * CELL);
    expect(glide.regionTop).toBe(3);
  });

  test("starts over on a reversal or another band, and reset clears it", () => {
    const glide = new TuiRegionSmoothScroll<string>();
    glide.onServerShift(up, CELL, ["a", "b", "c"], 0);
    glide.tick(8);
    glide.onServerShift({ ...up, shiftLines: 2 }, CELL, ["d", "e"], 8);
    expect(glide.offsetPx).toBe(2 * CELL);
    expect(glide.exitingRows).toEqual(["d", "e"]);
    glide.onServerShift(
      { ...up, regionBottom: 40, shiftLines: 1 },
      CELL,
      ["f"],
      8,
    );
    expect(glide.offsetPx).toBe(CELL);
    expect(glide.regionBottom).toBe(40);
    glide.reset();
    expect(glide.active).toBe(false);
    expect(glide.offsetPx).toBe(0);
    expect(glide.exitingRows).toEqual([]);
    expect(glide.tick(100)).toBe(false);
  });
});

describe("glide physics", () => {
  const FRAME = 1000 / 120;
  const ripple = (speeds: number[]) =>
    Math.max(...speeds) / Math.min(...speeds);

  /**
   * Claude Code scrolling its transcript `lines` rows every `periodMs`, ten
   * times, drawn at 120 Hz. Each frame's content speed (px/ms) is where a
   * transcript line draws: its row moved by the shifts, plus the offset.
   */
  function claudeStream(cell: number, lines: number, periodMs: number) {
    const glide = new TuiRegionSmoothScroll<string>();
    const band = { regionTop: 0, regionBottom: 43, shiftLines: -lines };
    const shifts = Array.from({ length: 10 }, (_, i) => i * periodMs);
    const frames: { at: number; speed: number; offset: number }[] = [];
    let rows = 0;
    let next = 0;
    let lastY = 0;
    for (let frame = 1; frame < 240; frame++) {
      const at = frame * FRAME;
      while (next < shifts.length && shifts[next]! <= at) {
        glide.onServerShift(band, cell, [], shifts[next]!);
        rows += lines;
        next++;
      }
      glide.tick(at);
      const y = rows * cell + glide.offsetPx;
      frames.push({ at, speed: (y - lastY) / FRAME, offset: glide.offsetPx });
      lastY = y;
    }
    return { frames, lastShiftAt: shifts[shifts.length - 1]! };
  }

  /**
   * A mouse wheel turned a notch (-120px) every `periodMs`, ten times, with
   * the server applying each line `latencyMs` later, drawn at 120 Hz.
   */
  function wheelStream(periodMs: number, latencyMs: number) {
    let clock = 0;
    const engine = new WebSmoothScrollEngine(() => clock);
    const notches = Array.from({ length: 10 }, (_, i) => i * periodMs);
    const inFlight: { at: number; lines: number }[] = [];
    const frames: {
      at: number;
      speed: number;
      lagBefore: number;
      lagAfter: number;
    }[] = [];
    let top = 10_000;
    let next = 0;
    let lastY = 0;
    for (let frame = 1; frame < 240; frame++) {
      clock = frame * FRAME;
      while (next < notches.length && notches[next]! <= clock) {
        const lines = engine.onWheel(-120, 0, CELL, 40);
        if (lines) inFlight.push({ at: clock + latencyMs, lines });
        next++;
      }
      while (inFlight.length && inFlight[0]!.at <= clock) {
        const { lines } = inFlight.shift()!;
        expect(engine.tryReconcileServerShift(lines, CELL)).toBe(true);
        top -= lines;
      }
      const lagBefore = engine.targetOffsetPx - engine.visualOffsetPx;
      engine.step(FRAME, CELL);
      const y = (10_000 - top) * CELL + engine.visualOffsetPx;
      frames.push({
        at: clock,
        speed: (y - lastY) / FRAME,
        lagBefore,
        lagAfter: engine.targetOffsetPx - engine.visualOffsetPx,
      });
      lastY = y;
    }
    return { frames, top, engine, lastNotchAt: notches[notches.length - 1]! };
  }

  test("Claude Code's steady scroll glides at a steady speed, no pulsing", () => {
    // Three 18px lines every 80ms: 0.675 px/ms.
    const { frames } = claudeStream(18, 3, 80);
    const cruise = frames
      .filter(({ at }) => at >= 3 * 80 && at < 9 * 80)
      .map(({ speed }) => speed);
    expect(cruise.length).toBeGreaterThan(50);
    // An exponential ease pulsed over 8x between jumps.
    expect(ripple(cruise)).toBeLessThan(1.35);
    const mean = cruise.reduce((sum, v) => sum + v, 0) / cruise.length;
    expect(mean).toBeGreaterThan(0.675 * 0.9);
    expect(mean).toBeLessThan(0.675 * 1.1);
  });

  test("Claude Code's scroll stops into place, never past it or surging", () => {
    const { frames, lastShiftAt } = claudeStream(18, 3, 80);
    // The band never crosses its rest position.
    for (const { offset } of frames) expect(offset).toBeLessThanOrEqual(0);
    const stopped = frames.filter(
      ({ at }) => at > lastShiftAt + 80 * 1.45 && at < lastShiftAt + 400,
    );
    for (let i = 1; i < stopped.length; i++) {
      expect(Math.abs(stopped[i]!.offset)).toBeLessThanOrEqual(
        Math.abs(stopped[i - 1]!.offset),
      );
      // Only the final snap may move more than the frame before.
      expect(stopped[i]!.speed * FRAME).toBeLessThanOrEqual(
        stopped[i - 1]!.speed * FRAME + TUI_SNAP_EPSILON_PX,
      );
    }
    expect(frames[frames.length - 1]!.offset).toBe(0);
  });

  test("a steady mouse wheel scrolls at a steady speed, never overshooting", () => {
    const { frames, top, engine } = wheelStream(90, 40);
    const cruise = frames
      .filter(({ at }) => at >= 3 * 90 && at < 9 * 90)
      .map(({ speed }) => speed);
    expect(cruise.length).toBeGreaterThan(50);
    // An exponential ease pulsed over 5x between notches.
    expect(ripple(cruise)).toBeLessThan(1.35);
    for (const { lagBefore, lagAfter } of frames) {
      // Every frame closes on the target and never crosses it.
      expect(lagAfter * lagBefore).toBeGreaterThanOrEqual(0);
      expect(Math.abs(lagAfter)).toBeLessThanOrEqual(Math.abs(lagBefore));
    }
    // Ten 4-line notches all reached the server, and the glide rests there.
    expect(top).toBe(10_000 - 40);
    expect(engine.visualOffsetPx).toBe(0);
    expect(engine.isAnimating).toBe(false);
  });

  test("a mouse wheel that stops eases into its last notch", () => {
    const { frames, lastNotchAt } = wheelStream(90, 40);
    const stopped = frames.filter(
      ({ at }) => at > lastNotchAt + 90 * 1.45 && at < lastNotchAt + 400,
    );
    expect(stopped.length).toBeGreaterThan(10);
    for (let i = 1; i < stopped.length; i++)
      expect(stopped[i]!.speed * FRAME).toBeLessThanOrEqual(
        stopped[i - 1]!.speed * FRAME + SNAP_EPSILON_PX,
      );
    for (const { speed } of frames) expect(speed).toBeGreaterThanOrEqual(0);
  });

  test("a reversed wheel turns at once without passing its new target", () => {
    let clock = 0;
    const engine = new WebSmoothScrollEngine(() => clock);
    const wheel = (deltaY: number) =>
      engine.tryReconcileServerShift(engine.onWheel(deltaY, 0, CELL, 40), CELL);
    for (let i = 0; i < 4; i++) {
      wheel(-120);
      for (let f = 0; f < 11; f++) {
        clock += FRAME;
        engine.step(FRAME, CELL);
      }
    }
    wheel(120);
    wheel(120);
    let lag = engine.targetOffsetPx - engine.visualOffsetPx;
    expect(lag).toBeLessThan(0);
    for (let f = 0; f < 60; f++) {
      clock += FRAME;
      engine.step(FRAME, CELL);
      const next = engine.targetOffsetPx - engine.visualOffsetPx;
      expect(next).toBeLessThanOrEqual(0);
      expect(next).toBeGreaterThanOrEqual(lag);
      lag = next;
    }
    expect(lag).toBe(0);
  });

  test("a fast touchpad swipe tracks 1:1 with no lag and no gain jump", () => {
    let clock = 0;
    const engine = new WebSmoothScrollEngine(() => clock);
    let travelled = 0;
    let top = 10_000;
    // A flick past the old 27px wheel threshold, then the OS momentum fading.
    for (const deltaY of [-12, -45, -80, -60, -45, -20, -8, -3, 0]) {
      clock += FRAME;
      if (deltaY !== 0)
        expect(wheelDeltaToLines(deltaY, 0, CELL, 40, true).precision).toBe(
          true,
        );
      const lines = engine.onWheel(deltaY, 0, CELL, 40);
      travelled -= deltaY;
      expect(engine.visualOffsetPx).toBe(engine.targetOffsetPx);
      if (lines) {
        expect(engine.tryReconcileServerShift(lines, CELL)).toBe(true);
        top -= lines;
      }
      expect(engine.visualOffsetPx).toBe(engine.targetOffsetPx);
      // The finger's pixels, exactly: whole lines on the server, the rest offset.
      expect((10_000 - top) * CELL + engine.visualOffsetPx).toBeCloseTo(
        travelled,
        9,
      );
      engine.step(FRAME, CELL);
      expect(engine.visualOffsetPx).toBe(engine.targetOffsetPx);
    }
    expect(travelled).toBe(273);
    expect(engine.isAnimating).toBe(false);
  });
});

describe("isMouseWheelReport", () => {
  test("only wheel reports, alone or batched, in SGR or X10", () => {
    expect(isMouseWheelReport("\x1b[<64;10;5M")).toBe(true);
    expect(isMouseWheelReport("\x1b[<65;1;1M\x1b[<65;1;1M")).toBe(true);
    // Shift held.
    expect(isMouseWheelReport("\x1b[<68;1;1M")).toBe(true);
    expect(isMouseWheelReport(`\x1b[M${String.fromCharCode(96)}!!`)).toBe(true);
    expect(isMouseWheelReport("\x1b[<0;1;1M")).toBe(false);
    expect(isMouseWheelReport("\x1b[<35;1;1M")).toBe(false);
    expect(isMouseWheelReport("\x1b[<64;1;1Mx")).toBe(false);
    expect(isMouseWheelReport("a")).toBe(false);
    expect(isMouseWheelReport("")).toBe(false);
  });
});

describe("isMouseReport", () => {
  test("only whole mouse reports, never keys", () => {
    for (const data of ["\x1b[<0;69;19M", "\x1b[<0;69;19m", "\x1b[M !!"])
      expect(isMouseReport(data)).toBe(true);
    for (const data of ["", "a", "\x1b[A", "\x1b[<0;1;1Mx"])
      expect(isMouseReport(data)).toBe(false);
  });
});

describe("isMousePressReport", () => {
  test("presses and wheels, never releases, motion or keys", () => {
    const x10 = (code: number) => `\x1b[M${String.fromCharCode(code + 32)}!!`;
    for (const data of ["\x1b[<0;3;4M", "\x1b[<64;1;1M", x10(0), x10(65)])
      expect(isMousePressReport(data)).toBe(true);
    for (const data of [
      "\x1b[<0;3;4m",
      "\x1b[<35;3;4M",
      "\x1b[<32;3;4M",
      x10(3),
      x10(35),
      "a",
      "\x1b[A",
      "",
    ])
      expect(isMousePressReport(data)).toBe(false);
    expect(isMousePressReport("\x1b[<35;1;1M\x1b[<0;1;1M")).toBe(true);
  });
});

describe("snapScrollOffsetToDevicePixel", () => {
  test("rounds to the device pixel grid", () => {
    expect(snapScrollOffsetToDevicePixel(7.3, 2)).toBe(7.5);
    expect(snapScrollOffsetToDevicePixel(7.3, 1)).toBe(7);
    expect(snapScrollOffsetToDevicePixel(-7.3, 1.5)).toBeCloseTo(-7.333, 3);
    expect(Object.is(snapScrollOffsetToDevicePixel(-0.1, 1), 0)).toBe(true);
    expect(snapScrollOffsetToDevicePixel(Number.NaN, 1)).toBe(0);
  });
});

describe("createSmoothScrollLoop", () => {
  test("runs only while there is work, timed from frame timestamps", () => {
    const frames = new Map<number, (now: number) => void>();
    let next = 1;
    const dts: number[] = [];
    let remaining = 3;
    const loop = createSmoothScrollLoop(
      (dt) => {
        dts.push(dt);
        return --remaining > 0;
      },
      (callback) => {
        frames.set(next, callback);
        return next++;
      },
      (handle) => frames.delete(handle),
    );
    const fire = (now: number) => {
      const pending = [...frames.entries()];
      frames.clear();
      for (const [, callback] of pending) callback(now);
    };
    loop.start();
    loop.start();
    expect(frames.size).toBe(1);
    fire(1000);
    fire(1004.1666);
    fire(1008.3333);
    expect(frames.size).toBe(0);
    expect(loop.running).toBe(false);
    expect(dts[0]).toBeCloseTo(1000 / 120);
    expect(dts[1]).toBeCloseTo(4.1666);
    remaining = 5;
    loop.start();
    loop.stop();
    expect(frames.size).toBe(0);
  });
});

/**
 * A model of one presented scroll: Herdr's frame moves the canvas content a
 * line down while the offset that absorbs it drops a line. The composited
 * frame shows `canvasTop` (what the engine drew) plus `transform`.
 */
describe("commit ordering", () => {
  function simulate(commitOn: "microtask" | "render") {
    const engine = new WebSmoothScrollEngine(() => 0);
    engine.onWheelLines(1.5, false, CELL);
    for (let i = 0; i < 6; i++) engine.step(1000 / 120, CELL);
    let drawnTop = 110;
    let transform = engine.visualOffsetPx;
    const shown: number[] = [];
    const composite = () => shown.push((100 - drawnTop) * CELL + transform);
    composite();
    // The write parses; presented() runs in a microtask before any draw.
    if (commitOn === "microtask") {
      engine.tryReconcileServerShift(1, CELL);
      transform = engine.visualOffsetPx;
      composite();
      drawnTop = 109;
      composite();
      return shown;
    }
    // presented() only queues the commit; the old screen stays as it was.
    let pending: number | null = 1;
    composite();
    // The engine draws the new screen; the commit runs inside that draw.
    const draw = (top: number) => {
      drawnTop = top;
      if (pending === null) return;
      engine.tryReconcileServerShift(pending, CELL);
      transform = engine.visualOffsetPx;
      pending = null;
    };
    draw(109);
    composite();
    draw(109);
    composite();
    return shown;
  }

  test("a commit inside the engine's draw never moves the screen", () => {
    const shown = simulate("render");
    for (const y of shown) expect(y).toBeCloseTo(shown[0]!, 10);
  });

  test("a commit in presented()'s microtask flashes a line for a frame", () => {
    const shown = simulate("microtask");
    expect(Math.abs(shown[1]! - shown[0]!)).toBeCloseTo(CELL);
    expect(shown[2]).toBeCloseTo(shown[0]!, 10);
  });
});

/** A blank render state of `rows` lines, `cols` wide. */
function blankState(cols: number, rows: number): RenderState {
  const cells = cols * rows;
  return {
    rows,
    cols,
    codepoints: new Uint32Array(cells),
    wide: new Uint8Array(cells),
    styleFlags: new Uint16Array(cells),
    fgBytes: new Uint8Array(cells * 4),
    bgBytes: new Uint8Array(cells * 4),
    graphemeOffset: new Uint32Array(cells),
    graphemeLen: new Uint32Array(cells),
    graphemeBuffer: new Uint32Array(0),
    cursor: null,
  };
}

/** A render state showing `lines`, each `cols` wide. */
function linesState(lines: string[], cols: number): RenderState {
  const state = blankState(cols, lines.length);
  lines.forEach((line, row) => {
    for (let col = 0; col < Math.min(cols, line.length); col++)
      state.codepoints![row * cols + col] = line.charCodeAt(col);
  });
  return state;
}

type StandInElement = {
  className: string;
  hidden: boolean;
  width: number;
  height: number;
  style: Record<string, string>;
  setAttribute(): void;
  remove(): void;
  getContext(): unknown;
};

/**
 * A pane's smooth scroll over a stand-in engine. `draw()` is one engine
 * frame: like the engine, it swaps the preview before the render listeners.
 */
function smoothPane(
  options: {
    followScale?: number;
    rows?: number;
    mouseReporting?: boolean;
    now?: () => number;
    /** The engine's canvas, in device pixels; else a plain element. */
    canvas?: { width: number; height: number };
    /** A herdr-core engine's own scrollback, screen included. */
    local?: string[];
  } = {},
) {
  const cols = 8;
  const rows = options.rows ?? 4;
  const local = options.local;
  // The screen's first line in `local`, pinned to the live bottom there.
  let top = local ? Math.max(0, local.length - rows) : 0;
  const clampTop = (line: number) =>
    Math.max(0, Math.min((local?.length ?? rows) - rows, line));
  const localState = () => linesState(local!.slice(top, top + rows), cols);
  const reads: number[] = [];
  const calls: string[] = [];
  const scrolledBack: boolean[] = [];
  const listeners = new Set<(state: RenderState | null) => void>();
  const painted = {
    text: 0,
    images: [] as { into: unknown; args: unknown[] }[],
  };
  const created: StandInElement[] = [];
  const element = (): StandInElement => {
    const made: StandInElement = {
      className: "",
      hidden: true,
      width: 0,
      height: 0,
      style: {},
      setAttribute() {},
      remove() {},
      getContext: () => ({
        fillRect() {},
        fillText() {
          painted.text++;
        },
        clearRect() {},
        drawImage(...args: unknown[]) {
          painted.images.push({ into: made, args });
        },
        measureText: () => ({}),
      }),
    };
    created.push(made);
    return made;
  };
  let drawn: RenderState | null = null;
  let ownState = false;
  const follow = {
    style: {
      getPropertyValue: (name: string) =>
        name === "--terminal-follow-scale"
          ? String(options.followScale ?? 1)
          : "",
    },
  };
  let previewDone = false;
  let renders = 0;
  const term = {
    cols,
    rows,
    drawing: false,
    element: {
      ownerDocument: { createElement: element },
      append() {},
      closest: () => (options.followScale ? follow : null),
    },
    screen: { style: {}, offsetLeft: 0, offsetTop: 0, ...options.canvas },
    buffer: { active: { type: "normal" } },
    options: {
      theme: { background: "#000000", foreground: "#ffffff" },
      fontSize: 13,
    },
    cssFontFamily: "monospace",
    deviceGrid: () => ({ cellW: 8, cellH: CELL, dpr: 1 }),
    cellSize: () => ({ width: 8, height: CELL }),
    // A local screen reads as the engine's scrollback unless a draw gave
    // its own state (a full-screen app's redraw).
    currentRenderState: () => (local && !ownState ? localState() : drawn),
    scrollPosition: () =>
      local ? { top, total: Math.max(rows, local.length), rows } : null,
    scrollLines(lines: number) {
      top = clampTop(top + lines);
    },
    scrollToBottom() {
      top = clampTop(Number.MAX_SAFE_INTEGER);
    },
    readScrolled<T>(
      lines: number,
      read: (state: RenderState, at: number) => T,
    ) {
      const before = top;
      top = clampTop(top + lines);
      reads.push(top - before);
      try {
        return top === before ? null : read(localState(), top);
      } finally {
        top = before;
      }
    },
    requestRender: () => renders++,
    onSyncRender(listener: (state: RenderState | null) => void) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
  };
  const refs = {
    followShared: { current: !!options.followScale },
    paneId: { current: "pane" },
    desiredTerminal: { current: "terminal" },
  } as unknown as TerminalRefs;
  const smooth = createTerminalSmoothScroll({
    term: term as unknown as TerminalEngine,
    client: {
      isCurrent: () => true,
      call: (method: string) => {
        calls.push(method);
        return new Promise(() => {});
      },
    } as unknown as ConnectionClient,
    refs,
    graphics: () => null,
    mouseReporting: () => options.mouseReporting ?? false,
    disposed: () => false,
    localHistory: () => !!local,
    scrolledBack: (back) => scrolledBack.push(back),
    now: options.now,
  });
  return {
    smooth,
    term,
    painted,
    created,
    /** The band overlay, once a full-screen app's scroll created it. */
    get region() {
      return created.filter(
        (made) => made.className === "terminal-scroll-overscan",
      )[1];
    },
    get renders() {
      return renders;
    },
    /** The engine can draw everything the preview shows. */
    finishPreview() {
      previewDone = true;
    },
    draw(state?: RenderState | null) {
      if (previewDone) term.drawing = true;
      ownState = state !== undefined;
      drawn =
        state === undefined
          ? local
            ? localState()
            : blankState(cols, rows)
          : state;
      for (const listener of listeners) listener(drawn);
    },
    present(history = { revision: 1, top: 0, total: 100, cols, rows }) {
      smooth.presented({
        text: "",
        history: local ? undefined : history,
      } as TerminalPresentationFrame);
    },
    /** The local screen's first line. */
    get top() {
      return top;
    },
    /** New output, as the engine keeps it: a scrolled-back screen stays. */
    output(lines: string[]) {
      const live = top === clampTop(Number.MAX_SAFE_INTEGER);
      local!.push(...lines);
      if (live) top = clampTop(Number.MAX_SAFE_INTEGER);
      smooth.presented({ text: "" } as TerminalPresentationFrame);
    },
    /** Lines each read beyond the screen moved the viewport. */
    reads,
    /** Methods called on the bridge. */
    calls,
    scrolledBack,
  };
}

describe("smooth scroll activation", () => {
  const raf = globalThis.requestAnimationFrame;
  const caf = globalThis.cancelAnimationFrame;
  beforeEach(() => {
    globalThis.requestAnimationFrame = () => 0;
    globalThis.cancelAnimationFrame = () => {};
  });
  afterEach(() => {
    globalThis.requestAnimationFrame = raf;
    globalThis.cancelAnimationFrame = caf;
  });

  test("a padded split uses smooth history while a cropped viewport does not", () => {
    const pane = smoothPane();
    pane.finishPreview();
    const history = { revision: 1, top: 0, total: 100, cols: 7, rows: 3 };
    pane.present(history);
    pane.draw();
    expect(pane.smooth.enabled).toBe(true);
    expect(pane.smooth.wheel(10, 0)).toBe(0);
    pane.present({ ...history, cols: 9 });
    pane.draw();
    expect(pane.smooth.enabled).toBe(false);
  });

  test("an exact 100px finger movement tracks immediately, never as a wheel notch", () => {
    const pane = smoothPane({ rows: 12 });
    pane.finishPreview();
    pane.present();
    pane.draw();
    expect(pane.smooth.wheel(100, 0, true)).toBe(-5);
    expect(pane.smooth.offsetPx).toBe(-100);
    // Until the server fills the new rows, one row of feedback is visible.
    expect(pane.term.screen.style).toMatchObject({
      transform: "translate3d(0px, -20px, 0px)",
    });
  });

  test("an idle pane's only frame, drawn under the preview, enables it on the swap", () => {
    const pane = smoothPane();
    pane.present();
    // The engine's first frame still shows the text preview.
    pane.draw();
    expect(pane.term.drawing).toBe(false);
    expect(pane.smooth.enabled).toBe(false);
    // No server frame follows: the frame that swaps the preview commits.
    pane.finishPreview();
    pane.draw();
    expect(pane.term.drawing).toBe(true);
    expect(pane.smooth.enabled).toBe(true);
    expect(pane.smooth.wheel(10, 0)).not.toBeNull();
  });

  test("a screen that turns eligible without a new frame captures its rows", () => {
    const pane = smoothPane();
    pane.finishPreview();
    pane.present();
    // The engine had no render state for the frame's draw.
    pane.draw(null);
    expect(pane.smooth.enabled).toBe(false);
    pane.draw();
    expect(pane.smooth.enabled).toBe(true);
  });

  test("a followed, scaled view scrolls smoothly at 1:1 screen pixels", () => {
    const plain = smoothPane();
    const followed = smoothPane({ followScale: 0.5 });
    for (const pane of [plain, followed]) {
      pane.finishPreview();
      pane.present();
      pane.draw();
      expect(pane.smooth.enabled).toBe(true);
    }
    // Half a screen cell of travel; at half scale that is a whole grid line.
    expect(plain.smooth.wheel(CELL / 2, 0)).toBeCloseTo(0);
    expect(followed.smooth.wheel(CELL / 2, 0)).toBe(-1);
    // Line and page deltas are not pixels and keep their meaning.
    expect(followed.smooth.wheel(1, 1)).toBe(plain.smooth.wheel(1, 1));
  });
});

describe("full-screen app region glide", () => {
  const raf = globalThis.requestAnimationFrame;
  const caf = globalThis.cancelAnimationFrame;
  let frames = new Map<number, (now: number) => void>();
  let nextFrame = 1;
  beforeEach(() => {
    frames = new Map();
    globalThis.requestAnimationFrame = (callback) => {
      frames.set(nextFrame, callback);
      return nextFrame++;
    };
    globalThis.cancelAnimationFrame = (handle) => frames.delete(handle);
  });
  afterEach(() => {
    globalThis.requestAnimationFrame = raf;
    globalThis.cancelAnimationFrame = caf;
  });

  // Claude Code in 12 rows: a 9-row transcript over a pinned prompt box.
  const ROWS = 12;
  const PROMPT = ["+------+", "| > ask|", "status"];
  const screen = (from: number) =>
    linesState(
      [...Array.from({ length: 9 }, (_, i) => `line ${from + i}`), ...PROMPT],
      8,
    );

  function claudePane(
    canvas?: { width: number; height: number },
    /** On herdr-core: the engine keeps history; the app's screen has none. */
    local = false,
  ) {
    let clock = 1000;
    const pane = smoothPane({
      rows: ROWS,
      mouseReporting: true,
      now: () => clock,
      canvas,
      ...(local
        ? { local: Array.from({ length: ROWS }, (_, i) => `${i}`) }
        : {}),
    });
    if (local) pane.term.buffer.active.type = "alternate";
    pane.finishPreview();
    pane.present({ revision: 1, top: 0, total: ROWS, cols: 8, rows: ROWS });
    pane.draw(screen(10));
    return {
      pane,
      advance(ms: number) {
        clock += ms;
      },
      /** Runs display frames until the glide stops; returns its offsets. */
      settle() {
        const offsets: number[] = [];
        for (let i = 0; i < 200 && frames.size; i++) {
          clock += 1000 / 120;
          const pending = [...frames.values()];
          frames.clear();
          for (const callback of pending) callback(clock);
          offsets.push(pane.smooth.tuiOffsetPx);
        }
        return offsets;
      },
    };
  }

  test("a wheel and the frame it scrolled glide the transcript, prompt pinned", () => {
    const { pane, advance, settle } = claudePane();
    expect(pane.smooth.enabled).toBe(false);
    expect(pane.smooth.wheel(-120, 0)).toBeNull();
    pane.smooth.noteTuiWheel(-120);
    advance(30);
    // Claude Code scrolled its transcript up three lines.
    pane.draw(screen(7));
    expect(pane.smooth.tuiActive).toBe(true);
    expect(pane.smooth.tuiOffsetPx).toBe(-3 * CELL);
    const region = pane.region!;
    expect(region.hidden).toBe(false);
    // The band starts where the last frame showed it, clipped to rows 0..8.
    expect(region.style.transform).toBe("translate3d(0px, -60px, 0px)");
    expect(region.style.clipPath).toBe("inset(60px 0px 0px 0px)");
    expect(region.style.height).toBe(`${12 * CELL}px`);

    const offsets = settle();
    for (let i = 1; i < offsets.length; i++) {
      expect(offsets[i]!).toBeGreaterThanOrEqual(offsets[i - 1]!);
      expect(offsets[i]!).toBeLessThanOrEqual(0);
    }
    expect(pane.smooth.tuiActive).toBe(false);
    expect(region.hidden).toBe(true);
    expect(frames.size).toBe(0);
  });

  test("with local history the full-screen app's wheel and glide are its own", () => {
    const { pane, advance, settle } = claudePane(undefined, true);
    expect(pane.smooth.local).toBe(false);
    expect(pane.smooth.wheel(-120, 0)).toBeNull();
    pane.smooth.noteTuiWheel(-120);
    advance(30);
    pane.draw(screen(7));
    expect(pane.smooth.tuiActive).toBe(true);
    expect(pane.smooth.tuiOffsetPx).toBe(-3 * CELL);
    settle();
    expect(pane.smooth.tuiActive).toBe(false);
    expect(pane.calls).toEqual([]);
  });

  test("ignores redraws without a wheel, and typing ends a glide at once", () => {
    const { pane, advance } = claudePane();
    // Output scrolled the transcript, but nobody turned the wheel.
    advance(16);
    pane.draw(screen(13));
    expect(pane.smooth.tuiActive).toBe(false);
    // A wheel long ago does not count either.
    pane.smooth.noteTuiWheel(120);
    advance(900);
    pane.draw(screen(16));
    expect(pane.smooth.tuiActive).toBe(false);

    pane.smooth.noteTuiWheel(120);
    advance(16);
    pane.draw(screen(18));
    expect(pane.smooth.tuiActive).toBe(true);
    expect(pane.smooth.tuiOffsetPx).toBe(2 * CELL);
    pane.smooth.snap();
    expect(pane.smooth.tuiActive).toBe(false);
    expect(pane.region!.hidden).toBe(true);
  });

  test("an engine canvas glides with the engine's own pixels, never text", async () => {
    const width = 8 * 8;
    const { pane, advance, settle } = claudePane({
      width,
      height: ROWS * CELL,
    });
    const { images } = pane.painted;
    const engineCanvas = pane.term.screen;
    // The engine draws after its render listeners: the copy follows the draw.
    expect(images).toEqual([]);
    await Promise.resolve();
    expect(images).toHaveLength(1);
    const frame = images[0]!.into;
    expect(images[0]!.args).toEqual([engineCanvas, 0, 0]);

    // Mouse reporting armed the capture: the wheel needs no extra draw.
    const renders = pane.renders;
    pane.smooth.noteTuiWheel(-120);
    expect(pane.renders).toBe(renders);
    advance(30);
    images.length = 0;
    pane.draw(screen(7));
    // Rows 6..8 of the previous draw left the band: cut from its copy now.
    expect(images.map((image) => image.args)).toEqual(
      [6, 7, 8].map((row) => [
        frame,
        0,
        row * CELL,
        width,
        CELL,
        0,
        0,
        width,
        CELL,
      ]),
    );
    const leaving = images.map((image) => image.into);
    expect(pane.smooth.tuiOffsetPx).toBe(-3 * CELL);
    await Promise.resolve();
    const region = pane.region!;
    expect(region.hidden).toBe(false);
    expect(region.style.transform).toBe("translate3d(0px, -60px, 0px)");
    expect(region.style.clipPath).toBe("inset(60px 0px 0px 0px)");
    const onRegion = images.filter((image) => image.into === region);
    expect(onRegion.map((image) => image.args)).toEqual([
      [leaving[0], 0, 9 * CELL],
      [leaving[1], 0, 10 * CELL],
      [leaving[2], 0, 11 * CELL],
      [frame, 0, 0, width, 9 * CELL, 0, 0, width, 9 * CELL],
    ]);
    // The band is the copy of this draw, taken before it painted.
    const copy = images.findIndex((image) => image.args[0] === engineCanvas);
    expect(copy).toBeGreaterThanOrEqual(0);
    expect(copy).toBeLessThan(images.indexOf(onRegion[0]!));

    settle();
    expect(pane.smooth.tuiActive).toBe(false);
    expect(region.hidden).toBe(true);
    expect(pane.painted.text).toBe(0);
  });

  test("a late scroll after reversing or jumping cannot mix with old edge rows", async () => {
    for (const next of [4, 90]) {
      const { pane, advance, settle } = claudePane({
        width: 64,
        height: ROWS * CELL,
      });
      await Promise.resolve();
      pane.smooth.noteTuiWheel(-120);
      advance(30);
      pane.draw(screen(7));
      await Promise.resolve();
      expect(pane.smooth.tuiActive).toBe(true);
      if (next === 4) pane.smooth.noteTuiWheel(120);
      advance(10);
      pane.draw(screen(next));
      expect(pane.smooth.tuiActive).toBe(false);
      expect(pane.region!.hidden).toBe(true);
      await Promise.resolve();
      expect(settle()).toEqual([]);
      pane.smooth.dispose();
    }
  });

  test("a blinking cursor or pinned status update needs no new full canvas copy", async () => {
    const { pane, advance, settle } = claudePane({
      width: 64,
      height: ROWS * CELL,
    });
    await Promise.resolve();
    pane.smooth.noteTuiWheel(120);
    advance(30);
    pane.draw(screen(13));
    await Promise.resolve();
    const { images } = pane.painted;
    images.length = 0;
    for (const tick of [0, 1, 2]) {
      advance(10);
      const frame = screen(13);
      if (tick) frame.codepoints![(ROWS - 1) * 8] = 65 + tick;
      pane.draw(frame);
      await Promise.resolve();
      expect(pane.smooth.tuiActive).toBe(true);
    }
    expect(images).toHaveLength(0);
    // The next scroll can still take its departing rows from the copy.
    pane.draw(screen(16));
    await Promise.resolve();
    expect(images.filter((i) => i.args[0] === pane.term.screen)).toHaveLength(
      1,
    );
    expect(pane.painted.text).toBe(0);
    settle();
  });

  test("idle cursor draws reuse the full screen and a status tick copies just its row", async () => {
    const { pane } = claudePane({ width: 64, height: ROWS * CELL });
    await Promise.resolve();
    const { images } = pane.painted;
    images.length = 0;
    pane.draw(screen(10));
    await Promise.resolve();
    const renders = pane.renders;
    pane.smooth.noteTuiWheel(100);
    expect(pane.renders).toBe(renders);
    pane.draw(screen(10));
    await Promise.resolve();
    expect(images).toHaveLength(0);
    const tick = screen(10);
    tick.codepoints![(ROWS - 1) * 8] = 65;
    pane.draw(tick);
    await Promise.resolve();
    const y = (ROWS - 1) * CELL;
    expect(images.map((i) => i.args)).toEqual([
      [pane.term.screen, 0, y, 64, CELL, 0, y, 64, CELL],
    ]);
    pane.smooth.dispose();
  });

  test("idle app redraws skip GPU copies until another wheel", async () => {
    const { pane } = claudePane({ width: 64, height: ROWS * CELL });
    await Promise.resolve();
    const { images } = pane.painted;
    images.length = 0;
    for (let i = 0; i < 3; i++) {
      pane.draw(screen(10 + i));
      await Promise.resolve();
    }
    expect(images).toHaveLength(0);
    const renders = pane.renders;
    pane.smooth.noteTuiWheel(100);
    expect(pane.renders).toBe(renders + 1);
    pane.draw(screen(12));
    await Promise.resolve();
    expect(images).toHaveLength(1);
  });

  test("the first wheel into an unarmed full-screen app redraws to capture", () => {
    let clock = 0;
    const pane = smoothPane({
      rows: ROWS,
      now: () => clock,
      canvas: { width: 64, height: ROWS * CELL },
    });
    pane.finishPreview();
    // A history no taller than the screen: the wheel goes to the app.
    pane.present({ revision: 1, top: 0, total: ROWS, cols: 8, rows: ROWS });
    pane.draw(screen(10));
    expect(pane.smooth.enabled).toBe(false);
    const renders = pane.renders;
    pane.smooth.noteTuiWheel(-120);
    expect(pane.renders).toBe(renders + 1);
    clock += 16;
    pane.smooth.noteTuiWheel(-120);
    expect(pane.renders).toBe(renders + 1);
  });

  test("a scrollback pane never takes the region glide", () => {
    let clock = 0;
    const pane = smoothPane({ rows: ROWS, now: () => clock });
    pane.finishPreview();
    pane.present({ revision: 1, top: 0, total: 100, cols: 8, rows: ROWS });
    pane.draw(screen(10));
    expect(pane.smooth.enabled).toBe(true);
    pane.smooth.noteTuiWheel(-120);
    clock += 16;
    pane.draw(screen(7));
    expect(pane.smooth.tuiActive).toBe(false);
  });

  test("opposite-sign streaming shifts do not amplify scroll offset and pinned-bottom output returns 0", () => {
    const engine = new WebSmoothScrollEngine();
    const cellHeight = 20;
    const sent = engine.onWheelLines(3, false, cellHeight, 500, 0);
    expect(sent).toBe(3);
    expect(engine.unreconciledServerLines).toBe(3);
    const targetBefore = engine.targetOffsetPx;

    for (let i = 0; i < 20; i++) {
      expect(engine.tryReconcileServerShift(-2, cellHeight)).toBe(false);
      expect(engine.unreconciledServerLines).toBe(3);
      expect(engine.targetOffsetPx).toBe(targetBefore);
    }

    expect(engine.tryReconcileServerShift(5, cellHeight)).toBe(true);
    expect(engine.unreconciledServerLines).toBe(0);
    expect(engine.targetOffsetPx).toBe(0);

    const prev = Array.from({ length: 12 }, (_, i) => i + 1);
    const next = [...prev.slice(2), 901, 902];
    expect(
      detectTerminalScrollShift(
        { revision: 1, top: 100, total: 112, cols: 80, rows: 12 },
        { revision: 2, top: 102, total: 114, cols: 80, rows: 12 },
        prev,
        next,
      ),
    ).toBe(0);
  });
});

describe("local scrollback", () => {
  const raf = globalThis.requestAnimationFrame;
  const caf = globalThis.cancelAnimationFrame;
  beforeEach(() => {
    globalThis.requestAnimationFrame = () => 0;
    globalThis.cancelAnimationFrame = () => {};
  });
  afterEach(() => {
    globalThis.requestAnimationFrame = raf;
    globalThis.cancelAnimationFrame = caf;
  });

  const history = (count: number) =>
    Array.from({ length: count }, (_, i) => `line ${i}`);
  function localPane(options: Parameters<typeof smoothPane>[0] = {}) {
    const pane = smoothPane({ rows: 6, local: history(40), ...options });
    pane.finishPreview();
    pane.present();
    pane.draw();
    return pane;
  }

  test("a wheel notch scrolls the engine's scrollback and asks the bridge nothing", async () => {
    const pane = localPane();
    expect(pane.smooth.enabled).toBe(true);
    expect(pane.smooth.local).toBe(true);
    expect(pane.top).toBe(34);
    // One 100px notch: three whole lines now, the rest held as an offset.
    expect(pane.smooth.wheel(-100, 0)).toBe(0);
    expect(pane.top).toBe(31);
    pane.draw();
    // The draw that shows the moved screen absorbs the three lines.
    expect(pane.smooth.offsetPx).toBe(-60);
    await Promise.resolve();
    expect(pane.scrolledBack).toEqual([true]);
    expect(pane.calls).toEqual([]);
  });

  test("a finger drag shows the rows above, read before the draw", () => {
    const pane = localPane();
    expect(pane.smooth.wheel(-100, 0, true)).toBe(0);
    expect(pane.top).toBe(29);
    expect(pane.reads).toEqual([-6]);
    // Five rows above the drawn screen are known: no clipped feedback row.
    expect(pane.term.screen.style).toMatchObject({
      transform: "translate3d(0px, 100px, 0px)",
    });
    pane.draw();
    expect(pane.smooth.offsetPx).toBe(0);
  });

  test("output keeps a scrolled-back screen where it is", () => {
    const pane = localPane();
    pane.smooth.wheel(-100, 0);
    pane.draw();
    const offset = pane.smooth.offsetPx;
    pane.output(["new 1", "new 2"]);
    pane.draw();
    expect(pane.top).toBe(31);
    expect(pane.smooth.offsetPx).toBe(offset);
  });

  test("output at the live bottom moves the screen without an offset", () => {
    const pane = localPane();
    pane.output(["new 1", "new 2"]);
    pane.draw();
    expect(pane.top).toBe(36);
    expect(pane.smooth.offsetPx).toBe(0);
    expect(pane.smooth.enabled).toBe(true);
  });

  test("follow returns to the live screen", async () => {
    const pane = localPane();
    pane.smooth.wheel(-100, 0);
    pane.draw();
    pane.smooth.follow();
    expect(pane.top).toBe(34);
    pane.draw();
    await Promise.resolve();
    expect(pane.smooth.offsetPx).toBe(0);
    expect(pane.scrolledBack).toEqual([true, false]);
  });

  test("a page key glides a page through the local scrollback", () => {
    const pane = localPane();
    expect(pane.smooth.page(6)).toBe(true);
    expect(pane.top).toBe(28);
    pane.draw();
    expect(pane.smooth.offsetPx).toBe(-120);
    expect(pane.smooth.page(-100)).toBe(true);
    expect(pane.top).toBe(34);
  });

  test("a screen with nothing above it still keeps the wheel from the program", () => {
    const pane = localPane({ local: history(3) });
    expect(pane.smooth.enabled).toBe(false);
    expect(pane.smooth.wheel(-100, 0)).toBe(0);
    expect(pane.smooth.page(6)).toBe(true);
  });

  test("the alternate screen and mouse reporting leave the wheel to the program", () => {
    const pane = localPane();
    pane.term.buffer.active.type = "alternate";
    pane.present();
    pane.draw();
    expect(pane.smooth.local).toBe(false);
    expect(pane.smooth.wheel(-100, 0)).toBeNull();
    expect(pane.smooth.page(6)).toBe(false);
    const tracked = localPane({ mouseReporting: true });
    expect(tracked.smooth.wheel(-100, 0)).toBeNull();
    expect(tracked.top).toBe(34);
  });
});
