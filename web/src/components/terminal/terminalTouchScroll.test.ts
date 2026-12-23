import { describe, expect, test } from "bun:test";
import { SwipeTracker } from "./paneSwipeMotion";
import { terminalTouchScroll } from "./terminalGestures";
import type { TerminalSession } from "./terminalSession";
import {
  installHistoryTouchScroll,
  touchPoint,
  TouchScroll,
  TwoFingerTouch,
} from "./terminalTouchScroll";

const LINE = 24;

const at = (identifier: number, clientX: number, clientY: number) => ({
  identifier,
  clientX,
  clientY,
});
/** Two fingers 100px apart around (x, y), `spread` further apart. */
const pair = (x: number, y: number, spread = 0) => [
  at(0, x - 50 - spread / 2, y),
  at(1, x + 50 + spread / 2, y),
];

function recorder() {
  const calls: { pixels: number; at: { x: number; y: number } }[] = [];
  const speeds: number[] = [];
  const scroll = new TouchScroll({
    touch() {},
    drag(pixels, at) {
      calls.push({ pixels, at });
    },
    release(speed) {
      speeds.push(speed);
    },
  });
  return {
    calls,
    scroll,
    speeds,
    total: () => calls.reduce((sum, call) => sum - call.pixels, 0),
  };
}

/** Drags one finger from y0 to y1 in `steps` moves 16 ms apart. */
function dragOne(scroll: TouchScroll, y0: number, y1: number, steps = 10) {
  scroll.begin(y0, 0);
  let time = 0;
  for (let step = 1; step <= steps; step++) {
    time = step * 16;
    const y = y0 + ((y1 - y0) * step) / steps;
    scroll.move(y, { x: 100, y }, time);
  }
  return time;
}

/** The same drag with two fingers through the pinch tracker. */
function dragTwo(two: TwoFingerTouch, y0: number, y1: number, steps = 10) {
  two.begin(pair(200, y0), 0);
  let time = 0;
  for (let step = 1; step <= steps; step++) {
    time = step * 16;
    two.move(pair(200, y0 + ((y1 - y0) * step) / steps), time);
  }
  return time;
}

describe("touch scroll driver", () => {
  test("a drag above the composer reaches the app and arms its glide", () => {
    const wheels: number[] = [];
    let resets = 0;
    const presentation = { mouseReporting: true, selectionDrag: false };
    const session = {
      refs: {
        desiredTerminal: { current: "t" },
        composerOpen: { current: true },
      },
      ui: { setFileLinkMenu() {} },
      signal: new AbortController().signal,
      term: { rows: 30, hasSelection: () => false },
      invalidateLinks() {},
      echo: {
        reset() {
          resets++;
        },
      },
      presentation,
      smoothScroll: {
        touch() {},
        drag: (pixels: number) => wheels.push(pixels),
        release() {},
      },
    } as unknown as TerminalSession;
    const scroll = terminalTouchScroll(session);
    dragOne(scroll, 200, 200 + LINE * 3, 1);
    expect(wheels).toEqual([LINE * 3]);
    expect(resets).toBe(0);
    presentation.selectionDrag = true;
    dragOne(scroll, 200, 300);
    expect(wheels).toHaveLength(1);
  });

  test("one and two fingers supply the same release speed, a pause stops", () => {
    const one = recorder();
    one.scroll.release(dragOne(one.scroll, 500, 260, 5));
    const two = recorder();
    const pan = new TwoFingerTouch(two.scroll);
    pan.end(true, dragTwo(pan, 500, 260, 5));
    expect(one.speeds).toEqual([-3]);
    expect(two.speeds).toEqual(one.speeds);
    one.scroll.release(dragOne(one.scroll, 500, 260, 5) + 300);
    expect(one.speeds.at(-1)).toBe(0);
  });

  test("the local history canvas accepts touch drags until disposal", () => {
    const element = new EventTarget() as HTMLElement;
    const steps: number[] = [];
    const stop = installHistoryTouchScroll(
      element,
      (lines) => steps.push(lines),
      () => LINE,
    );
    const send = (type: string, y: number) =>
      element.dispatchEvent(
        Object.assign(new Event(type, { cancelable: true }), {
          touches: [at(0, 10, y)],
        }),
      );
    send("touchstart", 100);
    expect(send("touchmove", 100 + LINE * 3)).toBe(false);
    send("touchcancel", 100);
    send("touchmove", 0);
    stop();
    send("touchstart", 100);
    send("touchmove", 0);
    expect(steps).toEqual([-3]);
  });

  test("two fingers' midpoint scrolls exactly like one finger", () => {
    const one = recorder();
    dragOne(one.scroll, 400, 130, 9);
    const two = recorder();
    dragTwo(new TwoFingerTouch(two.scroll), 400, 130, 9);
    expect(two.calls.map((call) => call.pixels)).toEqual(
      one.calls.map((call) => call.pixels),
    );
    expect(two.total()).toBe(270);
    // Two fingers report the scroll at their midpoint.
    expect(two.calls[0].at.x).toBe(200);
    expect(touchPoint(pair(200, 300))).toEqual({ x: 200, y: 300 });
    expect(touchPoint([at(0, 10, 20)])).toEqual({ x: 10, y: 20 });
  });

  test("a finished touch does not scroll on", () => {
    const { scroll, total } = recorder();
    dragOne(scroll, 400, 300);
    scroll.stop();
    const before = total();
    scroll.move(0, { x: 0, y: 0 }, 400);
    expect(total()).toBe(before);
    expect(scroll.tracking).toBe(false);
  });
});

