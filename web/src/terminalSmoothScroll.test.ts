import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ConnectionClient } from "./api";
import {
  createTerminalSmoothScroll,
  type TerminalRefs,
} from "./components/terminal/terminalSession";
import type { RenderState, TerminalEngine } from "./terminalEngine";
import type { TerminalPresentationFrame } from "./terminalEndpointPresentation";
import {
  detectScrollShiftFromHashes,
  detectTerminalScrollShift,
  isMousePressReport,
  isMouseReport,
  isMouseWheelReport,
  snapScrollOffsetToDevicePixel,
  wheelDeltaToLines,
} from "./terminalSmoothScroll";

const CELL = 20;

describe("wheelDeltaToLines", () => {
  test("scaling a view changes finger travel without reclassifying the device", () => {
    expect(wheelDeltaToLines(-50, 0, CELL, 30, false, false, 0.5)).toEqual({
      lines: 5,
      precision: true,
    });
    expect(wheelDeltaToLines(-120, 0, CELL, 30, false, false, 0.75)).toEqual({
      lines: 3,
      precision: false,
    });
  });

  test("a trackpad follows the finger and a notch scrolls about three lines", () => {
    expect(wheelDeltaToLines(-10, 0, 18, 30)).toEqual({
      lines: 10 / 18,
      precision: true,
    });
    const notch = wheelDeltaToLines(100, 0, 18, 30);
    expect(notch.precision).toBe(false);
    expect(notch.lines).toBeCloseTo(-3);
    expect(wheelDeltaToLines(-120, 0, 24, 30).lines).toBeCloseTo(3);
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
    rtt?: number;
    send?: (lines: number, column: number, row: number) => void;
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
    screenBounds: () => ({ left: 0, top: 0, width: 64, height: rows * CELL }),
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
      call: (
        method: string,
        params: {
          lines: number;
          direction: string;
          column: number;
          row: number;
        },
      ) => {
        if (method === "terminal.scroll")
          options.send?.(
            params.direction === "up" ? params.lines : -params.lines,
            params.column,
            params.row,
          );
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
    roundTripMs: () => options.rtt ?? 80,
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

describe("terminal scroll gestures", () => {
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

  const point = { x: 21, y: 65 };
  let time = 0;
  function tick() {
    time += 1000 / 60;
    const callbacks = [...frames.values()];
    frames.clear();
    for (const fn of callbacks) fn(time);
  }
  function simulation(rtt: number) {
    time = 0;
    const replies: { due: number; lines: number }[] = [];
    const sent: number[] = [];
    let drawn = 0;
    const pane = smoothPane({
      rows: 40,
      mouseReporting: true,
      rtt,
      now: () => time,
      canvas: { width: 64, height: 800 },
      send(lines, column, row) {
        expect([column, row]).toEqual([2, 3]);
        expect(Math.abs(lines)).toBeLessThanOrEqual(8);
        sent.push(lines);
        replies.push({ due: time + rtt, lines });
      },
    });
    const draw = () =>
      pane.draw(
        linesState(
          [
            "header",
            ...Array.from({ length: 36 }, (_, i) => "L" + (5000 - drawn + i)),
            "prompt",
            "status",
            "footer",
          ],
          8,
        ),
      );
    pane.finishPreview();
    pane.present();
    draw();
    const position = () => drawn * CELL + pane.smooth.tuiOffsetPx;
    function frame() {
      const before = position();
      let shift = 0;
      while (replies.length && replies[0].due <= time + 1000 / 60)
        shift += replies.shift()!.lines;
      if (shift) {
        drawn += shift;
        draw();
        expect(position()).toBeCloseTo(before, 7);
      }
      const count = sent.length;
      tick();
      for (const batch of sent.slice(count, -1))
        expect(batch).toBe(8 * Math.sign(sent.at(-1)!));
      return position();
    }
    return {
      pane,
      smooth: pane.smooth,
      frame,
      position,
      draw,
      sent,
      replies,
      get drawn() {
        return drawn;
      },
    };
  }

  test.each([20, 80, 200])(
    "continuous drag and fling with %i ms RTT",
    async (rtt) => {
      const sim = simulation(rtt);
      const { smooth, pane } = sim;
      sim.draw();
      await Promise.resolve();
      expect(pane.painted.images).toHaveLength(0);
      smooth.touch(time);
      let previous = 0,
        ahead = 0;
      let covered = false;
      for (let i = 0; i < 120; i++) {
        smooth.drag(1, point, time);
        const shown = sim.frame();
        await Promise.resolve();
        expect(shown).toBeGreaterThanOrEqual(previous);
        if (sim.drawn * CELL > shown && i > 30) {
          ahead++;
          expect(shown - previous).toBeCloseTo(1, 6);
        }
        covered ||= smooth.tuiActive;
        previous = shown;
      }
      expect(ahead).toBeGreaterThan(25);
      expect(covered).toBe(true);
      smooth.release(1.2, time);
      for (let i = 0; i < 400 && (frames.size || sim.replies.length); i++) {
        const shown = sim.frame();
        await Promise.resolve();
        expect(shown).toBeGreaterThanOrEqual(previous - 1e-6);
        previous = shown;
      }
      expect(sim.drawn).toBe(36);
      expect(frames.size).toBe(0);
      expect(smooth.tuiOffsetPx).toBe(0);
      expect(pane.region.hidden).toBe(true);
      const copies = pane.painted.images.length;
      sim.draw();
      await Promise.resolve();
      expect(pane.painted.images).toHaveLength(copies);
    },
  );

  test("notches batch once per frame without waiting for replies, touch catches the glide", async () => {
    const sim = simulation(80);
    const { smooth, pane } = sim;
    for (let i = 0; i < 6; i++) smooth.wheel(-100, 0, point);
    expect(sim.sent).toEqual([]);
    sim.draw();
    await Promise.resolve();
    sim.frame();
    expect(sim.sent).toEqual([8, 2]);
    for (let i = 0; i < 7; i++) {
      sim.frame();
      await Promise.resolve();
    }
    expect(pane.painted.text).toBe(0);
    const stopped = sim.position();
    smooth.touch(time);
    for (let i = 0; i < 35; i++) expect(sim.frame()).toBeCloseTo(stopped);
    smooth.drag(-120, point, time);
    smooth.release(0, time);
    for (let i = 0; i < 100; i++) sim.frame();
    expect(sim.position()).toBe(Math.round(stopped / CELL) * CELL - 120);
    expect(smooth.tuiActive).toBe(false);
    expect(frames.size).toBe(0);
  });

  test("a quick second flick carries speed and a held touch stops the picture", () => {
    function doubleFlick(pause: number) {
      const sim = simulation(80);
      const { smooth } = sim;
      smooth.touch(time);
      smooth.drag(20, point, time);
      smooth.release(1, time);
      for (let i = 0; i < 8; i++) sim.frame();
      const caught = sim.position();
      smooth.touch(time);
      for (let i = 0; i < pause; i++)
        expect(sim.frame()).toBeCloseTo(caught, 6);
      smooth.drag(20, point, time);
      smooth.release(1, time);
      for (let i = 0; i < 350; i++) sim.frame();
      expect(frames.size).toBe(0);
      return sim.position();
    }
    expect(doubleFlick(1)).toBeGreaterThan(doubleFlick(10));
  });

  test("precision wheels use supplied momentum and settle after the last pixel", () => {
    const sim = simulation(20);
    for (let i = 0; i < 40; i++) {
      sim.smooth.wheel(-2, 0, point);
      sim.frame();
    }
    for (let i = 0; i < 90; i++) sim.frame();
    expect(sim.position()).toBe(80);
    expect(frames.size).toBe(0);
  });

  function localPane(followScale = 1) {
    const pane = smoothPane({
      rows: 12,
      local: Array.from({ length: 60 }, (_, i) => "L" + i),
      now: () => time,
      followScale,
    });
    pane.present();
    pane.draw();
    expect(pane.smooth.enabled).toBe(false);
    pane.finishPreview();
    pane.draw();
    expect(pane.smooth.enabled).toBe(true);
    return pane;
  }
  test("local history follows scaled touch, reads ahead, preserves output and returns to live", async () => {
    const pane = localPane(0.5);
    const { smooth } = pane;
    smooth.touch(time);
    smooth.drag(45, point, time);
    tick();
    expect(smooth.offsetPx).toBe(90);
    expect(pane.reads.length).toBeGreaterThan(0);
    pane.draw();
    expect((48 - pane.top) * CELL + smooth.offsetPx).toBe(90);
    smooth.release(0, time);
    for (let n = 0; n < 60; n++) {
      tick();
      pane.draw();
    }
    const top = pane.top;
    expect(top).toBe(43);
    pane.output(["new"]);
    pane.draw();
    expect(pane.top).toBe(top);
    smooth.follow();
    pane.draw();
    await Promise.resolve();
    expect(pane.top).toBe(49);
    expect(pane.scrolledBack).toEqual([true, false]);
    expect(pane.calls).toEqual([]);
    expect(smooth.offsetPx).toBe(0);
  });
  test("a touch catches local motion even before the first engine draw", () => {
    const pane = localPane();
    const { smooth } = pane;
    smooth.page(10);
    tick();
    const visible = smooth.offsetPx;
    expect(visible).toBeGreaterThan(CELL);
    smooth.touch(time);
    pane.draw();
    for (let i = 0; i < 10; i++) {
      tick();
      pane.draw();
      expect((48 - pane.top) * CELL + smooth.offsetPx).toBeCloseTo(visible, 6);
    }
    smooth.dispose();
  });
  test("local page and wheel settle at the grid and clamp to live", () => {
    const pane = localPane();
    const drive = () => {
      for (let i = 0; i < 70; i++) {
        tick();
        pane.draw();
      }
      expect(frames.size).toBe(0);
      expect(pane.smooth.offsetPx).toBe(0);
    };
    expect(pane.smooth.page(10)).toBe(true);
    drive();
    expect(pane.top).toBe(38);
    pane.smooth.wheel(-120, 0, point);
    drive();
    expect(pane.top).toBe(35);
    pane.smooth.page(-80);
    drive();
    expect(pane.top).toBe(48);
    expect(pane.calls).toEqual([]);
  });
});
