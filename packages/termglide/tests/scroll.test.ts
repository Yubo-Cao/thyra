import { expect, test } from "bun:test";
import {
  type BackgroundPaneCandidate,
  BackgroundRefreshPlanner,
  CrossPaneScrollStore,
  LocalScrollModel,
  ScrollFollower,
  ScrollMomentum,
  FlickCarry,
  clearOfLabel,
  detectBandShift,
  FLOATING_ROW,
  floatingRow,
  locateScreen,
  lostOverlap,
  wheelBatches,
} from "termglide/scroll";

const options = { height: 28, rowHeight: 20, scale: 3, now: 0 };
const range = (start: number, length: number) =>
  Array.from({ length }, (_, i) => i + start);
const digest = (hashes: number[], blank?: number) => ({
  hashes,
  nonBlank: hashes.map((x) => x !== blank),
});

test("Grok jump controls are pinned only on a dashboard, not transcript arrows or ordinary stop buttons", () => {
  const bar = "main ~/demo  5k / 300k │ [Dashboard]";
  expect(floatingRow(["", bar, "", "line", "     ▼", "╭──╮"])).toBe(4);
  expect(floatingRow([bar, "line", "  ▼", "working [stop]"])).toBe(2);
  expect(floatingRow([bar, "line", "working [↓][stop]"])).toBe(2);
  expect(floatingRow([bar, "line", "working [stop]"])).toBe(-1);
  expect(floatingRow(["working [↓][stop]"])).toBe(-1);
  expect(floatingRow([bar, "▼", "line", "╭──╮"])).toBe(-1);
});

test("animated dashboard, spinner and footer cannot outvote a short transcript", () => {
  const region = { regionTop: 3, regionBottom: 10 };
  const before = digest([...range(40, 3), ...range(10, 8), ...range(70, 7)]);
  const after = digest([...range(47, 3), ...range(8, 8), ...range(77, 7)]);
  expect(detectBandShift(before, after, { region })).toEqual({
    ...region,
    shiftLines: -2,
  });
  expect(
    detectBandShift(before, after, { region, preferredSign: 1 }),
  ).toBeNull();
});

class App {
  follower: ScrollFollower<number>;
  oldest = 10000;
  newest = -10000;
  drop = false;
  position = 0;
  tick = 0;
  get now() {
    return (this.tick * 1000) / this.hz;
  }
  replies: { time: number; rows: number }[] = [];
  seed = 143n;
  sent = 0;
  constructor(
    readonly hz: number,
    readonly rtt: number,
    public step: number,
    private keep = 0,
    readAhead = false,
  ) {
    this.follower = new ScrollFollower({
      ...options,
      roundTripMs: rtt,
      keep,
      readAhead,
    });
  }
  frame(drag = 0) {
    this.tick++;
    const f = this.follower;
    if (drag) f.drag(drag, this.now);
    const before = this.position;
    while (this.replies.length && this.replies[0].time <= this.now) {
      this.position = Math.max(
        this.newest,
        Math.min(this.oldest, this.position + this.replies.shift()!.rows),
      );
    }
    const shift = this.position - before;
    if (shift) {
      const previous = range(-before, 28);
      const detected = detectBandShift(
        digest(previous),
        digest(range(-this.position, 28)),
        {
          preferredSign: f.preferredSign,
          expectedShift: f.drawn - f.requested,
        },
      );
      if (detected) {
        const shown = f.shown;
        f.redraw(
          -detected.shiftLines,
          shift > 0 ? previous.slice(-shift) : previous.slice(0, -shift),
          28,
          this.now,
        );
        expect(f.shown).toBe(shown);
        if (!this.keep)
          expect(f.above.length + f.below.length).toBeLessThanOrEqual(28);
      } else {
        expect(Math.abs(shift)).toBeGreaterThan(22);
        f.lostOverlap(this.now);
      }
    }
    const wheels = f.frame(this.now);
    this.sent += Math.abs(wheels);
    if (this.drop) return;
    for (const batch of wheelBatches(wheels)) {
      const count = Math.abs(batch);
      this.seed = BigInt.asUintN(64, this.seed * 6364136223846793005n + 1n);
      const jitter = (Number(this.seed >> 32n) / 0xffffffff) * 0.8 - 0.4;
      const time = Math.max(
        this.replies.at(-1)?.time ?? this.now,
        this.now + this.rtt * (1 + jitter),
      );
      const unit = this.step * Math.sign(batch);
      this.replies.push({ time, rows: Math.min(6, count) * unit });
      if (count > 6)
        this.replies.push({ time: time + 2, rows: (count - 6) * unit });
    }
  }
  run(frames: number, drag = 0) {
    for (let i = 0; i < frames; i++) this.frame(drag);
  }
  finish() {
    const f = this.follower;
    for (let i = 0; i < 7 * this.hz && (f.active || this.replies.length); i++)
      this.frame();
    expect(f.active).toBe(false);
    expect(f.inFlight).toBe(false);
    expect(f.offset).toBe(0);
    expect(f.shown).toBe(this.position);
    expect(f.requested).toBe(this.position);
  }
}

for (const hz of [60, 120])
  for (const rtt of [20, 80, 200])
    for (const step of [1, 3]) {
      const scenario = hz + " Hz, " + rtt + " ms, step " + step;
      test("drag and fling follow one curve " + scenario, () => {
        const app = new App(hz, rtt, step);
        const f = app.follower;
        let error = 0;
        for (let i = 0; i < hz * 2; i++) {
          app.frame(8 / hz);
          // Zero blank rows: shown never exceeds drawn + cached coverage.
          expect(f.offset).toBeLessThanOrEqual(f.above.length + 1e-9);
          expect(-f.offset).toBeLessThanOrEqual(f.below.length + 1e-9);
          if (app.now > rtt * 1.5 + 140 && f.drawn > 0)
            error = Math.max(error, Math.abs(f.shown - f.wanted));
          expect(f.offset).toBeLessThanOrEqual(1);
        }
        if (rtt <= 80) expect(error).toBeLessThan(0.1);
        expect(f.rowsPerWheel).toBe(step);
        expect(f.wanted).toBeCloseTo(16, 8);
        f.release(100, app.now);
        let previous = f.shown,
          starved = false,
          worst = 0;
        for (let i = 0; i < hz * 6; i++) {
          app.frame();
          const expected = 66 - 50 * 0.998 ** (app.now - 2000);
          expect(f.shown).toBeGreaterThanOrEqual(previous - 1e-9);
          expect(f.offset).toBeLessThanOrEqual(f.above.length + 1e-9);
          if (expected > app.position + f.above.length) starved = true;
          if (!starved) worst = Math.max(worst, Math.abs(expected - f.shown));
          if (Math.abs(expected - f.shown) < 0.01) starved = false;
          previous = f.shown;
        }
        expect(worst).toBeLessThan(0.1);
        app.finish();
        expect(f.shown).toBe(66);
        expect(f.rowsPerWheel).toBe(step);
      });
      test("touch stops motion through redraws " + scenario, () => {
        const app = new App(hz, rtt, step);
        const f = app.follower;
        f.release(76, 0);
        app.run(hz / 2);
        const stopped = f.shown;
        f.touch(app.now);
        for (let i = 0; i < hz; i++) {
          app.frame();
          expect(f.shown).toBeCloseTo(stopped, 8);
        }
        f.release(0, app.now);
        app.finish();
        expect(f.shown).toBe(Math.round(stopped / step) * step);
      });
      test("reversal and still finger return excess " + scenario, () => {
        const app = new App(hz, rtt, step);
        app.run(hz, 15 / hz);
        const sent = app.sent;
        app.run(4, -0.02);
        expect(app.sent).toBe(sent);
        app.run(2 * hz, -12 / hz);
        app.run(hz);
        expect(app.position).toBe(-9);
        app.follower.release(0, app.now);
        app.finish();
      });
      test("cold fling learns complete bursts " + scenario, () => {
        const app = new App(hz, rtt, step);
        app.follower.release(120, 0);
        app.finish();
        expect(app.follower.rowsPerWheel).toBe(step);
        expect(app.position).toBe(60);
      });
      if (rtt === 200)
        test("release before first redraw " + scenario, () => {
          const app = new App(hz, rtt, step);
          app.run(hz / 10, 30 / hz);
          app.follower.release(0, app.now);
          app.finish();
          expect(app.position).toBe(3);
          expect(app.follower.rowsPerWheel).toBe(step);
        });
      test("steady wheel roll settles " + scenario, () => {
        const app = new App(hz, rtt, step);
        for (let i = 0; i < 8; i++) {
          app.follower.nudge(3, app.now);
          app.run(hz / 20);
        }
        app.finish();
        expect(app.position).toBe(24);
      });
    }

