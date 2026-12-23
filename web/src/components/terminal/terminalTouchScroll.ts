import { ScrollMomentum, FlickCarry } from "termglide/scroll";
import {
  PinchTracker,
  type PinchMove,
  TouchVelocity,
} from "../../touchGestures";

// Touch scrolling for the terminal, free of the DOM: one finger's travel, or
// two fingers' midpoint once they pan, drives the same line scroll, and a
// release at speed keeps it going with momentum.

type Point = { x: number; y: number };
type Points = ArrayLike<{
  identifier: number;
  clientX: number;
  clientY: number;
}>;

/** Where a touch is: one finger, or the midpoint of the first two. */
export function touchPoint(points: Points): Point {
  const a = points[0];
  const b = points.length > 1 ? points[1] : a;
  return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
}

/** Positive pixels follow the finger down, revealing older rows. */
export class TouchScroll {
  private last: number | null = null;
  private velocity = new TouchVelocity();
  constructor(
    private readonly target: {
      touch(time: number): void;
      drag(pixels: number, point: Point, time: number): void;
      release(speed: number, time: number): void;
    },
  ) {}
  get tracking() {
    return this.last !== null;
  }
  begin(y: number, time: number) {
    this.target.touch(time);
    this.last = y;
    this.velocity = new TouchVelocity();
    this.velocity.add(time, y);
  }
  move(y: number, at: Point, time: number) {
    if (this.last === null) return;
    this.velocity.add(time, y);
    if (y !== this.last) {
      this.target.drag(y - this.last, at, time);
    }
    this.last = y;
  }
  release(time: number) {
    if (this.last === null) return;
    this.last = null;
    this.target.release(this.velocity.at(time), time);
  }
  stop() {
    if (this.tracking) this.target.release(0, performance.now());
    this.last = null;
  }
}

/**
 * The read-only history overlay has its own local terminal and never sends
 * scroll requests. Its canvas has native scrolling and touch selection off.
 */
export function installHistoryTouchScroll(
  element: HTMLElement,
  scrollLines: (lines: number) => void,
  rowHeight: () => number,
) {
  const controller = new AbortController();
  let frame = 0;
  let curve: ScrollMomentum | null = null;
  let carry: FlickCarry;
  let position = 0;
  let shown = 0;
  const move = (to: number) => {
    position = to;
    const next = Math.round(position);
    if (next !== shown) scrollLines(shown - next);
    shown = next;
  };
  const tick = (now: number) => {
    if (!curve) return;
    move(curve.position(now));
    if (position !== curve.destination) frame = requestAnimationFrame(tick);
    else curve = null;
  };
  const scroll = new TouchScroll({
    touch(now) {
      carry = new FlickCarry(rowHeight());
      carry.catchFlick(curve?.velocity(now) ?? 0, now);
      if (curve) cancelAnimationFrame(frame);
      curve = null;
    },
    drag(pixels, _at, now) {
      carry.move(now);
      move(position + pixels / rowHeight());
    },
    release(speed, now) {
      curve = new ScrollMomentum({
        from: position,
        velocity: carry.release((speed * 1000) / rowHeight()),
        now,
        rowHeight: rowHeight(),
        scale: globalThis.devicePixelRatio ?? 1,
      });
      tick(now);
    },
  });
  const options = { signal: controller.signal, passive: false };
  element.addEventListener(
    "touchstart",
    (event) => {
      if (event.touches.length !== 1) return scroll.stop();
      const at = touchPoint(event.touches);
      scroll.begin(at.y, performance.now());
    },
    options,
  );
  element.addEventListener(
    "touchmove",
    (event) => {
      if (!scroll.tracking || event.touches.length !== 1) return;
      event.preventDefault();
      const at = touchPoint(event.touches);
      scroll.move(at.y, at, performance.now());
    },
    options,
  );
  element.addEventListener(
    "touchend",
    () => scroll.release(performance.now()),
    options,
  );
  element.addEventListener("touchcancel", () => scroll.stop(), options);
  return () => {
    controller.abort();
    if (curve) cancelAnimationFrame(frame);
  };
}

/**
 * Two fingers on the terminal: a pinch, or a pan that scrolls through the
 * same `TouchScroll` as one finger, tracking the fingers' midpoint. The mode
 * locks once decided (by the same rule as the pane swipe, which claims a
 * horizontal pan before it gets here), so a gesture never both pinches and
 * scrolls.
 */
export class TwoFingerTouch {
  private readonly pinch = new PinchTracker();
  private startY = 0;

  constructor(private readonly scroll: TouchScroll) {}

  get active() {
    return this.pinch.active;
  }

  get mode() {
    return this.pinch.mode;
  }

  begin(points: Points, time: number) {
    this.pinch.begin(points);
    const at = touchPoint(points);
    this.startY = at.y;
    this.scroll.begin(at.y, time);
  }

  /**
   * Classifies a move and hands a decided one to `view`, which applies it
   * (a pinch preview, or a magnified view's pan) and returns how far the
   * view itself moved down. A pan scrolls by the rest of the midpoint's
   * vertical travel: a magnified view pans to its edge, then scrolls.
   */
  move(
    points: Points,
    time: number,
    view: (move: PinchMove) => number = () => 0,
  ): PinchMove | null {
    const move = this.pinch.move(points);
    if (!move || move.mode === "pending") return move;
    const moved = view(move);
    if (move.mode === "pan")
      this.scroll.move(this.startY + move.dy - moved, touchPoint(points), time);
    return move;
  }

  /** A finger lifted (`lifted`), or the touch was taken away. */
  end(lifted: boolean, time: number) {
    const panned = this.pinch.mode === "pan";
    this.pinch.end();
    if (lifted && panned) this.scroll.release(time);
    else this.scroll.stop();
  }
}