describe("two-finger classification", () => {
  /**
   * Runs moves the way the page delivers them: the pane swipe on the surface
   * sees each move first and, once it claims a swipe, the terminal never does.
   */
  function gesture(moves: ReturnType<typeof pair>[], swipeFingers = 2) {
    const { scroll, calls, total } = recorder();
    const two = new TwoFingerTouch(scroll);
    const swipe = new SwipeTracker();
    const start = pair(200, 300);
    if (swipeFingers === 2) swipe.begin(start);
    two.begin(start, 0);
    moves.forEach((points, index) => {
      if (swipe.move(points) === "swipe") return;
      two.move(points, (index + 1) * 16);
    });
    return { calls, total, two, swipe };
  }
  const path = (dx: number, dy: number, spread = 0, steps = 10) =>
    Array.from({ length: steps }, (_, index) => {
      const k = (index + 1) / steps;
      return pair(200 + dx * k, 300 + dy * k, spread * k);
    });

  test("a vertical two-finger move scrolls", () => {
    const up = gesture(path(0, -200));
    expect(up.two.mode).toBe("pan");
    expect(up.total()).toBe(200);
    const down = gesture(path(4, 150));
    expect(down.total()).toBe(-150);
  });

  test("a pinch never scrolls", () => {
    // Spreading while drifting down: the spread decides first.
    const pinch = gesture(path(0, 120, 200));
    expect(pinch.two.mode).toBe("pinch");
    expect(pinch.calls).toEqual([]);
    const narrow = gesture(path(0, -60, -80));
    expect(narrow.two.mode).toBe("pinch");
    expect(narrow.calls).toEqual([]);
  });

  test("a horizontal swipe never scrolls", () => {
    const swipe = gesture(path(-240, 30));
    expect(swipe.swipe.mode).toBe("swipe");
    expect(swipe.two.mode).toBe("pending");
    expect(swipe.calls).toEqual([]);
  });

  test("without the swipe a sideways pan scrolls only its vertical part", () => {
    const pan = gesture(path(-240, -60), 3);
    expect(pan.two.mode).toBe("pan");
    expect(pan.total()).toBe(60);
  });

  test("a magnified view pans to its edge, then scrolls", () => {
    const { scroll, total } = recorder();
    const two = new TwoFingerTouch(scroll);
    // The view can move down 50px before its top edge shows.
    let viewY = -50;
    const panned: number[] = [];
    two.begin(pair(200, 300), 0);
    for (let step = 1; step <= 10; step++) {
      two.move(pair(200, 300 + step * 20), step * 16, (move) => {
        viewY = Math.min(0, -50 + move.dy);
        panned.push(viewY);
        return viewY + 50;
      });
      // Until the edge, the view takes the whole move.
      if (step <= 2) expect(total()).toBe(0);
    }
    expect(panned[panned.length - 1]).toBe(0);
    // 200px of travel: 50 panned the view, 150 scrolled back through history.
    expect(total()).toBe(-150);
  });
});