test("boundary and lost redraw stop sending", () => {
  for (const drop of [true, false]) {
    const app = new App(120, 80, 1);
    app.oldest = 7;
    app.drop = drop;
    app.follower.release(180, 0);
    app.run(150);
    const sent = app.sent;
    app.finish();
    expect(app.sent).toBe(sent);
    expect(app.position).toBe(drop ? 0 : 7);
  }
});
test("lost overlap snaps once and keeps moving", () => {
  const f = new ScrollFollower({ ...options, scale: 2, roundTripMs: 100 });
  f.release(200, 0);
  expect(f.frame(20)).toBeGreaterThan(0);
  f.lostOverlap(30);
  expect(f.shown).toBe(f.requested);
  expect(f.offset).toBe(0);
  expect(f.inFlight).toBe(false);
  expect(f.frame(40)).toBeGreaterThan(0);
  expect(f.velocity).toBeGreaterThan(0);
});
test("split redraw keeps wheel size and edge order", () => {
  const f = new ScrollFollower<number>({
    ...options,
    height: 36,
    scale: 2,
    roundTripMs: 80,
  });
  // Warm up with a 1-row redraw so cold-probe capping is lifted.
  f.drag(1, 0);
  expect(f.frame(10)).toBe(1);
  f.redraw(1, [99], 36, 50);
  // Request an 8-row sustained motion and answer it in two split redraws.
  f.nudge(8, 60);
  const first = f.frame(70);
  expect(first).toBeGreaterThanOrEqual(2);
  // Push total requested to 9 (delta 8 from drawn=1).
  f.nudge(8 - first, 70);
  const second = f.frame(75);
  const total = first + second;
  expect(total).toBeGreaterThanOrEqual(6);
  f.redraw(total - 2, range(0, total - 2), 36, 150);
  expect(f.inFlight).toBe(true);
  expect(f.rowsPerWheel).toBe(1);
  f.redraw(2, [total - 2, total - 1], 36, 152);
  expect(f.inFlight).toBe(false);
  expect(f.rowsPerWheel).toBe(1);
  expect(f.below.slice(0, total)).toEqual([
    total - 2,
    total - 1,
    ...range(0, total - 2),
  ]);
});
test("both signs only while opposite wheels outstanding", () => {
  const f = new ScrollFollower({ ...options, scale: 2, roundTripMs: 200 });
  f.drag(1, 10);
  const forward = f.frame(10);
  expect(forward).toBeGreaterThan(0);
  expect(f.preferredSign).toBe(-1);
  f.drag(-1, 20);
  expect(f.frame(20)).toBeLessThan(0);
  expect(f.preferredSign).toBe(0);
  f.redraw(forward, range(0, forward), 28, 210);
  expect(f.preferredSign).toBe(1);
});
test("a smaller wheel is measured again", () => {
  const app = new App(120, 80, 3);
  app.follower.release(60, 0);
  app.finish();
  expect(app.follower.rowsPerWheel).toBe(3);
  app.step = 1;
  // Two independent bursts confirm a gain decrease so a single delayed partial
  // burst cannot falsely halve rowsPerWheel.
  app.follower.release(60, app.now);
  app.finish();
  expect(app.follower.rowsPerWheel).toBe(3);
  app.follower.touch(app.now);
  app.follower.release(60, app.now);
  app.finish();
  expect(app.follower.rowsPerWheel).toBe(1);
  const start = app.position;
  app.follower.touch(app.now);
  app.follower.release(60, app.now);
  app.finish();
  expect(app.position).toBe(start + 30);
});
test("bounded momentum and fractional release", () => {
  const curve = new ScrollMomentum({
    ...options,
    from: 0,
    velocity: 100,
    now: 1000,
    scale: 2,
  });
  expect(curve.destination).toBe(50);
  expect(curve.position(2000)).toBeCloseTo(50 * (1 - 0.998 ** 1000), 9);
  expect(curve.position(5000)).toBeLessThan(50);
  expect(curve.position(5200)).toBe(50);
  expect(
    new ScrollMomentum({ ...options, from: 0, velocity: -10000 }).destination,
  ).toBe(-200);
  const slow = new ScrollMomentum({ ...options, from: 0.7, velocity: -0.9 });
  expect(slow.destination).toBe(1);
  expect(slow.position(60)).toBeCloseTo(1 - 0.3 / Math.E, 9);
  for (const hz of [60, 120]) {
    const app = new App(hz, 80, 1);
    app.frame(0.75);
    app.follower.release(52, app.now);
    app.finish();
    expect(app.position).toBe(27);
  }
});
test("carry only a quick same-way second flick", () => {
  const single = new ScrollMomentum({ ...options, from: 0, velocity: 90 });
  const caught = single.velocity(100);
  function release(speed: number, delay = 40) {
    const carry = new FlickCarry(20);
    carry.catchFlick(caught, 100);
    carry.move(100 + delay);
    return carry.release(speed);
  }
  expect(
    new ScrollMomentum({ ...options, from: 0, velocity: release(90) })
      .destination,
  ).toBeGreaterThan(single.destination);
  expect(release(90)).toBeCloseTo(
    90 + (0.000816 * (caught * 20) ** 1.967) / 20,
    10,
  );
  expect(release(-90)).toBe(-90);
  expect(release(90, 110)).toBe(90);
  expect(release(25)).toBe(25);
});
test("analytic wheel motion preserves velocity through retargeting", () => {
  // With cached coverage, shown follows the analytic WheelMotion 1:1.
  const f = new ScrollFollower<number>({ ...options, above: [1, 2, 3] });
  f.nudge(1, 0);
  expect(f.frame(0)).toBe(1);
  f.frame(40);
  expect(f.shown).toBeCloseTo(1 - 2.28 * Math.exp(-1.28), 10);
  const speed = f.velocity;
  f.nudge(1, 40);
  expect(f.velocity).toBe(speed);
  f.frame(80);
  const other = new ScrollFollower<number>({ ...options, above: [1, 2, 3] });
  other.nudge(1, 0);
  other.nudge(1, 40);
  other.frame(80);
  expect(f.wanted).toBeCloseTo(other.wanted, 10);
  other.frame(300);
  expect(other.wanted).toBe(2);
  // Without cached coverage, shown never reveals a blank row while wanted moves.
  const uncached = new ScrollFollower(options);
  uncached.nudge(-1, 0);
  uncached.frame(240);
  expect(uncached.wanted).toBe(-1);
  expect(uncached.shown).toBe(0);
  const cachedDown = new ScrollFollower<number>({ ...options, below: [10] });
  cachedDown.nudge(-1, 0);
  cachedDown.frame(240);
  expect(cachedDown.shown).toBe(-1);
});
test("signed wheel batches", () => {
  expect(wheelBatches(-19)).toEqual([-8, -8, -3]);
  expect(wheelBatches(6, 3)).toEqual([3, 3]);
  expect(wheelBatches(0)).toEqual([]);
  expect(() => wheelBatches(1, 0)).toThrow();
});

const prompt = range(9001, 7);
const doc = (from: number, n = 44) => range(1000 + from, n);
const detect = (a: number[], b: number[], preferredSign = 0, blank?: number) =>
  detectBandShift(digest(a, blank), digest(b, blank), { preferredSign });
const shift = (
  regionTop: number,
  regionBottom: number,
  shiftLines: number,
) => ({ regionTop, regionBottom, shiftLines });
const prev = doc(100).concat(prompt);
test("pinned prompt, header and changing status", () => {
  const curr = doc(97).concat(prompt);
  for (const sign of [0, -1])
    expect(detect(prev, curr, sign)).toEqual(shift(0, 43, -3));
  expect(detect(prev, curr, 1)).toBeNull();
  const frame = (n: number) => [
    7001,
    7002,
    ...doc(n, 43),
    ...prompt.slice(0, 6),
  ];
  expect(detect(frame(100), frame(104), 1)).toEqual(shift(2, 44, 4));
  expect(
    detect([...prev.slice(0, -1), 8001], [...curr.slice(0, -1), 8002], -1),
  ).toEqual(shift(0, 43, -3));
  for (const n of [-3, 3, 15, -15])
    expect(
      detect(
        [8001, ...doc(100), 9001, ...prompt],
        [8002, ...doc(100 + n), 9002, ...prompt],
        n,
      ),
    ).toEqual(shift(1, 44, n));
});
test("spinner, streaming, identical, tiny and mismatched screens", () => {
  expect(detect(prev, prev.with(43, 5555), -1)).toBeNull();
  const fill = (n: number) => [
    ...doc(100, n),
    ...Array(44 - n).fill(42),
    ...prompt,
  ];
  for (const sign of [-1, 0, 1])
    expect(detect(fill(30), fill(38), sign, 42)).toBeNull();
  expect(detect(prev, doc(500).concat(prompt))).toBeNull();
  expect(detect(prev, doc(101).concat(prompt), -1)).toBeNull();
  expect(detect(prev, prev, -1)).toBeNull();
  expect(detect(range(1, 7), [9, ...range(1, 6)])).toBeNull();
  expect(detect(prev, prev.slice(1))).toBeNull();
});
test("blank or repeated rows alone never match", () => {
  for (const value of [7, 3]) {
    const hashes = range(0, 20).map((x) => (x < 12 ? value : x));
    const nonBlank = hashes.map(() => value === 3);
    expect(
      detectBandShift(
        { hashes, nonBlank },
        { hashes: hashes.with(0, 8).with(11, 9), nonBlank },
      ),
    ).toBeNull();
  }
});
test("blank paragraph gaps and blank rows under headers", () => {
  const frame = (n: number) =>
    range(n, 44)
      .map((x) => (x % 3 === 1 ? 42 : x + 1000))
      .concat(prompt);
  for (const start of [100, 99])
    for (let n = start; n > start - 15; n -= 3) {
      expect(detect(frame(n), frame(n - 3), -1, 42)).toEqual(shift(0, 43, -3));
      expect(detect(frame(n - 3), frame(n), 1, 42)).toEqual(shift(0, 43, 3));
    }
  const header = (n: number) => [7001, 42, ...doc(n, 42), ...prompt];
  expect(detect(header(100), header(97), -1, 42)).toEqual(shift(1, 43, -3));
});
test("coalesced scroll needs six remaining rows", () => {
  const frame = (n: number) => doc(n, 28).concat(prompt);
  for (const n of [22, -22])
    expect(detect(frame(100), frame(100 + n), n)).toEqual(shift(0, 27, n));
  expect(detect(frame(100), frame(123))).toBeNull();
});
test("SwiftTerm app digest with styled lines, gaps and pinned footer", () => {
  const frame = (n: number) =>
    range(n, 17)
      .map((x) => (x % 4 === 3 ? 0 : x))
      .concat(prompt.slice(0, 3));
  expect(detect(frame(100), frame(97), -1, 0)).toEqual(shift(0, 16, -3));
  expect(detect(frame(97), frame(101), 1, 0)).toEqual(shift(0, 16, 4));
  expect(detect(frame(101), frame(101), 0, 0)).toBeNull();
});
test("lost overlap excludes pinned edits and new output", () => {
  const band = doc(100, 28);
  const previous = digest(band.concat(prompt), 0);
  const region = { regionTop: 0, regionBottom: 27 };
  const lost = (rows: number[]) =>
    lostOverlap(previous, digest(rows, 0), -1, region);
  expect(lost(band.concat(doc(30, 7)))).toBe(false);
  expect(lost(doc(101, 28).concat(prompt))).toBe(false);
  expect(lost(band.with(0, 1234).concat(prompt))).toBe(false);
  expect(lost(doc(60, 28).concat(prompt))).toBe(true);
  expect(
    lostOverlap(
      digest([...doc(100, 20), ...Array(8).fill(0), ...prompt], 0),
      previous,
      -1,
      region,
    ),
  ).toBe(false);
});
test("equal evidence prefers outstanding direction", () => {
  const hashes = range(0, 20).map((x) => x % 2);
  for (const expectedShift of [-1, 1])
    expect(
      detectBandShift(digest(hashes), digest(hashes.map((x) => 1 - x)), {
        expectedShift,
      })?.shiftLines,
    ).toBe(expectedShift);
});

test("a paused scroll does not send rows back and forth", () => {
  const f = new ScrollFollower({ ...options, scale: 2, roundTripMs: 250 });
  const replies: { at: number; rows: number }[] = [];
  let up = 0;
  let down = 0;
  // One trackpad step every 160 ms, each ending its own short gesture.
  for (let now = 0; now < 4000; now += 10) {
    if (now < 2400 && now % 160 === 0) {
      if (!f.active || f.velocity === 0) f.touch(now);
      f.drag(2.35, now);
    }
    if (now % 160 === 100) f.release(0, now);
    while (replies.length && replies[0].at <= now)
      f.redraw(replies.shift()!.rows, [], 28, now);
    const wheels = f.frame(now);
    if (wheels) replies.push({ at: now + 250, rows: wheels });
    if (wheels > 0) up += wheels;
    else down -= wheels;
  }
  expect(f.active).toBe(false);
  expect(down).toBeLessThan(up / 3);
});

test("a header that takes or returns a row settles without a timeout", () => {
  for (const extra of [1, -1]) {
    const f = new ScrollFollower({ ...options, scale: 2, roundTripMs: 80 });
    const replies: { at: number; rows: number }[] = [];
    let moved = false;
    let settled = 0;
    f.release(30, 0);
    for (let now = 0; now < 6000 && !settled; now += 10) {
      while (replies.length && replies[0].at <= now)
        f.redraw(replies.shift()!.rows, [], 28, now);
      const wheels = f.frame(now);
      if (wheels) {
        replies.push({ at: now + 80, rows: wheels + (moved ? 0 : extra) });
        moved = true;
      }
      if (now > 100 && !f.active) settled = now;
    }
    expect(f.shown).toBe(f.drawn);
    expect(f.shown).toBe(15);
    // The momentum itself needs 3540 ms.
    expect(settled).toBeGreaterThan(0);
    expect(settled).toBeLessThan(3800);
  }
});

for (const rtt of [20, 80, 200])
  test(`scrolling hard into the bottom stays there, ${rtt} ms`, () => {
    for (const gesture of ["trackpad", "notches", "fling"]) {
      const app = new App(60, rtt, 1);
      app.newest = 0;
      const f = app.follower;
      app.run(120, 0.4);
      f.release(0, app.now);
      app.finish();
      expect(app.position).toBeGreaterThan(40);
      let reached = false;
      let back = 0;
      const push = (frames: number, drag = 0) => {
        for (let i = 0; i < frames; i++) {
          if (gesture === "notches" && drag && i % 3 === 0)
            f.nudge(-3, app.now);
          app.frame(gesture === "notches" ? 0 : drag);
          reached ||= app.position === 0;
          // Once there, the app never leaves the bottom.
          if (reached) back = Math.max(back, app.position);
          expect(f.shown).toBeGreaterThanOrEqual(-1);
        }
      };
      f.touch(app.now);
      push(80, -1.5);
      f.release(gesture === "fling" ? -200 : 0, app.now);
      push(300);
      expect(reached).toBe(true);
      expect(back).toBe(0);
      app.finish();
      expect(app.position).toBe(0);
      // And turning round starts from the bottom at once.
      f.touch(app.now);
      push(60, -1.5);
      app.run(20, 0.5);
      expect(app.position).toBeLessThanOrEqual(14);
      f.release(0, app.now);
      app.finish();
      expect(Math.abs(app.position - 10)).toBeLessThanOrEqual(1);
    }
  });

