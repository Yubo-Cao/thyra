import { expect, test } from "bun:test";
import {
  BackgroundRefreshPlanner,
  LocalScrollModel,
  ScrollFollower,
  wheelBatches,
} from "../src/scroll";

// 60 Hz, verified one-row gain, a retained viewport, ordered +/- 35%
// jitter and a 6 s drag followed by a flick. No wall-clock sleeps.
for (const rtt of [500, 800, 1000, 1200, 1500]) {
  test(`retained bands stay covered at ${rtt}ms RTT with jitter`, () => {
    const height = 46;
    const f = new ScrollFollower<number>({
      height,
      rowHeight: 18,
      scale: 2,
      now: 0,
      keep: 128,
      readAhead: true,
      gainVerified: true,
      roundTripMs: rtt,
      above: Array.from({ length: 56 }, (_, i) => i - 56),
    });
    let peak = 0,
      stalls = 0,
      maxFlight = 0,
      sent = 0,
      now = 0;
    const replies: { due: number; lines: number }[] = [];
    f.touch(0);
    for (let tick = 1; tick <= 60 * 30; tick++) {
      now = (tick * 1000) / 60;
      const before = f.shown;
      let shift = 0;
      while (replies.length && replies[0]!.due <= now)
        shift += replies.shift()!.lines;
      if (shift) f.redraw(shift, Array(Math.abs(shift)).fill(1), height, now);
      if (tick <= 360) f.drag(0.2, now);
      if (tick === 361) f.release(34, now);
      const wheels = f.frame(now);
      for (const lines of wheelBatches(wheels)) {
        const jitter = 0.35 * Math.sin(++sent * 7);
        replies.push({
          due: Math.max(replies.at(-1)?.due ?? 0, now + rtt * (1 + jitter)),
          lines,
        });
      }
      const advance = f.shown - before;
      if (tick <= 360 && advance < 0.001) stalls++;
      peak = Math.max(peak, Math.abs(advance));
      maxFlight = Math.max(maxFlight, Math.abs(f.requested - f.drawn));
      expect(f.end).toBe(0);
      expect(f.offset).toBeLessThanOrEqual(f.above.length + 1e-8);
      expect(-f.offset).toBeLessThanOrEqual(f.below.length + 1e-8);
      expect(Math.max(f.above.length, f.below.length)).toBeLessThanOrEqual(128);
      if (tick > 361 && !f.active && !replies.length) break;
    }
    if (process.env.SCROLL_BENCH)
      console.log({
        rtt,
        stalls,
        peak,
        maxFlight,
        sent,
        settledMs: Math.round(now),
        rows: f.shown,
      });
    expect(stalls).toBe(0);
    expect(peak).toBeLessThan(1);
    expect(maxFlight).toBeLessThanOrEqual(height - 8);
    expect(f.active).toBe(false);
    expect(f.offset).toBe(0);
    expect(f.shown).toBeGreaterThan(80);
  });
}

test("a live RTT increase protects outstanding wheels, then catches up from starvation", () => {
  const f = new ScrollFollower<number>({
    height: 46,
    rowHeight: 18,
    scale: 2,
    now: 0,
    keep: 64,
    gainVerified: true,
    roundTripMs: 60,
  });
  f.drag(20, 0);
  expect(f.frame(0)).toBe(20);
  f.frame(400, 1200);
  f.frame(1600, 1200);
  expect(f.end).toBe(0);
  f.redraw(20, Array(20).fill(1), 46, 1670);
  for (let t = 1700; t < 5000; t += 1000 / 60) {
    const previous = f.shown;
    f.frame(t);
    expect(f.shown - previous).toBeLessThan(1);
  }
  expect(f.shown).toBe(20);
});

test("a long link expands the active window, not background concurrency", () => {
  const model = new LocalScrollModel({
    rows: 24,
    total: 10000,
    top: 5000,
    rowHeight: 18,
    scale: 2,
    now: 0,
    dragging: true,
  });
  for (let i = 1; i <= 8; i++) model.drag(2, i * 16);
  expect(model.prefetchRange(1200).lowWatermark).toBeGreaterThan(
    model.prefetchRange(500).lowWatermark,
  );
  expect(BackgroundRefreshPlanner.historyBudget(80, false, 1000)).toBe(480);
  expect(BackgroundRefreshPlanner.maxConcurrency(false, 500)).toBe(1);
  expect(BackgroundRefreshPlanner.maxConcurrency(false, 1200)).toBe(1);
});
