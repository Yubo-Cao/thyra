import { expect, test } from "bun:test";
import {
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
  ) {
    this.follower = new ScrollFollower({ ...options, roundTripMs: rtt, keep });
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
          if (app.now > rtt)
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
          expect(f.offset).toBeLessThanOrEqual(1);
          if (expected > app.position + 1) starved = true;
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
  f.drag(1.8, 10);
  expect(f.frame(20)).toBe(8);
  f.redraw(6, range(0, 6), 36, 100);
  expect(f.inFlight).toBe(true);
  expect(f.rowsPerWheel).toBe(1);
  f.redraw(2, [6, 7], 36, 102);
  expect(f.inFlight).toBe(false);
  expect(f.rowsPerWheel).toBe(1);
  expect(f.below).toEqual([6, 7, 0, 1, 2, 3, 4, 5]);
  // The surplus goes back once the gesture has rested.
  expect(f.frame(250)).toBe(0);
  expect(f.frame(320)).toBe(-6);
  f.redraw(-6, range(10, 6), 36, 400);
  expect(f.above).toEqual(range(10, 6));
  expect(f.below).toEqual([4, 5]);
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
  const f = new ScrollFollower(options);
  f.nudge(1, 0);
  expect(f.frame(0)).toBe(1);
  f.frame(40);
  expect(f.shown).toBeCloseTo(1 - 3.4 * Math.exp(-2.4), 10);
  const speed = f.velocity;
  f.nudge(1, 40);
  expect(f.velocity).toBe(speed);
  f.frame(80);
  const other = new ScrollFollower(options);
  other.nudge(1, 0);
  other.nudge(1, 40);
  other.frame(80);
  expect(f.wanted).toBeCloseTo(other.wanted, 10);
  other.frame(180);
  expect(other.wanted).toBe(2);
  const single = new ScrollFollower(options);
  single.nudge(-1, 0);
  single.frame(120);
  expect(single.shown).toBe(-1);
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
    // All that was passed is below, and what was read ahead above.
    expect(f.below.length).toBe(top);
    expect(f.above.length).toBeGreaterThanOrEqual(10);

    // Down three times as fast as the app could be asked: never blank.
    f.touch(app.now);
    expect(blanks(app, 50, -1.5)).toBe(0);
    expect(f.shown).toBeCloseTo(top - 75, 5);
    f.release(0, app.now);
    app.finish();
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

test("reading ahead leaves fewer blank rows and goes back", () => {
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
  expect(swipe(500)).toBeLessThan(swipe(0));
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