test("a gesture at a known end does not leave it", () => {
  const f = new ScrollFollower({ ...options, roundTripMs: 80, end: -1 });
  for (let now = 0; now < 2000; now += 16) {
    if (now < 500) f.drag(-1, now);
    else if (now < 520) f.release(0, now);
    f.frame(now);
    expect(f.shown).toBe(0);
  }
  expect(f.end).toBe(-1);
});

/** Frames in which a row shows that nobody has drawn yet. */
function blanks(app: App, frames: number, drag: number) {
  let blank = 0;
  for (let i = 0; i < frames; i++) {
    app.frame(drag);
    const { offset, above, below } = app.follower;
    if (offset > above.length + 0.01 || -offset > below.length + 0.01) blank++;
  }
  return blank;
}

test("remembered rows serve a scroll at once, both ways and in the next gesture", () => {
  for (const rtt of [80, 200]) {
    const app = new App(60, rtt, 1, 500);
    const f = app.follower;
    app.run(180, 0.5);
    f.release(0, app.now);
    app.finish();
    const top = app.position;
    expect(top).toBeGreaterThan(80);
    // All that was passed is remembered below with zero blank rows.
    expect(f.below.length).toBe(top);

    // Down three times as fast as the app could be asked: never blank.
    f.touch(app.now);
    expect(blanks(app, 50, -1.5)).toBe(0);
    expect(f.shown).toBeCloseTo(top - 75, 5);
    f.release(0, app.now);
    app.finish();
    // Scrolling down populated `above` with every row passed; scrolling back
    // up across them is instant and zero-blank.
    expect(f.above.length).toBeGreaterThanOrEqual(70);
    f.touch(app.now);
    expect(blanks(app, 40, 1.5)).toBe(0);
    f.release(0, app.now);
    app.finish();

    // The next gesture has another follower with the same rows.
    const next = new ScrollFollower<number>({
      ...options,
      roundTripMs: rtt,
      now: app.now,
      keep: 500,
      above: f.above,
      below: f.below,
    });
    next.drag(8, app.now);
    next.frame(app.now + 16);
    expect(next.shown).toBe(8);
  }
});

test("strict zero-blank coverage never flashes blank rows regardless of keep", () => {
  const swipe = (keep: number) => {
    const app = new App(60, 200, 1, keep);
    let blank = 0;
    for (const speed of [0.1, 0.2, 0.5, 1, 1, 0.8, 0.5])
      blank += blanks(app, 10, speed);
    app.follower.release(0, app.now);
    app.finish();
    expect(app.position).toBe(41);
    return blank;
  };
  expect(swipe(500)).toBe(0);
  expect(swipe(0)).toBe(0);
});

test("rows remembered past the end are forgotten there", () => {
  const f = new ScrollFollower<number>({
    ...options,
    roundTripMs: 40,
    keep: 500,
    below: range(0, 5),
  });
  for (let now = 0; now < 3000; now += 16) {
    if (now < 400) f.drag(-0.5, now);
    else if (now < 416) f.release(0, now);
    f.frame(now);
  }
  expect(f.end).toBe(-1);
  expect(f.below).toEqual([]);
  expect(f.shown).toBe(0);
});

test("a screen that moved is found again in the remembered text", () => {
  const text = digest([...range(100, 60), 7, 7, 7], 7);
  const screen = (from: number, length = 20) => digest(range(from, length), 7);
  expect(locateScreen(text, screen(130))).toBe(30);
  // New output below the text, and a changed line on the screen.
  expect(locateScreen(text, screen(148))).toBe(48);
  const edited = range(120, 20);
  edited[4] = 9999;
  expect(locateScreen(text, digest(edited, 7))).toBe(20);
  expect(locateScreen(text, screen(158))).toBeNull();
  expect(locateScreen(text, screen(5000))).toBeNull();
});

test("a prompt box with a ticking footer stays out of the band", () => {
  // Rule, prompt, rule, footer. The rules are two rows apart.
  const screen = (first: number, tick: number) =>
    digest([...range(first, 36), 5, 6, 5, tick]);
  for (const rows of [-3, -2, -1, 1, 2, 3])
    expect(
      detectBandShift(screen(100, 7001), screen(100 + rows, 7002)),
    ).toEqual({ regionTop: 0, regionBottom: 35, shiftLines: rows });
  // The same at the top, under a header.
  const headed = (first: number, tick: number) =>
    digest([tick, 5, 6, 5, ...range(first, 36)]);
  for (const rows of [-2, 2])
    expect(
      detectBandShift(headed(100, 7001), headed(100 + rows, 7002)),
    ).toEqual({ regionTop: 4, regionBottom: 39, shiftLines: rows });
});

test("a table that repeats is not taken for a smaller scroll", () => {
  // Every 16 rows only 6 differ, and the footer ticks.
  const row = (n: number) =>
    [1, 6, 8, 10, 12, 14].includes(n % 16) ? 1000 + n : n % 16;
  const screen = (first: number, tick: number) =>
    digest([...range(first, 36).map(row), 500, 501, 500, tick]);
  for (const rows of [-18, -17, -3, 2, 16, 18])
    expect(
      detectBandShift(screen(320, 7001), screen(320 + rows, 7002))?.shiftLines,
    ).toBe(rows);
});

test("a label that comes over the last row is never remembered as text", () => {
  // Claude Code 2.1.358, scrolled up: the label covers half of a line.
  const label = " Jump to bottom (ctrl+end) \u2193 ";
  const line = (i: number) => `Line ${i} ${"word ".repeat(3 + (i % 9))}`;
  const height = 24;
  const screen = (top: number, labelled: boolean) => {
    const rows = range(top, height).map(line);
    if (labelled)
      rows[height - 1] = rows[height - 1]!.padEnd(60).slice(0, 60) + label;
    return [...rows, "", "-".repeat(80), "> ", "-".repeat(80), "  manual mode"];
  };
  const read = (rows: string[]) => {
    const floating = floatingRow(rows);
    return {
      hashes: rows.map((row, i) =>
        i === floating ? FLOATING_ROW : Number(Bun.hash.crc32(row.trimEnd())),
      ),
      nonBlank: rows.map((row) => row.trim() !== ""),
    };
  };
  let top = 377;
  let shown = screen(top, false);
  let band: { regionTop: number; regionBottom: number } | null = null;
  const follower = new ScrollFollower<string>({
    ...options,
    height: height + 1,
    keep: 500,
  });
  let now = 0;
  const draw = (next: string[]) => {
    const clear = band && clearOfLabel(band, floatingRow(next));
    if (band && clear !== band) {
      if (floatingRow(shown) < 0)
        follower.cover(
          shown.slice(clear!.regionBottom + 1, band.regionBottom + 1),
        );
      band = clear;
    }
    const shift = detectBandShift(read(shown), read(next));
    if (shift) {
      band = shift;
      const k = Math.abs(shift.shiftLines);
      const first =
        shift.shiftLines < 0 ? shift.regionBottom - k + 1 : shift.regionTop;
      follower.redraw(
        -shift.shiftLines,
        shown.slice(first, first + k),
        shift.regionBottom - shift.regionTop + 1,
        now,
      );
    }
    shown = next;
    const text = [
      ...follower.above,
      ...shown.slice(band!.regionTop, band!.regionBottom + 1),
      ...follower.below,
    ].filter(Boolean);
    const from = Number(text[0]!.split(" ")[1]);
    expect(text).toEqual(text.map((_, i) => line(from + i)));
  };
  const steps = [-3, -8, -1, -8, -5, -12, 4, 8, -8, -2, 7, 8, 8];
  for (const [i, step] of steps.entries()) {
    follower.nudge(-step, now);
    for (let n = 0; follower.requested === follower.drawn && n < 99; n++)
      follower.frame((now += 8));
    top += step;
    // The label comes in a frame of its own, after two scrolls without it.
    draw(screen(top, i > 1));
    if (i === 1) draw(screen(top, true));
  }
  // Everything that was passed is still there, back to the first row.
  expect(follower.below.filter(Boolean).at(-1)).toBe(line(400));
  expect(follower.above[0]).toBe(line(340));
  expect(floatingRow(["He said Jump to bottom is a label", "> "])).toBe(-1);
});

test("short drag never overshoots or sends speculative reverse wheels", () => {
  const f = new ScrollFollower<number>({
    ...options,
    roundTripMs: 200,
    keep: 500,
  });
  f.drag(1, 0);
  const first = f.frame(16);
  expect(first).toBe(1);
  f.redraw(1, [100], 28, 216);
  f.release(0, 220);
  let reverse = 0;
  let forward = first;
  for (let now = 236; now <= 1500; now += 16) {
    const w = f.frame(now);
    if (w > 0) forward += w;
    if (w < 0) reverse -= w;
  }
  expect(forward).toBe(1);
  expect(reverse).toBe(0);
  expect(f.shown).toBe(1);
  expect(f.active).toBe(false);
});

for (const hz of [60, 120, 240]) {
  test(`retained read-ahead returns behind a motionless viewport at ${hz} Hz`, () => {
    for (const sign of [1, -1]) {
      const app = new App(hz, 80, 1, 500, true);
      const f = app.follower;
      f.nudge(sign * 3, 0);
      app.frame();
      expect(f.requested).toBe(3 * sign);
      let farthest = 0;
      let seen = 0;
      for (let i = 0; i < hz * 3; i++) {
        app.frame();
        farthest = Math.max(farthest, sign * f.drawn);
        expect(sign * f.shown).toBeGreaterThanOrEqual(seen);
        seen = sign * f.shown;
        expect(seen).toBeLessThanOrEqual(3);
        expect(f.offset).toBeLessThanOrEqual(f.above.length);
        expect(-f.offset).toBeLessThanOrEqual(f.below.length);
      }
      expect(farthest).toBeGreaterThanOrEqual(12);
      expect(farthest).toBeLessThan(20);
      expect(f.active).toBe(false);
      expect(f.drawn).toBe(3 * sign);
      expect(f.offset).toBe(0);
      expect((sign > 0 ? f.above : f.below).length).toBe(farthest - 3);
      f.nudge(3 * sign, app.now);
      app.frame();
      expect(sign * f.shown).toBeGreaterThan(3);
    }
  });
}

test("idle probe verifies one wheel, pins zero and restores all available text even at the edge", () => {
  for (const oldest of [0, 1, 5, 500]) {
    const app = new App(120, 80, 1, 500, true);
    app.oldest = oldest;
    const f = app.follower;
    expect(f.prewarm()).toBe(true);
    app.frame();
    expect(f.requested).toBe(1);
    for (let i = 0; i < 500; i++) {
      app.frame();
      expect(f.shown).toBe(0);
      expect(f.wanted).toBe(0);
      expect(-f.offset).toBeLessThanOrEqual(f.below.length);
    }
    const kept = Math.min(oldest, 35);
    expect(f.above).toEqual(range(-kept, kept));
    expect(f.below).toEqual([]);
    expect(f.drawn).toBe(0);
    expect(f.active).toBe(false);
  }
});

test("a sustained wheel pipelines refills over outstanding replies and rides through reading pauses", () => {
  const f = new ScrollFollower<number>({
    ...options,
    height: 46,
    roundTripMs: 220,
    keep: 2000,
    readAhead: true,
    gainVerified: true,
    above: range(-56, 56),
  });
  const pending: { due: number; rows: number }[] = [];
  let pipelined = false;
  let next = 0;
  let notches = 0;
  for (let t = 0; t < 5400; t += 10) {
    const before = f.shown;
    if (t === next && notches < 45) {
      f.nudge(notches < 30 ? 3 : -3, t);
      notches++;
      next += 70 + (notches === 15 ? 350 : notches === 30 ? 400 : 0);
    }
    while (pending.length && pending[0].due <= t) {
      const { rows } = pending.shift()!;
      f.redraw(rows, range(0, Math.abs(rows)), 46, t);
    }
    const wheels = f.frame(t);
    if (wheels) {
      if (t < 2850) expect(wheels).toBeGreaterThan(0);
      if (wheels > 3 && pending.length) pipelined = true;
      pending.push({ due: t + 220, rows: wheels });
    }
    expect(Math.abs(f.requested - f.drawn)).toBeLessThanOrEqual(38);
    expect(f.shown).toBeCloseTo(f.wanted, 6);
    expect(Math.abs(f.shown - before)).toBeLessThan(0.7);
  }
  expect(pipelined).toBe(true);
  expect(f.active).toBe(false);
  expect(f.drawn).toBe(45);
});

test("a delayed first redraw releases the deficit from rest, not in one jump", () => {
  const f = new ScrollFollower<number>({
    ...options,
    height: 46,
    roundTripMs: 250,
    gainVerified: true,
  });
  f.nudge(18, 0);
  for (let t = 0; t <= 256; t += 16) f.frame(t);
  expect(f.shown).toBe(0);
  f.redraw(18, range(0, 18), 46, 257);
  for (let t = 272; t <= 1200; t += 16) {
    const before = f.shown;
    f.frame(t);
    expect(f.shown - before).toBeLessThan(t === 272 ? 0.25 : 1.6);
    expect(f.shown).toBeGreaterThanOrEqual(before);
  }
  expect(f.shown).toBe(18);
});

test("a wheel takes over a pinned in-flight probe without resetting the origin", () => {
  const app = new App(120, 80, 1, 500, true);
  const f = app.follower;
  f.prewarm();
  app.run(18);
  expect(f.drawn).toBeGreaterThan(0);
  f.nudge(3, app.now);
  app.frame();
  expect(f.shown).toBeGreaterThan(0);
  app.finish();
  expect(f.shown).toBe(3);
  expect(f.above.length).toBeGreaterThan(0);
});

test("read-ahead learns high gain on a jittery link before a bounded refill", () => {
  for (const gain of [1, 3, 6]) {
    const app = new App(120, 850, gain, 500, true);
    const f = app.follower;
    expect(f.prewarm()).toBe(true);
    app.frame();
    expect(f.correction).toBe(-1);
    for (let i = 0; i < 900; i++) {
      app.frame();
      expect(f.shown).toBe(0);
      expect(f.requested).toBeLessThanOrEqual(gain === 1 ? 35 : 12);
      expect(Math.abs(f.requested - f.drawn)).toBeLessThan(20);
      if (app.position === 0 && !f.gainVerified) expect(app.sent).toBe(1);
    }
    expect(f.rowsPerWheel).toBe(gain);
    expect(f.drawn).toBe(0);
    expect(f.correction).toBe(0);
    const kept = gain === 1 ? 35 : 12;
    expect(f.above).toEqual(range(-kept, kept));
    expect(f.active).toBe(false);
  }
});

test("a partial last wheel at the real top doesn't move the pinned viewport or teach a lower gain", () => {
  for (const gain of [3, 6]) {
    for (const oldest of [6, 7, 8, 11]) {
      const app = new App(120, 80, gain, 500, true);
      app.oldest = oldest;
      app.newest = 0;
      const f = app.follower;
      f.prewarm();
      for (let i = 0; i < 500; i++) {
        app.frame();
        expect(f.shown).toBe(0);
      }
      expect(f.active).toBe(false);
      expect(f.rowsPerWheel).toBe(gain);
      expect(f.above).toEqual(range(-oldest, oldest));
    }
  }
});

test("a verified refill can be interrupted without undoing the notch or probing through known newer rows", () => {
  const f = new ScrollFollower<number>({
    ...options,
    gainVerified: true,
    readAhead: true,
    keep: 500,
  });
  f.nudge(3, 0);
  const wheels = f.frame(16);
  expect(wheels).toBeGreaterThan(3);
  expect(f.correction).toBe(3 - wheels);
  f.redraw(wheels, range(28 - wheels, wheels), 28, 50);
  expect(f.correction).toBe(3 - wheels);
  f.disableReadAhead();
  expect(f.frame(500)).toBe(3 - wheels);
  const back = new ScrollFollower<number>({
    ...options,
    gainVerified: true,
    readAhead: true,
    keep: 500,
    below: [1, 2, 3],
  });
  back.nudge(-3, 0);
  expect(back.frame(16)).toBe(-3);
  back.redraw(-3, [10, 11, 12], 28, 50);
  expect(back.frame(60)).toBe(0);
  expect(back.frame(500)).toBe(0);
});

test("partial speculative replies stop at the user's target, with no probes at a known end or after loss", () => {
  const app = new App(60, 60, 1, 500, true);
  app.oldest = 7;
  const f = app.follower;
  f.nudge(3, 0);
  app.finish();
  expect(f.above).toEqual(range(-7, 4));
  expect(f.shown).toBe(3);
  for (const extra of [
    { end: 1 },
    { readAhead: false },
    { keep: 0 },
    { above: [42] },
    { below: [42] },
  ]) {
    const disabled = new ScrollFollower({
      ...options,
      readAhead: true,
      keep: 500,
      ...extra,
    });
    expect(disabled.prewarm()).toBe(false);
    expect(disabled.frame(0)).toBe(0);
  }
  const next = new ScrollFollower({ ...options, readAhead: true, keep: 500 });
  next.prewarm();
  next.frame(0);
  next.lostOverlap(60);
  expect(next.frame(80)).toBe(0);
  expect(next.gainVerified).toBe(false);
  expect(next.active).toBe(false);
});

test("high-latency jittery link (800ms-1400ms RTT) settles without bouncing or dropping late replies", () => {
  // Explicit 800..1400ms RTT distribution (base 1100ms +/- 300ms deterministic jitter).
  const f = new ScrollFollower<number>({
    height: 28,
    rowHeight: 20,
    scale: 3,
    now: 0,
    roundTripMs: 1100,
    keep: 500,
  });
  const replies: Array<{ at: number; rows: number }> = [];
  let position = 0;
  let seq = 0;
  f.release(40, 0);
  let previous = 0;
  for (let now = 0; now <= 25_000; now += 16) {
    while (replies.length && replies[0]!.at <= now) {
      const reply = replies.shift()!;
      const exited = range(position, Math.abs(reply.rows));
      position += reply.rows;
      f.redraw(reply.rows, exited, 28, now);
    }
    const wheels = f.frame(now);
    if (wheels) {
      const jitter = 800 + ((seq++ * 137) % 601); // 800ms..1400ms inclusive
      replies.push({ at: now + jitter, rows: wheels });
    }
    // Never reverse/bounce backward during a forward fling under high RTT.
    expect(f.shown).toBeGreaterThanOrEqual(previous - 1e-9);
    // Strict zero-blank coverage at all times.
    expect(f.offset).toBeLessThanOrEqual(f.above.length + 1e-9);
    previous = f.shown;
    if (now > 4_000 && !f.active && replies.length === 0) break;
  }
  expect(f.active).toBe(false);
  expect(f.shown).toBe(position);
  expect(position).toBe(20);
});

test("compact 8-row band with keep > 0 never deadlocks", () => {
  const f = new ScrollFollower<number>({
    height: 8,
    rowHeight: 20,
    scale: 2,
    now: 0,
    roundTripMs: 80,
    keep: 500,
    above: [10, 11, 12],
  });
  f.drag(1, 0);
  f.release(0, 16);
  const wheels = f.frame(16);
  expect(wheels).toBe(1);
  f.redraw(1, [20], 8, 96);
  for (let now = 112; now <= 500; now += 16) f.frame(now);
  expect(f.active).toBe(false);
  expect(f.offset).toBe(0);
  expect(f.shown).toBe(1);
});

test("locateScreen refuses ambiguous repeated blocks far from prior anchor", () => {
  const block = range(100, 12);
  const repeated = digest([...block, 999, ...block, 998, ...block]);
  // Far from any copy: ambiguous -> returns null instead of mis-anchoring.
  expect(locateScreen(repeated, digest(block), 500)).toBeNull();
  // Clearly anchored right at the second copy: unambiguous -> returns 13.
  expect(locateScreen(repeated, digest(block), 13)).toBe(13);
});

test("LocalScrollModel clamps boundaries cleanly and reverses immediately", () => {
  const model = new LocalScrollModel({
    rows: 24,
    total: 100,
    top: 2,
    rowHeight: 20,
    scale: 2,
    now: 0,
    availableStart: 0,
    availableEnd: 100,
  });
  // Drag 1.25 rows toward top (top 2 -> 0.75) and release: settles cleanly at 1,
  // never diverges or bounces 2 -> 0 -> 2.
  model.touch(0);
  model.drag(1.25, 16);
  model.release(0, 32);
  for (let now = 48; now <= 600; now += 16) model.frame(now);
  expect(model.frame(616).shownTop).toBe(1);

  // Push hard past top=0, then immediately reverse 1 row down: zero eaten remainder.
  model.touch(700);
  model.drag(20, 716);
  expect(model.frame(716).shownTop).toBe(0);
  model.drag(-1, 732);
  expect(model.wanted).toBe(1);
  expect(model.frame(732).shownTop).toBeGreaterThan(0);

  // Strict coverage clamping: never exposes uncached rows.
  const partial = new LocalScrollModel({
    rows: 24,
    total: 200,
    top: 176,
    rowHeight: 20,
    scale: 2,
    now: 0,
    availableStart: 150,
    availableEnd: 200,
  });
  partial.touch(0);
  partial.drag(40, 16); // wants top=136, but only [150, 200) is cached!
  const f = partial.frame(16);
  expect(f.shownTop).toBeGreaterThanOrEqual(150);
  // Prefetch range requests >= 2x screen height (48+ rows) above viewport.
  const pre = partial.prefetchRange(200, 2);
  expect(pre.needed).toBe(true);
  expect(pre.lowWatermark).toBeGreaterThanOrEqual(48);
  expect(pre.highWatermark).toBeGreaterThanOrEqual(72);
  expect(pre.start).toBeLessThanOrEqual(150 - 48);
});

test("CrossPaneScrollStore preserves, re-anchors, refreshes passively, and evicts LRU", () => {
  const store = new CrossPaneScrollStore<number>({
    maxPanes: 2,
    maxTotalRows: 120,
    maxRowsPerPane: 60,
  });
  const makeEntry = (base: number, now: number) => ({
    cols: 80,
    rows: 24,
    band: { regionTop: 0, regionBottom: 15 },
    rowsPerWheel: 3,
    end: 0,
    above: range(base, 15),
    aboveHashes: range(base, 15),
    aboveNonBlank: Array(15).fill(true),
    screen: range(base + 15, 16),
    screenHashes: range(base + 15, 16),
    screenNonBlank: Array(16).fill(true),
    below: range(base + 31, 10),
    belowHashes: range(base + 31, 10),
    belowNonBlank: Array(10).fill(true),
    lastUsedAt: now,
    lastRefreshedAt: now,
  });
  expect(store.save("pane-a", makeEntry(1000, 100))).toEqual([]);
  expect(store.save("pane-b", makeEntry(2000, 200))).toEqual([]);

  // Return to pane-a after it shifted down by 4 rows while inactive.
  const shiftedScreen = [...range(1019, 16), ...range(9000, 8)];
  const restored = store.restore("pane-a", digest(shiftedScreen), 80, 24, 300);
  expect(restored).not.toBeNull();
  expect(restored!.rowsPerWheel).toBe(3);
  expect(restored!.above).toEqual(range(1000, 19));
  expect(restored!.below).toEqual(range(1035, 6));

  // Column mismatch invalidates cleanly.
  expect(
    store.restore("pane-a", digest(shiftedScreen), 100, 24, 310),
  ).toBeNull();

  // Adding pane-c evicts LRU pane-b (since pane-a was just touched) and returns its rows.
  const evicted = store.save("pane-c", makeEntry(3000, 400));
  expect(evicted.length).toBe(41);
  expect(store.has("pane-b")).toBe(false);
  expect(store.has("pane-a")).toBe(true);
  expect(store.has("pane-c")).toBe(true);
});

test("BackgroundRefreshPlanner pauses while busy, bounds concurrency, and prioritizes active neighbors", () => {
  const planner = new BackgroundRefreshPlanner();
  const candidates = [
    {
      key: "active",
      active: true,
      visible: true,
      lastUsedAt: 5000,
      lastActivityAt: 5000,
      lastRefreshedAt: 0,
      cached: false,
    },
    {
      key: "split",
      active: false,
      visible: true,
      lastUsedAt: 4000,
      lastActivityAt: 1000,
      lastRefreshedAt: 0,
      cached: false,
    },
    {
      key: "neighbor",
      active: false,
      adjacent: true,
      lastUsedAt: 3000,
      lastActivityAt: 2000,
      lastRefreshedAt: 0,
      cached: false,
    },
    {
      key: "stale-active",
      active: false,
      lastUsedAt: 2000,
      lastActivityAt: 2500,
      lastRefreshedAt: 1000,
      cached: true,
    },
  ];
  // Zero refreshes while user is scrolling/typing.
  expect(
    planner.plan(candidates, {
      now: 6000,
      userBusy: true,
      lowBandwidth: false,
      rttMs: 40,
      inFlightCount: 0,
    }),
  ).toEqual([]);
  // Fast link: up to 2 concurrent, split first then neighbor.
  expect(
    planner.plan(candidates, {
      now: 6000,
      userBusy: false,
      lowBandwidth: false,
      rttMs: 40,
      inFlightCount: 0,
    }),
  ).toEqual(["split", "neighbor"]);
  // Slow/high-RTT link: capped to 1 concurrent.
  expect(
    planner.plan(candidates, {
      now: 6000,
      userBusy: false,
      lowBandwidth: false,
      rttMs: 350,
      inFlightCount: 0,
    }),
  ).toEqual(["split"]);
  // History budget always >= 2x screen height.
  expect(
    BackgroundRefreshPlanner.historyBudget(60, false, 60),
  ).toBeGreaterThanOrEqual(180);
  expect(
    BackgroundRefreshPlanner.historyBudget(60, true, 60),
  ).toBeGreaterThanOrEqual(120);
  expect(
    BackgroundRefreshPlanner.historyBudget(50, false, 400),
  ).toBeGreaterThanOrEqual(200);
});

test("P1 #1: boundary 1 or 2 rows short stops with bounded probes and settles cleanly", () => {
  for (const shortfall of [1, 2]) {
    const f = new ScrollFollower<number>({
      ...options,
      roundTripMs: 60,
      keep: 500,
    });
    const wanted = shortfall + 1;
    f.drag(wanted, 0);
    f.release(0, 0);
    const initial = f.frame(0);
    expect(initial).toBe(wanted);
    // App only had 1 row available (short by 1 or 2 rows), then stops answering.
    f.redraw(1, [1], 28, 60);
    let extraRequests = 0;
    for (let now = 76; now <= 10_000; now += 16) {
      const w = f.frame(now);
      if (w !== 0) extraRequests++;
    }
    expect(extraRequests).toBeLessThanOrEqual(1);
    expect(f.active).toBe(false);
    expect(f.inFlight).toBe(false);
    expect(f.offset).toBe(0);
    expect(f.shown).toBe(1);
    expect(f.end).toBe(1);
  }
});

test("P1 #2: delayed wheel-gain increase after motion ends never strands visual offset", () => {
  const f = new ScrollFollower<number>({
    ...options,
    roundTripMs: 60,
    keep: 500,
  });
  // 1-row gesture against a 3-row-per-wheel application.
  f.nudge(1, 0);
  const w0 = f.frame(0);
  expect(w0).toBe(1);
  // Advance until the short WheelMotion finishes before the app answers.
  for (let now = 16; now <= 200; now += 16) f.frame(now);
  // App replies with 3 rows (gain = 3).
  f.redraw(3, [1, 2, 3], 28, 220);
  let position = 3;
  const replies: { at: number; rows: number }[] = [];
  for (let now = 236; now <= 5000; now += 16) {
    while (replies.length && replies[0]!.at <= now) {
      const rows = replies.shift()!.rows;
      position += rows;
      f.redraw(rows, rows > 0 ? [10, 11, 12] : [20, 21, 22], 28, now);
    }
    const w = f.frame(now);
    if (w) replies.push({ at: now + 60, rows: w * 3 });
  }
  expect(f.rowsPerWheel).toBe(3);
  expect(f.active).toBe(false);
  expect(f.offset).toBe(0);
  expect(f.shown).toBe(position);
  expect(f.drawn).toBe(position);
});

test("P1 #3: sudden 60ms -> 900ms latency spike accepts late redraw without reversal and never permanently disables scrolling", () => {
  const f = new ScrollFollower<number>({
    ...options,
    roundTripMs: 60,
    keep: 500,
  });
  f.drag(4, 0);
  f.release(0, 0);
  const sent = f.frame(0);
  expect(sent).toBeGreaterThan(0);
  // Advance past endWait (~600ms) with no response yet.
  for (let now = 16; now <= 700; now += 16) f.frame(now);
  expect(f.end).toBe(1);
  expect(f.acceptsRedraw(900)).toBe(true);
  expect(f.preferredSign).toBe(-1);

  // Legitimate 900ms late redraw arrives after timeout!
  f.redraw(4, [1, 2, 3, 4], 28, 900);
  expect(f.end).toBe(0);
  expect(f.estimatedRttMs).toBeGreaterThan(250);
  let reverse = 0;
  for (let now = 916; now <= 2500; now += 16) {
    const w = f.frame(now);
    if (w < 0) reverse -= w;
  }
  expect(reverse).toBe(0);
  expect(f.active).toBe(false);
  expect(f.shown).toBe(4);
  expect(f.drawn).toBe(4);

  // Even if a packet is genuinely lost and never arrives, stale end expires on a
  // later gesture so scrolling in that direction is never permanently locked.
  const lost = new ScrollFollower<number>({
    ...options,
    roundTripMs: 60,
    keep: 500,
  });
  lost.nudge(2, 0);
  expect(lost.frame(0)).toBeGreaterThan(0);
  for (let now = 16; now <= 800; now += 16) lost.frame(now);
  expect(lost.end).toBe(1);
  // After cooldown, a fresh gesture probes again.
  lost.nudge(2, 4000);
  expect(lost.frame(4016)).toBeGreaterThan(0);
});

test("P1 #4: partial delivery of a multi-wheel burst does not falsely drop learned gain", () => {
  const f = new ScrollFollower<number>({
    ...options,
    roundTripMs: 60,
    rowsPerWheel: 3,
    keep: 500,
  });
  // Request 3 wheels (9 rows at known gain = 3).
  f.nudge(9, 0);
  let sent = 0;
  for (let now = 0; now <= 64; now += 16) {
    const w = f.frame(now);
    if (w) sent += w;
  }
  expect(sent).toBe(3);
  // Only the first wheel's 3-row redraw arrives at t=40ms; remaining 2 wheels still pending.
  f.redraw(3, [1, 2, 3], 28, 40);
  let extraSent = 0;
  for (let now = 80; now <= 260; now += 16) {
    const w = f.frame(now);
    if (w) extraSent += w;
  }
  expect(f.rowsPerWheel).toBe(3);
  expect(extraSent).toBe(0);
  // Remaining 6 rows arrive late on a jittery connection.
  f.redraw(6, [4, 5, 6, 7, 8, 9], 28, 270);
  for (let now = 286; now <= 1000; now += 16) f.frame(now);
  expect(f.rowsPerWheel).toBe(3);
  expect(f.shown).toBe(9);
  expect(f.active).toBe(false);
});

test("P1 #5: cold probe preserves overlap even at max gain 6, and compact 8-row panes detect gains 2-4", () => {
  // 28-row band with unknown gain = 6: cold probe must not lose band overlap!
  const f = new ScrollFollower<number>({
    height: 28,
    rowHeight: 20,
    scale: 2,
    now: 0,
    roundTripMs: 60,
  });
  f.release(200, 0);
  const coldWheels = f.frame(16);
  expect(coldWheels).toBeGreaterThanOrEqual(1);
  expect(coldWheels * 6).toBeLessThanOrEqual(28 - 6);
  const prev28 = digest(range(100, 28));
  const next28 = digest(range(100 - coldWheels * 6, 28));
  const detected28 = detectBandShift(prev28, next28, { preferredSign: -1 });
  expect(detected28).not.toBeNull();
  expect(detected28!.shiftLines).toBe(-coldWheels * 6);

  // 8-row compact split pane: detectBandShift measures gains 1, 2, 3, and 4 cleanly.
  for (const gain of [1, 2, 3, 4]) {
    const prev8 = digest(range(500, 8));
    const next8 = digest(range(500 - gain, 8));
    const det = detectBandShift(prev8, next8, { preferredSign: -1 });
    expect(det).toEqual({
      regionTop: 0,
      regionBottom: 7,
      shiftLines: -gain,
    });
  }
  // 8-row band with gain 6 has only 2 overlapping rows: returns null and lostOverlap reports true.
  const prev8g6 = digest(range(500, 8));
  const next8g6 = digest(range(494, 8));
  expect(detectBandShift(prev8g6, next8g6, { preferredSign: -1 })).toBeNull();
  expect(lostOverlap(prev8g6, next8g6, -1)).toBe(true);
});

test("P2 #11: wheel notch at cached end does not start an endless animation", () => {
  const f = new ScrollFollower<number>({ ...options, end: 1 });
  f.nudge(3, 0);
  expect(f.frame(0)).toBe(0);
  expect(f.frame(2000)).toBe(0);
  expect(f.active).toBe(false);
});

test("P2 #12: strict zero-blank coverage holds synchronously inside redraw() on height change", () => {
  const f = new ScrollFollower<number>({
    ...options,
    above: range(1, 12),
    keep: 500,
  });
  f.drag(9, 0);
  f.frame(16);
  expect(f.offset).toBe(9);
  // Band height changes during redraw, wiping cached rows: offset must clamp immediately!
  f.redraw(1, [99], 24, 60);
  expect(f.above.length).toBe(0);
  expect(f.offset).toBeLessThanOrEqual(f.above.length);
  expect(-f.offset).toBeLessThanOrEqual(f.below.length);
});

test("P2 #13: fresh LocalScrollModel whole-row drag enters dragging state and preserves velocity", () => {
  const model = new LocalScrollModel({
    rows: 24,
    total: 100,
    top: 48,
    rowHeight: 20,
    scale: 2,
    now: 0,
    availableStart: 0,
    availableEnd: 100,
  });
  model.drag(2, 16);
  const frame = model.frame(16);
  expect(frame.active).toBe(true);
  expect(frame.velocity).toBeGreaterThan(0);
  expect(frame.shownTop).toBe(46);
});

test("P2 #18 & P3 #29: CrossPaneScrollStore updatePassive preserves styled rows and save() strictly enforces total/per-pane limits", () => {
  const store = new CrossPaneScrollStore<string>({
    maxPanes: 4,
    maxTotalRows: 100,
    maxRowsPerPane: 100,
  });
  const makeStyled = (base: number, aboveN: number, belowN: number) => ({
    cols: 80,
    rows: 24,
    band: { regionTop: 0, regionBottom: 23 },
    rowsPerWheel: 3,
    end: 0,
    above: range(base, aboveN).map((n) => `styled-${n}`),
    aboveHashes: range(base, aboveN),
    aboveNonBlank: Array(aboveN).fill(true),
    screen: range(base + aboveN, 24).map((n) => `styled-${n}`),
    screenHashes: range(base + aboveN, 24),
    screenNonBlank: Array(24).fill(true),
    below: range(base + aboveN + 24, belowN).map((n) => `styled-${n}`),
    belowHashes: range(base + aboveN + 24, belowN),
    belowNonBlank: Array(belowN).fill(true),
    lastUsedAt: 100,
    lastRefreshedAt: 100,
  });
  // P3 #29: 50 above + 24 screen + 50 below = 124 > maxTotalRows (100) -> must trim to <= 100 and return evicted rows!
  const evicted = store.save("p1", makeStyled(1000, 50, 50));
  expect(evicted.length).toBe(24);
  expect(store.rowCount).toBeLessThanOrEqual(100);

  // P2 #18: exact match passive update preserves styled rows without running locateScreen.
  const plainSame = range(1050, 24).map((n) => `plain-${n}`);
  expect(
    store.updatePassive("p1", plainSame, digest(range(1050, 24)), 80, 24, 200),
  ).toEqual([]);
  expect(store.peek("p1")!.screen[0]).toBe("styled-1050");

  // P2 #18: unaligned passive preview leaves valid transcript intact (no zombie empty entry!).
  const unrelated = range(9000, 24).map((n) => `plain-${n}`);
  expect(
    store.updatePassive("p1", unrelated, digest(range(9000, 24)), 80, 24, 300),
  ).toEqual([]);
  expect(store.peek("p1")!.above.length).toBeGreaterThan(0);
  expect(store.peek("p1")!.screen[0]).toBe("styled-1050");

  // P2 #18: shifted passive update re-anchors AND preserves styled rows for matched hashes.
  const shifted = range(1054, 24).map((n) => `plain-${n}`);
  store.updatePassive("p1", shifted, digest(range(1054, 24)), 80, 24, 400);
  expect(store.peek("p1")!.screen[0]).toBe("styled-1054");

  // P2 #18: incompatible geometry deletes entry completely instead of leaving empty zombie.
  const dropped = store.updatePassive(
    "p1",
    plainSame,
    digest(range(1050, 24)),
    100,
    24,
    500,
  );
  expect(dropped.length).toBeGreaterThan(0);
  expect(store.has("p1")).toBe(false);
  expect(store.rowCount).toBe(0);
});

test("P2 #22: BackgroundRefreshPlanner enforces failure backoff, activity cooldown, and fairness aging", () => {
  const planner = new BackgroundRefreshPlanner();
  // A repeatedly failing pane enters backoff and cannot monopolize ticks.
  const pickedAfterFail = planner.plan(
    [
      {
        key: "failing-split",
        active: false,
        visible: true,
        lastUsedAt: 90_000,
        lastActivityAt: 85_000,
        lastRefreshedAt: 0,
        lastAttemptedAt: 90_000,
        failureCount: 2,
        cached: false,
      },
      {
        key: "healthy-other",
        active: false,
        lastUsedAt: 10_000,
        lastActivityAt: 10_000,
        lastRefreshedAt: 10_000,
        cached: true,
      },
    ],
    {
      now: 100_000,
      userBusy: false,
      lowBandwidth: false,
      rttMs: 40,
      inFlightCount: 0,
    },
  );
  expect(pickedAfterFail).toEqual(["healthy-other"]);

  // Fairness aging lets a long-neglected pane overtake a freshly-refreshed adjacent pane.
  const fairPick = planner.plan(
    [
      {
        key: "adjacent",
        active: false,
        adjacent: true,
        lastUsedAt: 200_000,
        lastActivityAt: 196_000,
        lastRefreshedAt: 185_000,
        lastAttemptedAt: 185_000,
        cached: true,
      },
      {
        key: "starved",
        active: false,
        lastUsedAt: 10_000,
        lastActivityAt: 10_000,
        lastRefreshedAt: 10_000,
        cached: true,
      },
    ],
    {
      now: 200_000,
      userBusy: false,
      lowBandwidth: true, // 1 slot
      rttMs: 40,
      inFlightCount: 0,
    },
  );
  // On lowBandwidth, only panes with new activity or visible splits refresh if cached,
  // so verify fairness aging on normal bandwidth with 1 slot (inFlightCount=1):
  const fairNormal = planner.plan(
    [
      {
        key: "adjacent",
        active: false,
        adjacent: true,
        lastUsedAt: 200_000,
        lastActivityAt: 196_000,
        lastRefreshedAt: 185_000,
        lastAttemptedAt: 185_000,
        cached: true,
      },
      {
        key: "starved",
        active: false,
        lastUsedAt: 10_000,
        lastActivityAt: 10_000,
        lastRefreshedAt: 10_000,
        cached: true,
      },
    ],
    {
      now: 200_000,
      userBusy: false,
      lowBandwidth: false,
      rttMs: 40,
      inFlightCount: 1,
    },
  );
  expect(fairNormal).toEqual(["starved"]);
  expect(fairPick).toEqual(["adjacent"]);
});

test("regression #1: stale wheel gain=3 against 1-row app learns gain=1 across two notches without speculative duplicate wheels", () => {
  const f = new ScrollFollower<number>({
    height: 28,
    rowHeight: 20,
    scale: 2,
    now: 0,
    roundTripMs: 60,
    rowsPerWheel: 3,
    keep: 500,
  });
  const replies: Array<{ at: number; rows: number }> = [];
  let wheelsSent = 0;
  let position = 0;
  f.nudge(3, 0);
  let secondNudgeSent = false;
  for (let now = 0; now <= 60_000; now += 16) {
    if (!secondNudgeSent && now >= 1000 && !f.active && replies.length === 0) {
      // First isolated notch settled cleanly at 1 row without firing a speculative
      // duplicate wheel; a second independent user notch confirms gain=1.
      expect(wheelsSent).toBe(1);
      expect(position).toBe(1);
      expect(f.rowsPerWheel).toBe(3);
      secondNudgeSent = true;
      f.nudge(3, now);
    }
    while (replies.length && replies[0]!.at <= now) {
      const r = replies.shift()!;
      const exited = range(position, Math.abs(r.rows));
      position += r.rows;
      f.redraw(r.rows, exited, 28, now);
    }
    const w = f.frame(now);
    if (w) {
      wheelsSent += Math.abs(w);
      replies.push({ at: now + 64, rows: w * 1 });
    }
    if (secondNudgeSent && now > 2000 && !f.active && replies.length === 0)
      break;
  }
  expect(f.rowsPerWheel).toBe(1);
  expect(f.active).toBe(false);
  expect(wheelsSent).toBe(4);
  expect(position).toBe(4);
});

test("regression #2: lost overlap on 8-row split pane moving 6 rows/wheel terminates cleanly", () => {
  const f = new ScrollFollower<number>({
    height: 8,
    rowHeight: 20,
    scale: 2,
    now: 0,
    roundTripMs: 60,
    rowsPerWheel: 1,
    keep: 500,
  });
  const replies: Array<{ at: number; rows: number }> = [];
  let wheelsSent = 0;
  let overlapLosses = 0;
  f.release(5, 0);
  for (let now = 0; now <= 60_000; now += 16) {
    while (replies.length && replies[0]!.at <= now) {
      replies.shift();
      // 8-row pane moving 6 rows/wheel leaves 2 overlapping rows (< 4 required).
      overlapLosses++;
      f.lostOverlap(now);
    }
    const w = f.frame(now);
    if (w) {
      wheelsSent += Math.abs(w);
      replies.push({ at: now + 64, rows: w * 6 });
    }
    if (now > 500 && !f.active && replies.length === 0) break;
  }
  expect(f.active).toBe(false);
  expect(wheelsSent).toBeLessThanOrEqual(3);
  expect(overlapLosses).toBeLessThanOrEqual(3);
});

test("regression #3: persisted endAt expires across recreated followers instead of resetting each gesture", () => {
  const f1 = new ScrollFollower<number>({
    height: 28,
    rowHeight: 20,
    scale: 2,
    now: 0,
    roundTripMs: 60,
    keep: 500,
  });
  f1.nudge(1, 0);
  expect(f1.frame(0)).toBe(1);
  for (let now = 16; now <= 800; now += 16) f1.frame(now);
  expect(f1.end).toBe(1);
  const recordedEndAt = f1.endAt;
  expect(recordedEndAt).not.toBeNull();
  if (recordedEndAt === null) throw new Error("expected recordedEndAt");
  expect(recordedEndAt).toBeGreaterThan(0);

  // Reconstruct follower 4 seconds later preserving original endAt: boundary expires cleanly.
  const f2 = new ScrollFollower<number>({
    height: 28,
    rowHeight: 20,
    scale: 2,
    now: recordedEndAt + 4_000,
    roundTripMs: 60,
    end: f1.end,
    endAt: recordedEndAt,
    keep: 500,
  });
  f2.nudge(1, recordedEndAt + 4_000);
  expect(f2.frame(recordedEndAt + 4_000)).toBe(1);
  expect(f2.end).toBe(0);
});

test("regression #4: multi-wheel partial multiple (6 of 9 rows at 64ms, final 3 at 560ms) keeps gain=3 with 0 duplicate wheels", () => {
  const f = new ScrollFollower<number>({
    height: 28,
    rowHeight: 20,
    scale: 2,
    now: 0,
    roundTripMs: 60,
    rowsPerWheel: 3,
    keep: 500,
  });
  f.nudge(9, 0);
  expect(f.frame(0)).toBe(3);
  let extraSent = 0;
  for (let now = 16; now <= 544; now += 16) {
    if (now === 64) f.redraw(6, range(0, 6), 28, now);
    extraSent += Math.abs(f.frame(now));
  }
  expect(f.rowsPerWheel).toBe(3);
  expect(extraSent).toBe(0);
  f.redraw(3, range(6, 3), 28, 560);
  for (let now = 576; now <= 1500; now += 16) {
    extraSent += Math.abs(f.frame(now));
  }
  expect(f.rowsPerWheel).toBe(3);
  expect(extraSent).toBe(0);
  expect(f.shown).toBe(9);
  expect(f.active).toBe(false);
});

test("regression #24: BackgroundRefreshPlanner refreshes all 25 unvisited inactive sibling panes without starvation", () => {
  const planner = new BackgroundRefreshPlanner();
  const panes = Array.from({ length: 25 }, (_, i) => ({
    key: `pane-${i}`,
    active: false,
    visible: i === 0,
    adjacent: i === 1,
    lastUsedAt: 1000 + i * 100,
    lastActivityAt: 1000 + i * 100,
    lastRefreshedAt: 0,
    firstEligibleAt: 10_000,
    cached: false,
  }));
  const refreshed = new Set<string>();
  for (let tick = 0; tick < 180; tick++) {
    const now = 10_000 + tick * 8_000;
    const picks = planner.plan(panes, {
      now,
      userBusy: false,
      lowBandwidth: false,
      rttMs: 40,
      inFlightCount: 0,
    });
    for (const key of picks) {
      refreshed.add(key);
      const p = panes.find((item) => item.key === key)!;
      p.cached = true;
      p.lastRefreshedAt = now;
    }
  }
  expect(refreshed.size).toBe(25);
});

test("regression #29: CrossPaneScrollStore honors small limits and deduplicates evicted payloads", () => {
  const store = new CrossPaneScrollStore<number>({
    maxPanes: 2,
    maxTotalRows: 20,
    maxRowsPerPane: 10,
  });
  const mk = (rows: number[]) => ({
    cols: 80,
    rows: 10,
    band: { regionTop: 0, regionBottom: 5 },
    rowsPerWheel: 1,
    end: 0,
    above: rows.slice(0, 6),
    aboveHashes: rows.slice(0, 6),
    aboveNonBlank: rows.slice(0, 6).map(() => true),
    screen: rows.slice(6, 12),
    screenHashes: rows.slice(6, 12),
    screenNonBlank: rows.slice(6, 12).map(() => true),
    below: rows.slice(12),
    belowHashes: rows.slice(12),
    belowNonBlank: rows.slice(12).map(() => true),
    lastUsedAt: 100,
    lastRefreshedAt: 100,
  });
  store.save("a", mk(range(1, 25)));
  expect(store.rowCount).toBeLessThanOrEqual(10);
  // Replacing with an entry that reuses ID 1 and trims ID 1 again must never duplicate ID 1 in evicted output.
  const evicted = store.save("a", {
    cols: 80,
    rows: 10,
    band: { regionTop: 0, regionBottom: 5 },
    rowsPerWheel: 1,
    end: 0,
    above: [1, 2, 3, 4, 5, 6],
    aboveHashes: [1, 2, 3, 4, 5, 6],
    aboveNonBlank: [true, true, true, true, true, true],
    screen: [101, 102, 103, 104, 105, 106],
    screenHashes: [101, 102, 103, 104, 105, 106],
    screenNonBlank: [true, true, true, true, true, true],
    below: [201, 202, 203, 204],
    belowHashes: [201, 202, 203, 204],
    belowNonBlank: [true, true, true, true],
    lastUsedAt: 200,
    lastRefreshedAt: 200,
  });
  expect(new Set(evicted).size).toBe(evicted.length);
  expect(store.rowCount).toBeLessThanOrEqual(10);
});

test("final review #1: partial single-wheel response (+1 at 64ms, +2 at 560ms/704ms/1200ms) keeps gain=3 with 0 duplicate wheels", () => {
  for (const tailAt of [560, 704, 1200]) {
    const f = new ScrollFollower<number>({
      height: 28,
      rowHeight: 20,
      scale: 2,
      now: 0,
      roundTripMs: 60,
      rowsPerWheel: 3,
      keep: 500,
    });
    let wheelsSent = 0;
    f.nudge(3, 0);
    wheelsSent += Math.abs(f.frame(0));
    expect(wheelsSent).toBe(1);
    for (let now = 16; now <= 2000; now += 16) {
      if (now === 64) f.redraw(1, range(0, 1), 28, now);
      if (now === tailAt) f.redraw(2, range(1, 2), 28, now);
      wheelsSent += Math.abs(f.frame(now));
    }
    expect(f.rowsPerWheel).toBe(3);
    expect(wheelsSent).toBe(1);
    expect(f.drawn).toBe(3);
    expect(f.shown).toBe(3);
    expect(f.active).toBe(false);
  }
});

test("final review #11b: empty/failing siblings and continuously active siblings cannot starve distant pane in single-slot mode", () => {
  // Case 1: 40 adjacent siblings repeatedly returning empty previews (failureCount++, cached stays false)
  const emptyPlanner = new BackgroundRefreshPlanner();
  const emptyPanes: BackgroundPaneCandidate[] = [
    ...Array.from({ length: 40 }, (_, i) => ({
      key: `empty-${i}`,
      active: false,
      adjacent: true,
      lastUsedAt: 1000 - i,
      lastActivityAt: 0,
      lastRefreshedAt: 0,
      lastAttemptedAt: 0,
      firstEligibleAt: 0,
      failureCount: 0,
      cached: false,
    })),
    {
      key: "distant",
      active: false,
      adjacent: false,
      lastUsedAt: 0,
      lastActivityAt: 0,
      lastRefreshedAt: 0,
      lastAttemptedAt: 0,
      firstEligibleAt: 0,
      failureCount: 0,
      cached: false,
    },
  ];
  let distantPickedAt = -1;
  for (let tick = 0; tick < 80; tick++) {
    const now = 10_000 + tick * 6_000;
    const picks = emptyPlanner.plan(emptyPanes, {
      now,
      userBusy: false,
      lowBandwidth: false,
      rttMs: 250,
      inFlightCount: 0,
    });
    for (const key of picks) {
      const p = emptyPanes.find((item) => item.key === key)!;
      p.lastAttemptedAt = now;
      if (key === "distant") {
        distantPickedAt = tick;
        p.cached = true;
        p.lastRefreshedAt = now;
        p.failureCount = 0;
      } else {
        p.failureCount = (p.failureCount ?? 0) + 1;
      }
    }
    if (distantPickedAt >= 0) break;
  }
  expect(distantPickedAt).toBeGreaterThanOrEqual(0);
  expect(distantPickedAt).toBeLessThanOrEqual(45);

  // Case 2: All panes cached & continuously active (siblings + distant) under single-slot high-RTT scheduling
  const activePlanner = new BackgroundRefreshPlanner();
  const activePanes: BackgroundPaneCandidate[] = [
    ...Array.from({ length: 10 }, (_, i) => ({
      key: `sib-${i}`,
      active: false,
      adjacent: true,
      lastUsedAt: 1000 - i,
      lastActivityAt: 10_000,
      lastRefreshedAt: 10_000,
      lastAttemptedAt: 10_000,
      firstEligibleAt: 0,
      cached: true,
    })),
    {
      key: "distant-active",
      active: false,
      adjacent: false,
      lastUsedAt: 0,
      lastActivityAt: 10_000,
      lastRefreshedAt: 10_000,
      lastAttemptedAt: 10_000,
      firstEligibleAt: 0,
      cached: true,
    },
  ];
  const counts = new Map<string, number>();
  for (let tick = 0; tick < 120; tick++) {
    const now = 20_000 + tick * 6_000;
    for (const p of activePanes) p.lastActivityAt = now - 3_000;
    const picks = activePlanner.plan(activePanes, {
      now,
      userBusy: false,
      lowBandwidth: false,
      rttMs: 250,
      inFlightCount: 0,
    });
    for (const key of picks) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      const p = activePanes.find((item) => item.key === key)!;
      p.lastAttemptedAt = now;
      p.lastRefreshedAt = now;
    }
  }
  const distantCount = counts.get("distant-active") ?? 0;
  expect(distantCount).toBeGreaterThanOrEqual(8);
});

test("final review #11: single-slot high-RTT scheduling refreshes distant unvisited pane alongside 25 siblings", () => {
  for (const rttMs of [210, 350]) {
    const planner = new BackgroundRefreshPlanner();
    const panes: BackgroundPaneCandidate[] = [
      ...Array.from({ length: 25 }, (_, i) => ({
        key: `sibling-${i}`,
        active: false,
        adjacent: true,
        lastUsedAt: 1000 - i,
        lastActivityAt: 0,
        lastRefreshedAt: 0,
        firstEligibleAt: 0,
        cached: false,
      })),
      {
        key: "distant",
        active: false,
        adjacent: false,
        lastUsedAt: 0,
        lastActivityAt: 0,
        lastRefreshedAt: 0,
        firstEligibleAt: 0,
        cached: false,
      },
    ];
    const refreshed = new Set<string>();
    let distantRefreshes = 0;
    for (let tick = 0; tick < 360; tick++) {
      const now = 10_000 + tick * 8_000;
      for (const p of panes) {
        if (p.key !== "distant") p.lastActivityAt = now - 3_000;
      }
      const picks = planner.plan(panes, {
        now,
        userBusy: false,
        lowBandwidth: false,
        rttMs,
        inFlightCount: 0,
      });
      for (const key of picks) {
        refreshed.add(key);
        if (key === "distant") distantRefreshes++;
        const p = panes.find((item) => item.key === key)!;
        p.cached = true;
        p.lastRefreshedAt = now;
      }
    }
    expect(refreshed.size).toBe(26);
    expect(distantRefreshes).toBeGreaterThanOrEqual(1);
  }
});

test("final review #20: CrossPaneScrollStore delete() and clear() deduplicate and exclude still-referenced IDs", () => {
  const store = new CrossPaneScrollStore<number>({
    maxPanes: 4,
    maxTotalRows: 40,
    maxRowsPerPane: 20,
  });
  const entry = (above: number[], screen: number[], below: number[]) => ({
    cols: 80,
    rows: 10,
    band: { regionTop: 0, regionBottom: screen.length - 1 },
    rowsPerWheel: 1,
    end: 0,
    above,
    aboveHashes: above,
    aboveNonBlank: above.map(() => true),
    screen,
    screenHashes: screen,
    screenNonBlank: screen.map(() => true),
    below,
    belowHashes: below,
    belowNonBlank: below.map(() => true),
    lastUsedAt: 100,
    lastRefreshedAt: 100,
  });
  store.save("a", entry([1], [1, 2], [3]));
  store.save("b", entry([1], [4, 4], [5]));
  expect(store.delete("a")).toEqual([2, 3]);
  expect(store.clear()).toEqual([1, 4, 5]);
});

test("Round 3 P1-1: multi-wheel partial response (+2 at 64ms, +2 at 112ms, +2 at 752ms) keeps gain=3 with 0 duplicate wheels", () => {
  const f = new ScrollFollower<number>({
    height: 28,
    rowHeight: 20,
    scale: 2,
    now: 0,
    roundTripMs: 60,
    rowsPerWheel: 3,
    keep: 500,
  });
  let wheelsSent = 0;
  let position = 0;
  f.nudge(6, 0);
  const deliveries = [
    { at: 64, rows: 2 },
    { at: 112, rows: 2 },
    { at: 752, rows: 2 },
  ];
  for (let now = 0; now <= 2000; now += 16) {
    while (deliveries.length && deliveries[0]!.at <= now) {
      const d = deliveries.shift()!;
      f.redraw(d.rows, range(position, d.rows), 28, now);
      position += d.rows;
    }
    const w = f.frame(now);
    if (w) {
      wheelsSent += Math.abs(w);
      if (now > 0) {
        deliveries.push({ at: now + 64, rows: w * 3 });
      }
    }
  }
  expect(wheelsSent).toBe(2);
  expect(f.drawn).toBe(6);
  expect(f.rowsPerWheel).toBe(3);
});

test("Round 3 P2-2: BackgroundRefreshPlanner avoids distant-pane starvation across mixed and two-slot workloads", () => {
  const scenarios = [
    { empty: 40, healthy: 0, rttMs: 210, ticks: 360, minDistant: 5 },
    { empty: 0, healthy: 25, rttMs: 210, ticks: 720, minDistant: 10 },
    { empty: 20, healthy: 25, rttMs: 210, ticks: 720, minDistant: 10 },
    { empty: 20, healthy: 25, rttMs: 350, ticks: 720, minDistant: 10 },
    { empty: 0, healthy: 25, rttMs: 60, ticks: 720, minDistant: 10 },
  ];
  for (const s of scenarios) {
    const planner = new BackgroundRefreshPlanner();
    type State = BackgroundPaneCandidate & { isEmpty?: boolean };
    const panes: State[] = [
      {
        key: "active",
        active: true,
        visible: true,
        adjacent: false,
        lastUsedAt: 0,
        lastActivityAt: 0,
        lastRefreshedAt: 0,
        cached: true,
      },
      ...Array.from({ length: s.empty }, (_, i) => ({
        key: `empty-${i}`,
        active: false,
        adjacent: true,
        lastUsedAt: 0,
        lastActivityAt: 0,
        lastRefreshedAt: 0,
        lastAttemptedAt: 0,
        failureCount: 0,
        firstEligibleAt: 0,
        cached: false,
        isEmpty: true,
      })),
      ...Array.from({ length: s.healthy }, (_, i) => ({
        key: `healthy-${i}`,
        active: false,
        adjacent: true,
        lastUsedAt: 0,
        lastActivityAt: 0,
        lastRefreshedAt: 0,
        lastAttemptedAt: 0,
        failureCount: 0,
        firstEligibleAt: 0,
        cached: false,
      })),
      {
        key: "distant",
        active: false,
        adjacent: false,
        lastUsedAt: 0,
        lastActivityAt: 0,
        lastRefreshedAt: 0,
        lastAttemptedAt: 0,
        failureCount: 0,
        firstEligibleAt: 0,
        cached: false,
      },
    ];
    let distantRefreshes = 0;
    for (let tick = 0; tick < s.ticks; tick++) {
      const now = 10_000 + tick * 8_000;
      for (const p of panes) {
        p.lastActivityAt = now - 3_000;
      }
      const picks = planner.plan(panes, {
        now,
        userBusy: false,
        lowBandwidth: false,
        rttMs: s.rttMs,
        inFlightCount: 0,
      });
      for (const key of picks) {
        const p = panes.find((item) => item.key === key)!;
        p.lastAttemptedAt = now;
        if (p.isEmpty) {
          p.failureCount = (p.failureCount ?? 0) + 1;
        } else {
          p.cached = true;
          p.lastRefreshedAt = now;
          p.failureCount = 0;
          if (key === "distant") distantRefreshes++;
        }
      }
    }
    expect(distantRefreshes).toBeGreaterThanOrEqual(s.minDistant);
  }
});

test("Round 4 P1-A1: sustained multi-wheel burst with delayed partial tail preserves gain without duplicate wheels", () => {
  const f = new ScrollFollower({
    rowHeight: 20,
    scale: 2,
    height: 560,
    now: 0,
    rowsPerWheel: 3,
    keep: 500,
  });
  let wheelsSent = 0;
  let position = 0;
  const deliveries: { at: number; rows: number }[] = [];
  for (let i = 0; i < 6; i++) {
    const t = i * 32;
    f.nudge(3, t);
    deliveries.push({ at: t + 64, rows: 2 });
  }
  deliveries.push({ at: 880, rows: 6 });

  for (let now = 0; now <= 2000; now += 16) {
    while (deliveries.length && deliveries[0]!.at <= now) {
      const d = deliveries.shift()!;
      f.redraw(d.rows, range(position, d.rows), 28, now);
      position += d.rows;
    }
    const w = f.frame(now);
    if (w) {
      wheelsSent += Math.abs(w);
      if (now > 160) {
        deliveries.push({ at: now + 64, rows: w * 3 });
      }
    }
  }
  expect(wheelsSent).toBe(6);
  expect(f.drawn).toBe(18);
  expect(f.rowsPerWheel).toBe(3);
});

test("Round 4 P1-A2: held-finger late redraw after burst timeout rebases instead of emitting reverse wheel", () => {
  const f = new ScrollFollower({
    rowHeight: 20,
    scale: 2,
    height: 560,
    now: 0,
    rowsPerWheel: 3,
    keep: 500,
  });
  let forwardWheels = 0;
  let reverseWheels = 0;
  let position = 0;
  f.touch(0);
  f.drag(6, 0);
  const deliveries = [
    { at: 64, rows: 2 },
    { at: 112, rows: 2 },
    { at: 752, rows: 2 },
  ];
  for (let now = 0; now <= 1500; now += 16) {
    if (now === 960) f.release(0, now);
    while (deliveries.length && deliveries[0]!.at <= now) {
      const d = deliveries.shift()!;
      f.redraw(d.rows, range(position, d.rows), 28, now);
      position += d.rows;
    }
    const w = f.frame(now);
    if (w > 0) forwardWheels += w;
    if (w < 0) reverseWheels += -w;
  }
  expect(forwardWheels).toBe(2);
  expect(reverseWheels).toBe(0);
  expect(f.drawn).toBe(6);
  expect(f.rowsPerWheel).toBe(3);
});

test("Round 5 F2: uneven partial redraws (7+2 and 2+1) never emit a 4th duplicate wheel", () => {
  // Case A: gain=3, 3 wheels (=9 rows) split across 7 rows + delayed 2 rows.
  const f3 = new ScrollFollower({
    rowHeight: 20,
    scale: 2,
    height: 560,
    now: 0,
    rowsPerWheel: 3,
    keep: 500,
  });
  let wheels3 = 0;
  let pos3 = 0;
  const d3 = [
    { at: 64, rows: 7 },
    { at: 260, rows: 2 },
  ];
  f3.nudge(9, 0);
  for (let now = 0; now <= 1500; now += 16) {
    while (d3.length && d3[0]!.at <= now) {
      const d = d3.shift()!;
      f3.redraw(d.rows, range(pos3, d.rows), 28, now);
      pos3 += d.rows;
    }
    const w = f3.frame(now);
    if (w) {
      wheels3 += Math.abs(w);
      if (now > 100) d3.push({ at: now + 64, rows: w * 3 });
    }
  }
  expect(wheels3).toBe(3);
  expect(f3.drawn).toBe(9);

  // Case B: gain=1, 3 wheels (=3 rows) split across 2 rows + delayed 1 row.
  const f1 = new ScrollFollower({
    rowHeight: 20,
    scale: 2,
    height: 560,
    now: 0,
    rowsPerWheel: 1,
    keep: 500,
  });
  let wheels1 = 0;
  let pos1 = 0;
  const d1 = [
    { at: 64, rows: 2 },
    { at: 260, rows: 1 },
  ];
  f1.nudge(3, 0);
  for (let now = 0; now <= 1500; now += 16) {
    while (d1.length && d1[0]!.at <= now) {
      const d = d1.shift()!;
      f1.redraw(d.rows, range(pos1, d.rows), 28, now);
      pos1 += d.rows;
    }
    const w = f1.frame(now);
    if (w) {
      wheels1 += Math.abs(w);
      if (now > 100) d1.push({ at: now + 64, rows: w });
    }
  }
  expect(wheels1).toBe(3);
  expect(f1.drawn).toBe(3);
});

test("Round 5 F10: settled exact redraw clears burst state so acceptsRedraw becomes false", () => {
  const f = new ScrollFollower({
    rowHeight: 20,
    scale: 2,
    height: 560,
    now: 0,
    rowsPerWheel: 3,
    keep: 500,
  });
  f.nudge(3, 0);
  expect(f.frame(0)).toBe(1);
  // Deliver exact redraw matching the single wheel.
  f.redraw(3, range(0, 3), 28, 32);
  // Advance past settle window; follower must leave active & acceptsRedraw state.
  let settled = false;
  let lastNow = 48;
  for (let now = 48; now <= 2000; now += 16) {
    lastNow = now;
    f.frame(now);
    if (!f.active && !f.acceptsRedraw(now)) {
      settled = true;
      break;
    }
  }
  expect(settled).toBe(true);
  expect(f.active).toBe(false);
  expect(f.acceptsRedraw(lastNow)).toBe(false);
  // Must also remain false long after settling (e.g. 1 hour later).
  expect(f.acceptsRedraw(lastNow + 3_600_000)).toBe(false);
});

test("Round 6 P1 #1: interleaved partial redraws across dispatched wheels never emit a 4th duplicate wheel", () => {
  const f = new ScrollFollower({
    rowHeight: 20,
    scale: 2,
    height: 480,
    now: 0,
    roundTripMs: 60,
    rowsPerWheel: 1,
    keep: 500,
  });
  const replies = [
    { at: 64, rows: 1 },
    { at: 128, rows: 1 },
    { at: 400, rows: 1 },
  ];
  let wheels = 0;
  let pos = 0;
  f.nudge(3, 0);
  for (let now = 0; now <= 1500; now += 16) {
    while (replies.length && replies[0]!.at <= now) {
      const r = replies.shift()!;
      f.redraw(r.rows, range(pos, r.rows), 24, now);
      pos += r.rows;
    }
    const w = f.frame(now);
    if (w) wheels += Math.abs(w);
  }
  expect(wheels).toBe(3);
  expect(f.drawn).toBe(3);
  expect(f.requested).toBe(3);
  expect(f.active).toBe(false);
  expect(f.acceptsRedraw(1500)).toBe(false);
});

test("Round 6 P2 #4: 5000ms initial RTT quietWait expires within bounded window and redrawWaitMs predicts expiry", () => {
  const f = new ScrollFollower({
    rowHeight: 20,
    scale: 2,
    height: 480,
    now: 0,
    roundTripMs: 5000,
    rowsPerWheel: 1,
    keep: 500,
  });
  f.nudge(1, 0);
  expect(f.frame(0)).toBe(1);
  f.redraw(1, range(0, 1), 24, 64);
  for (let now = 16; now <= 256; now += 16) f.frame(now);
  expect(f.active).toBe(false);
  const waitMs = f.redrawWaitMs(256);
  expect(waitMs).toBeLessThanOrEqual(5000);
  expect(f.acceptsRedraw(256 + Math.ceil(waitMs) + 50)).toBe(false);
  expect(f.acceptsRedraw(256 + 5050)).toBe(false);
});

test("extreme latency (2000ms-3200ms RTT): fling chains read-ahead refills, reading pause avoids bounce, and prefetch scales", () => {
  const f = new ScrollFollower<number>({
    height: 36,
    rowHeight: 20,
    scale: 3,
    now: 0,
    roundTripMs: 2400,
    keep: 2000,
    readAhead: true,
    gainVerified: true,
    above: range(-40, 40),
  });
  const replies: Array<{ at: number; rows: number }> = [];
  let pos = 0;
  let seq = 0;
  let refills = 0;
  let reversedDuringForward = false;

  // Drag briefly then release into a long upward fling (~75 rows).
  f.touch(0);
  f.drag(2, 16);
  f.drag(3, 32);
  f.drag(3, 48);
  f.release(150, 64);

  let prevShown = 0;
  for (let t = 64; t <= 16_000; t += 16) {
    while (replies.length && replies[0]!.at <= t) {
      const r = replies.shift()!;
      f.redraw(r.rows, range(pos, Math.abs(r.rows)), 36, t);
      pos += r.rows;
    }
    const w = f.frame(t, 2400);
    if (w > 0) {
      refills++;
      const rtt = 2000 + ((seq++ * 317) % 1201); // 2000ms..3200ms jitter
      replies.push({ at: t + rtt, rows: w });
    } else if (w < 0 && t < 1800) {
      // A brief pause (< 1.8s at 2400ms RTT) must not bounce speculative rows back.
      reversedDuringForward = true;
    }
    expect(f.shown).toBeGreaterThanOrEqual(prevShown - 1e-9);
    expect(f.offset).toBeLessThanOrEqual(f.above.length + 1e-9);
    prevShown = f.shown;
  }
  expect(refills).toBeGreaterThanOrEqual(2);
  expect(reversedDuringForward).toBe(false);
  expect(f.shown).toBeGreaterThan(50);

  // LocalScrollModel prefetch expands its floor at extreme RTT even from rest.
  const local = new LocalScrollModel({
    rows: 30,
    total: 500,
    top: 470,
    rowHeight: 20,
    scale: 2,
    now: 0,
    availableStart: 420,
    availableEnd: 500,
  });
  const pre = local.prefetchRange(2500, 2);
  expect(pre.needed).toBe(true);
  expect(pre.lowWatermark).toBeGreaterThanOrEqual(120);
  expect(pre.highWatermark).toBeGreaterThanOrEqual(150);

  // BackgroundRefreshPlanner gives deeper initial history and backs off inactive refreshes at extreme RTT.
  expect(BackgroundRefreshPlanner.historyBudget(36, false, 2000)).toBe(288);
  const planner = new BackgroundRefreshPlanner();
  const staleWaiting = planner.plan(
    [
      {
        key: "bg",
        active: false,
        visible: true,
        cached: true,
        lastUsedAt: 0,
        lastActivityAt: 1000,
        lastRefreshedAt: 50_000,
        lastAttemptedAt: 50_000,
      },
    ],
    {
      now: 100_000,
      userBusy: false,
      lowBandwidth: false,
      rttMs: 2000,
      inFlightCount: 0,
    },
  );
  // 50s elapsed < EXTREME_INTERVAL_MS (90s), so inactive pane waits.
  expect(staleWaiting).toEqual([]);
  const activeCooldown = planner.plan(
    [
      {
        key: "bg",
        active: false,
        visible: true,
        cached: true,
        lastUsedAt: 0,
        lastActivityAt: 85_000,
        lastRefreshedAt: 80_000,
        lastAttemptedAt: 80_000,
      },
    ],
    {
      now: 100_000,
      userBusy: false,
      lowBandwidth: false,
      rttMs: 2000,
      inFlightCount: 0,
    },
  );
  // 20s since attempt < EXTREME_ACTIVITY_COOLDOWN_MS (30s), so inactive pane waits.
  expect(activeCooldown).toEqual([]);
});
