import { beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import type { ConnectionClient } from "./api";
import { store } from "./store";
import { terminalScrollCache } from "./terminalScrollCache";
import {
  createTerminalSmoothScroll,
  keepsEditorHistory,
  type TerminalRefs,
} from "./components/terminal/terminalSession";
import { editorWheelToTerminal } from "./components/terminal/terminalGestures";
import type { RenderState, TerminalEngine } from "./terminalEngine";
import type { TerminalPresentationFrame } from "./terminalEndpointPresentation";
import { STYLE_FAINT, STYLE_INVERSE } from "./terminalScrollOverscan";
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

  test.each([1.25, 1.5, 1.75, 2])(
    "Windows DPR %p separates notches and precise travel",
    (dpr) => {
      const classify = (
        y: number,
        deltaX = 0,
        wheelDeltaY = 0,
        precision = false,
      ) =>
        wheelDeltaToLines(y, 0, CELL, 30, precision, false, 1, {
          dpr,
          deltaX,
          wheelDeltaY,
        });
      for (const unit of [100, 120]) {
        const y = Number((unit / dpr).toFixed(2));
        expect(classify(y)).toEqual({ lines: -3, precision: false });
        expect(classify(y, 0, -120)).toEqual({ lines: -3, precision: false });
        expect(classify(y, 0.1)).toEqual({ lines: -y / CELL, precision: true });
        expect(classify(y, 0, -3 * y)).toEqual({
          lines: -y / CELL,
          precision: true,
        });
        expect(classify(y, 0, -120, true).precision).toBe(true);
      }
      expect(classify(100.00000001).lines).toBe(-3);
      if (dpr === 1.25)
        for (const y of [80, 96, 100, 120, -80, -96, 80.0000001]) {
          const lines = -3 * Math.sign(y);
          expect(classify(y)).toEqual({ lines, precision: false });
          expect(classify(y, 0, -120 * Math.sign(y))).toEqual({
            lines,
            precision: false,
          });
          expect(classify(y, 0.125).precision).toBe(true);
          expect(classify(y, 0, 0, true).precision).toBe(true);
        }
      expect(classify(-7.25)).toEqual({ lines: 7.25 / CELL, precision: true });
      expect(classify(48, 0, -120)).toEqual({ lines: -3, precision: false });
    },
  );

  test("partial detents require matching ticks; arbitrary large pixels never inherit wheel gain", () => {
    const classify = (y: number, ticks?: number, burst = false) =>
      wheelDeltaToLines(y, 0, CELL, 30, false, burst, 1, {
        dpr: 1.25,
        wheelDeltaY: ticks,
      });
    expect(classify(10, -15)).toEqual({ lines: -0.375, precision: false });
    expect(classify(48, -60)).toEqual({ lines: -1.5, precision: false });
    expect(classify(48, -61)).toEqual({ lines: -2.4, precision: true });
    expect(classify(80.4, undefined, true)).toEqual({
      lines: -3,
      precision: false,
    });
    expect(classify(69, undefined, true)).toEqual({
      lines: -3.45,
      precision: true,
    });
    expect(classify(66.66, -200, true).precision).toBe(true);
    expect(classify(80, -240, true).precision).toBe(true);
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

const clocks = new Map<(at: number) => void, () => boolean>();
const frames = {
  get size() {
    return [...clocks.values()].filter((busy) => busy()).length;
  },
};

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
    dpr?: number;
    rows?: number;
    cols?: number;
    acceptsInput?: () => boolean;
    interacting?: () => boolean;
    mouseReporting?: boolean;
    now?: () => number;
    rtt?: number;
    send?: (lines: number, column: number, row: number) => void;
    /** The engine's canvas, in device pixels; else a plain element. */
    canvas?: { width: number; height: number };
    /** A herdr-core engine's own scrollback, screen included. */
    local?: string[];
    /** Shared ConnectionClient to verify cross-remount scroll cache reuse. */
    client?: ConnectionClient;
  } = {},
) {
  const cols = options.cols ?? 8;
  const rows = options.rows ?? 4;
  const local = options.local;
  // The screen's first line in `local`, pinned to the live bottom there.
  let top = local ? Math.max(0, local.length - rows) : 0;
  const clampTop = (line: number) =>
    Math.max(0, Math.min((local?.length ?? rows) - rows, line));
  const localState = () => linesState(local!.slice(top, top + rows), cols);
  const reads: number[] = [];
  const calls: string[] = [];
  const scrolls: number[] = [];
  const sources: string[] = [];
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
  let frames = 0;
  let gridCalls = 0;
  let beforeRender: (at: number) => void = () => {};
  const gpu: Parameters<TerminalEngine["setScroll"]>[] = [];
  const term = {
    cols,
    rows,
    drawing: false,
    predicting: false,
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
    deviceGrid: () => {
      gridCalls++;
      return { cellW: 8, cellH: CELL, dpr: options.dpr ?? 1 };
    },
    hasSelection: () => false,
    setScroll: (...args: Parameters<TerminalEngine["setScroll"]>) =>
      gpu.push(args),
    onBeforeRender(listener: (at: number) => void) {
      beforeRender = listener;
      return { dispose: () => clocks.delete(listener) };
    },
    screenBounds: () => ({ left: 0, top: 0, width: 64, height: rows * CELL }),
    cellSize: () => ({ width: 8, height: CELL }),
    // A local screen reads as the engine's scrollback unless a draw gave
    // its own state (a full-screen app's redraw).
    currentRenderState: () => (local && !ownState ? localState() : drawn),
    scrollPosition: () =>
      local ? { top, total: Math.max(rows, local.length), rows } : null,
    scrollLines(lines: number) {
      scrolls.push(lines);
      top = clampTop(top + lines);
    },
    scrollToTop() {
      top = 0;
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
    requestFrame: () => frames++,
    onSyncRender(listener: (state: RenderState | null) => void) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
  };
  const refs = {
    followShared: { current: !!options.followScale },
    paneId: { current: "pane" },
    desiredTerminal: { current: "terminal" },
    attachedTerminal: { current: "terminal" },
    presentation: { current: null },
    touchSelection: { current: null },
    idleClaude: { current: true },
    solo: { current: !!options.acceptsInput },
    isActivePane: { current: true },
    viewOnly: { current: false },
    framesPaused: { current: false },
  } as unknown as TerminalRefs;
  const client =
    options.client ??
    ({
      isCurrent: () => true,
      call: (
        method: string,
        params: {
          lines: number;
          direction: string;
          source: string;
          column: number;
          row: number;
        },
      ) => {
        if (method === "terminal.scroll") {
          sources.push(params.source);
          options.send?.(
            params.direction === "up" ? params.lines : -params.lines,
            params.column,
            params.row,
          );
        }
        calls.push(method);
        return new Promise(() => {});
      },
    } as unknown as ConnectionClient);
  const smooth = createTerminalSmoothScroll({
    term: term as unknown as TerminalEngine,
    client,
    refs,
    graphics: () => null,
    mouseReporting: () => options.mouseReporting ?? false,
    disposed: () => false,
    acceptsInput: options.acceptsInput,
    interacting: options.interacting,
    localHistory: () => !!local,
    scrolledBack: (back) => scrolledBack.push(back),
    now: options.now,
    roundTripMs: () => options.rtt ?? 80,
  });
  clocks.set(beforeRender, () => smooth.busy);
  return {
    smooth,
    term,
    refs,
    cache: terminalScrollCache(client),
    painted,
    created,
    gpu,
    get frames() {
      return frames;
    },
    get renders() {
      return renders;
    },
    get gridCalls() {
      return gridCalls;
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
    scrolls,
    sources,
    /** Methods called on the bridge. */
    calls,
    scrolledBack,
  };
}

describe("terminal scroll gestures", () => {
  beforeEach(() => {
    clocks.clear();
  });

  const point = { x: 21, y: 65 };
  let time = 0;
  function tick() {
    time += 1000 / 60;
    for (const fn of clocks.keys()) fn(time);
  }
  function claudePane(hint = "") {
    time = 0;
    const sent: number[] = [];
    const input = { accepted: true, interacting: false };
    const pane = smoothPane({
      rows: 36,
      cols: 90,
      mouseReporting: true,
      now: () => time,
      acceptsInput: () => input.accepted,
      interacting: () => input.interacting,
      send: (n) => sent.push(n),
    });
    pane.term.buffer.active.type = "alternate";
    pane.finishPreview();
    const draw = (
      up: number,
      opts: {
        menu?: boolean;
        replacement?: boolean;
        prefix?: string;
        sticky?: boolean;
        typed?: string;
      } = {},
    ) => {
      const lines = Array.from(
        { length: 31 },
        (_, i) => `${opts.prefix ?? "Line"} ${100 + i - up}`,
      );
      if (opts.sticky ?? up > 0) {
        lines[0] = "❯ question 36";
        lines[30] =
          "  Line 39-23 word word word wor Jump to bottom (ctrl+end) ↓ rd";
      }
      if (opts.replacement) lines.fill("dialog");
      pane.present();
      const state = linesState(
        [
          ...lines,
          "   ◐ medium · /effort",
          "─".repeat(72) + " a-named-session ─",
          `❯ ${opts.typed ?? hint}`,
          "─".repeat(90),
          opts.menu
            ? "enter to confirm"
            : "  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents",
        ],
        90,
      );
      if (hint && opts.typed === undefined) {
        const start = 33 * 90 + 2;
        state.styleFlags![start] = STYLE_INVERSE;
        state.styleFlags!.fill(STYLE_FAINT, start + 1, start + hint.length);
      }
      pane.draw(state);
    };
    draw(0);
    const stored = () =>
      pane.cache.tuiStore.peek(pane.cache.key("pane", "terminal"));
    return { ...pane, input, draw, sent, stored };
  }

  function grokPane() {
    time = 0;
    const sent: number[] = [];
    const pane = smoothPane({
      rows: 36,
      cols: 80,
      mouseReporting: true,
      now: () => time,
      acceptsInput: () => true,
      send: (n) => sent.push(n),
    });
    pane.term.buffer.active.type = "alternate";
    pane.finishPreview();
    const draw = (
      up: number,
      mode: "working" | "menu" | "idle" | "scrolled" = "working",
    ) => {
      const lines = Array.from(
        { length: 28 },
        (_, i) => `Output ${100 + i - up}`,
      );
      if (mode === "menu") lines[26] = "    ❯ /tutorial     Quick tips";
      if (mode === "scrolled")
        lines[27] = "                                    ▼";
      pane.present();
      pane.draw(
        linesState(
          [
            "",
            `  main ~/example         ${50 - up}k / 300k │ [Dashboard]`,
            "",
            ...lines,
            mode === "idle"
              ? "Output " + (128 - up)
              : `  ⠴ Working ${up}s   ${up > 0 && mode !== "scrolled" ? "[↓]" : ""}[stop]`,
            "  ╭" + "─".repeat(74) + "╮",
            "  │ ❯ " +
              (mode === "menu" ? "/" : "Build anything").padEnd(71) +
              "│",
            "  ╰" + "─".repeat(60) + " Grok · Ask ──╯",
            "  Shift+Tab:mode   │   Ctrl+c:cancel   [unified]",
          ],
          80,
        ),
      );
    };
    const stored = () =>
      pane.cache.tuiStore.peek(pane.cache.key("pane", "terminal"));
    return { ...pane, sent, draw, stored };
  }

  test("Grok Build passively records only transcript rows despite dashboard and status redraws", () => {
    jest.useFakeTimers();
    const p = grokPane();
    try {
      p.draw(0, "idle");
      jest.advanceTimersByTime(1000);
      tick();
      expect(p.sent).toEqual([]);
      p.draw(0);
      p.draw(-3);
      const first = p.stored()!;
      expect(first.band).toEqual({ regionTop: 3, regionBottom: 30 });
      expect(first.above.map((r) => r.key)).toEqual([
        "Output 100",
        "Output 101",
        "Output 102",
      ]);
      p.draw(3);
      const next = p.stored()!;
      expect(next.below.map((r) => r.key)).toEqual(
        Array.from({ length: 6 }, (_, i) => `Output ${125 + i}`),
      );
      expect(
        [...next.above, ...next.screen, ...next.below].every((r) =>
          r.key.startsWith("Output "),
        ),
      ).toBe(true);
      p.draw(5, "scrolled");
      const scrolled = p.stored()!;
      expect(scrolled.band?.regionBottom).toBe(29);
      expect(scrolled.screen.at(-1)?.key).toBe("Output 121");
      p.draw(6, "menu");
      expect(p.stored()).toBe(scrolled);
      expect(p.sent).toEqual([]);
    } finally {
      p.smooth.dispose();
      jest.useRealTimers();
    }
  });

  test("Grok wheel measures one report, reads ahead only on a solo gesture and stops at a picker", () => {
    for (const solo of [true, false]) {
      const p = grokPane();
      try {
        p.refs.solo.current = solo;
        p.draw(0);
        p.smooth.wheel(-100, 0, point);
        tick();
        // Only a solo view can probe one report and refill beyond the gesture.
        expect(p.sent).toEqual([solo ? 1 : 3]);
        p.draw(p.sent[0]!);
        tick();
        expect(p.smooth.tuiOffsetPx).not.toBe(0);
        expect(p.gpu.at(-1)?.slice(1, 3)).toEqual([3, 31]);
        const reports = p.sent.reduce((a, b) => a + b, 0);
        if (solo) expect(reports).toBeGreaterThan(4);
        else expect(reports).toBeLessThanOrEqual(4);
        p.draw(1, "menu");
        for (let i = 0; i < 30; i++) tick();
        expect(p.sent.reduce((a, b) => a + b, 0)).toBe(reports);
        expect(p.smooth.tuiActive).toBe(false);
      } finally {
        p.smooth.dispose();
      }
    }
  });

  test("live TUI recording captures streaming, page keys and gaps, never pinned chrome or an unrelated replacement", () => {
    const p = claudePane();
    try {
      p.draw(-2);
      p.draw(-5);
      expect(p.stored()?.above.map((r) => r.key)).toEqual([
        "Line 100",
        "Line 101",
        "Line 102",
        "Line 103",
        "Line 104",
      ]);
      expect(p.sent).toEqual([]);
      p.smooth.page(10);
      p.draw(5);
      const stored = p.stored()!;
      expect(stored.band).toEqual({ regionTop: 1, regionBottom: 29 });
      expect(stored.below.map((r) => r.key)).toEqual(
        Array.from({ length: 11 }, (_, i) => `Line ${125 + i}`),
      );
      for (let i = 0; i < 40; i++) tick();
      p.draw(9);
      p.draw(0);
      const next = p.stored()!;
      const text = [...next.above, ...next.screen, ...next.below].map(
        (r) => r.key,
      );
      expect(text).toEqual(
        Array.from({ length: 44 }, (_, i) => `Line ${92 + i}`),
      );
      p.draw(0, { replacement: true });
      expect(p.stored()).toBe(next);
      p.draw(0, { prefix: "Different" });
      p.draw(-2, { prefix: "Different" });
      expect(p.stored()?.above.map((r) => r.key)).toEqual([
        "Different 100",
        "Different 101",
      ]);
    } finally {
      p.smooth.dispose();
    }
  });

  test("continuous output reuses styled rows and respects the pane transcript budget", () => {
    const p = claudePane();
    try {
      p.draw(-1);
      const first = p.stored()!;
      p.draw(-1);
      expect(p.stored()).toBe(first);
      p.draw(-2);
      expect(p.stored()!.screen[0]).toBe(first.screen[1]);
      for (let i = 3; i <= 2050; i++) p.draw(-i);
      const { above, screen, below } = p.stored()!;
      expect(above.length + screen.length + below.length).toBe(2000);
      expect(above.at(-1)?.key).toBe("Line 2149");
      expect(p.sent).toEqual([]);
    } finally {
      p.smooth.dispose();
    }
  });

  test("one quiet idle probe pins the entire original Claude band through sticky header, label and return", () => {
    jest.useFakeTimers();
    try {
      const p = claudePane('Try "fix typecheck errors"');
      jest.advanceTimersByTime(219);
      tick();
      expect(p.sent).toEqual([]);
      jest.advanceTimersByTime(1);
      expect(p.sent).toEqual([-1]);
      for (let i = 0; i < 6; i++) tick();
      expect(p.sent).toEqual([-1, 2]);
      const strip = p.gpu.at(-1)![3]!;
      expect(strip.length).toBe(31);
      p.draw(1);
      tick();
      expect(p.sent).toEqual([-1, 2, 8, 8, 3]);
      p.draw(20);
      tick();
      expect(p.sent.slice(5)).toEqual([8, 8]);
      p.draw(36);
      tick();
      expect(p.sent.slice(7)).toEqual([-8, -8, -4]);
      p.draw(17);
      tick();
      expect(p.sent.slice(10)).toEqual([-8, -8, -1]);
      expect(
        p.gpu.every(
          ([y, top, end, rows]) =>
            y === 31 * CELL && top === 0 && end === 31 && rows === strip,
        ),
      ).toBe(true);
      p.draw(0);
      tick();
      expect(p.smooth.tuiActive).toBe(false);
      const text = p.stored()!.above.map((r) => r.key);
      expect(text).toEqual(
        Array.from({ length: 35 }, (_, i) => `Line ${65 + i}`),
      );
      expect(p.stored()?.below).toEqual([]);
      p.smooth.checkWarm();
      jest.advanceTimersByTime(1000);
      tick();
      expect(p.sent.length).toBe(13);
      p.smooth.wheel(-100, 0, point);
      tick();
      expect(p.smooth.tuiOffsetPx).toBeGreaterThan(0);
      p.smooth.dispose();
    } finally {
      jest.useRealTimers();
    }
  });

  test("late Ink chrome on both legs neither interrupts nor contaminates a probe", () => {
    jest.useFakeTimers();
    try {
      const p = claudePane();
      jest.advanceTimersByTime(520);
      for (let i = 0; i < 6; i++) tick();
      p.draw(1, { sticky: false });
      tick();
      p.draw(1);
      tick();
      expect(p.sent).toEqual([-1, 2, 8, 8, 5]);
      p.draw(22);
      tick();
      p.draw(36);
      tick();
      p.draw(17);
      tick();
      p.draw(0, { sticky: true });
      for (let i = 0; i < 10; i++) tick();
      expect(p.smooth.tuiActive).toBe(true);
      p.draw(0);
      tick();
      expect(p.smooth.tuiActive).toBe(false);
      expect(p.stored()?.above.map((r) => r.key)).toEqual(
        Array.from({ length: 35 }, (_, i) => `Line ${65 + i}`),
      );
      expect(p.stored()?.below).toEqual([]);
      expect(p.stored()?.gainVerified).toBe(true);
      p.smooth.dispose();
    } finally {
      jest.useRealTimers();
    }
  });

  test("a suggestion can warm, but the same text entered in the prompt cancels the probe", () => {
    jest.useFakeTimers();
    const suggestion = "可以，按这个写法放进论文";
    const p = claudePane(suggestion);
    try {
      jest.advanceTimersByTime(220);
      for (let i = 0; i < 6; i++) tick();
      p.draw(1);
      tick();
      expect(p.smooth.tuiActive).toBe(true);
      p.draw(20, { typed: suggestion });
      expect(p.smooth.tuiActive).toBe(false);
      expect(p.sent.slice(-3)).toEqual([-8, -8, -5]);
    } finally {
      p.smooth.dispose();
      jest.useRealTimers();
    }
  });

  test("a bottom nudge cannot strand a cold flick or poison the first solo refill", () => {
    for (const solo of [true, false]) {
      const p = claudePane();
      try {
        p.refs.solo.current = solo;
        p.smooth.wheel(80, 0, point, { wheelDeltaY: -120 });
        tick();
        expect(p.sent).toEqual([]);
        for (let i = 0; i < 3; i++)
          p.smooth.wheel(-80, 0, point, { wheelDeltaY: 120 });
        tick();
        const reports = p.sent.reduce((a, b) => a + b, 0);
        expect(reports).toBeGreaterThanOrEqual(9);
        expect(reports).toBeLessThanOrEqual(23);
        if (solo) expect(reports).toBeGreaterThan(9);
        else {
          expect(reports).toBe(9);
          p.refs.solo.current = true;
          p.smooth.wheel(-80, 0, point, { wheelDeltaY: 120 });
          tick();
          expect(p.sent.reduce((a, b) => a + b, 0)).toBeGreaterThan(12);
        }
      } finally {
        p.smooth.dispose();
      }
    }
  });

  test("prewarm refuses a viewer, inactive or busy pane, menu, selection and disabled input", () => {
    jest.useFakeTimers();
    try {
      for (const prevent of [
        (p: ReturnType<typeof claudePane>) => {
          p.input.accepted = false;
        },
        (p: ReturnType<typeof claudePane>) => {
          p.input.interacting = true;
        },
        (p: ReturnType<typeof claudePane>) => {
          p.draw(-3);
        },
        (p: ReturnType<typeof claudePane>) => {
          p.refs.solo.current = false;
        },
        (p: ReturnType<typeof claudePane>) => {
          p.refs.isActivePane.current = false;
        },
        (p: ReturnType<typeof claudePane>) => {
          p.refs.idleClaude.current = false;
        },
        (p: ReturnType<typeof claudePane>) => {
          p.refs.viewOnly.current = true;
        },
        (p: ReturnType<typeof claudePane>) => {
          p.refs.followShared.current = true;
        },
        (p: ReturnType<typeof claudePane>) => {
          p.refs.framesPaused.current = true;
        },
        (p: ReturnType<typeof claudePane>) => {
          p.term.hasSelection = () => true;
        },
        (p: ReturnType<typeof claudePane>) => {
          p.draw(0, { menu: true });
        },
        (p: ReturnType<typeof claudePane>) => {
          p.draw(0, { typed: 'Try "fix typecheck errors"' });
        },
        (p: ReturnType<typeof claudePane>) => {
          p.cache.markUserBusy();
        },
        (p: ReturnType<typeof claudePane>) => {
          p.term.predicting = true;
        },
      ]) {
        const p = claudePane();
        prevent(p);
        jest.advanceTimersByTime(600);
        tick();
        expect(p.sent).toEqual([]);
        p.smooth.dispose();
      }
    } finally {
      jest.useRealTimers();
    }
  });

  test("taking over before the idle probe replies pipelines the complete flick", () => {
    jest.useFakeTimers();
    const p = claudePane();
    try {
      jest.advanceTimersByTime(220);
      for (let i = 0; i < 6; i++) tick();
      expect(p.sent).toEqual([-1, 2]);
      for (let i = 0; i < 3; i++)
        p.smooth.wheel(-80, 0, point, { wheelDeltaY: 120 });
      tick();
      const total = p.sent.reduce((a, b) => a + b, 0);
      expect(total).toBeGreaterThanOrEqual(9);
      expect(total).toBeLessThanOrEqual(23);
    } finally {
      p.smooth.dispose();
      jest.useRealTimers();
    }
  });

  test("up takes over a probe; key, click, selection, resize, output or observer cancels it", () => {
    jest.useFakeTimers();
    try {
      for (const reason of [
        "up",
        "key",
        "click",
        "selection",
        "resize",
        "output",
        "menu",
        "observer",
        "control lost",
      ]) {
        const p = claudePane();
        jest.advanceTimersByTime(530);
        for (let i = 0; i < 6; i++) tick();
        p.draw(1);
        if (reason === "up") {
          p.smooth.wheel(-100, 0, point);
          tick();
          expect(p.smooth.tuiOffsetPx).toBeGreaterThan(-CELL);
          expect(p.sent.slice(1).every((v) => v > 0)).toBe(true);
        } else {
          if (reason === "key") p.smooth.follow();
          if (reason === "click") p.smooth.snap(70);
          if (reason === "selection") p.term.hasSelection = () => true;
          if (reason === "resize") p.smooth.reset();
          if (reason === "output") p.draw(0, { replacement: true });
          if (reason === "menu") p.draw(1, { menu: true });
          if (reason === "observer") p.refs.solo.current = false;
          if (reason === "control lost") p.refs.viewOnly.current = true;
          tick();
          expect(p.sent).toEqual(
            reason === "control lost" ? [-1, 2] : [-1, 2, -2],
          );
          expect(p.smooth.tuiActive).toBe(false);
          expect(p.smooth.busy).toBe(false);
        }
        p.smooth.dispose();
      }
    } finally {
      jest.useRealTimers();
    }
  });
  function simulation(rtt: number, jitter = 0) {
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
        const due = time + rtt * (1 + jitter * Math.sin(sent.length * 7));
        replies.push({ due: Math.max(replies.at(-1)?.due ?? 0, due), lines });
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

  test.each([500, 800, 1000, 1200])(
    "a delayed TUI batch stays covered at %i ms RTT with jitter",
    async (rtt) => {
      const sim = simulation(rtt, 0.35);
      sim.draw();
      await Promise.resolve();
      sim.smooth.touch(time);
      let previous = 0,
        peak = 0;
      for (let t = 0; t < 1000; t++) {
        if (t < 240) sim.smooth.drag(1, point, time);
        if (t === 240) sim.smooth.release(0, time);
        const shown = sim.frame();
        await Promise.resolve();
        expect(shown).toBeGreaterThanOrEqual(previous - 1e-6);
        peak = Math.max(peak, shown - previous);
        previous = shown;
        if (t > 240 && !frames.size && !sim.replies.length) break;
      }
      expect(peak).toBeLessThan(CELL);
      expect(previous).toBe(240);
      expect(sim.smooth.tuiOffsetPx).toBe(0);
      expect(sim.pane.calls).not.toContain("terminal.history");
      expect(sim.pane.calls).not.toContain("terminal.resize");
      if (process.env.SCROLL_BENCH)
        console.log({
          rtt,
          peakPx: peak,
          rows: sim.drawn,
          requests: sim.sent.length,
        });
    },
  );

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
      expect(pane.gpu.at(-1)).toEqual([0]);
      expect(pane.gpu.some(([, top, end]) => top === 1 && end === 37)).toBe(
        true,
      );
      expect(pane.created).toHaveLength(0);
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
    // Cold probe caps the first request before rowsPerWheel is measured so a
    // multi-row-per-wheel TUI never overshoots past the band; once learned,
    // remaining notches stream smoothly without waiting for every reply.
    expect(sim.sent.length).toBe(1);
    expect(sim.sent[0]).toBeGreaterThanOrEqual(1);
    expect(sim.sent[0]).toBeLessThanOrEqual(4);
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
  test("typing during a precommitted detent reverses it without jumping or restarting on repeat", () => {
    const pane = localPane();
    pane.smooth.wheel(-100, 0, point);
    tick();
    pane.draw();
    const position = () => (48 - pane.top) * CELL + (pane.gpu.at(-1)?.[0] ?? 0);
    const initial = position();
    expect(initial).toBe(6);
    pane.smooth.follow(true);
    expect(position()).toBe(initial);
    for (let i = 0; i < 40; i++) {
      if (pane.top < 48) pane.smooth.follow(true);
      tick();
      pane.draw();
      expect(position()).toBeLessThanOrEqual(initial);
    }
    expect(position()).toBe(0);
    expect(pane.smooth.busy).toBe(false);
    pane.smooth.dispose();
  });

  test("forwarding a non-typing control or release does not follow live", () => {
    for (const key of ["Esc", "PageUp", "PageDown"] as const)
      expect(keepsEditorHistory([{ key, mods: 0 }])).toBe(true);
    expect(keepsEditorHistory([{ key: "Char", char: "c", mods: 2 }])).toBe(
      true,
    );
    expect(
      keepsEditorHistory([
        { key: "Char", char: "c", mods: 0, kind: "release" },
      ]),
    ).toBe(true);
    expect(keepsEditorHistory(new Uint8Array([3]))).toBe(true);
    expect(keepsEditorHistory([{ key: "Char", char: "c", mods: 0 }])).toBe(
      false,
    );
    expect(keepsEditorHistory(null)).toBe(false);
  });

  test.each([
    [".prompt-editor", ".prompt-editor-textarea"],
    [".prompt-editor", ".cm-scroller"],
    [".shell-editor", ".prompt-editor-textarea"],
    [".shell-editor", "[role=listbox]"],
  ])("%s delegates wheel only beyond the %s boundary", (editor, selector) => {
    const pane = localPane();
    const scroller = { scrollTop: 0, clientHeight: 40, scrollHeight: 40 };
    const target = {
      closest: (query: string) =>
        query.split(", ").includes(editor)
          ? {}
          : query.includes(selector)
            ? scroller
            : null,
    };
    const wheel = (deltaY: number) => {
      const event = { target, deltaY, deltaMode: 0 } as unknown as WheelEvent;
      if (!editorWheelToTerminal(event)) return false;
      pane.smooth.wheel(event.deltaY, event.deltaMode, point, event);
      return true;
    };
    expect(wheel(0)).toBe(false);
    expect(wheel(-100)).toBe(true);
    tick();
    pane.draw();
    expect(pane.top).toBe(45);
    scroller.scrollHeight = 160;
    expect(wheel(12)).toBe(false);
    expect(wheel(-12)).toBe(true);
    scroller.scrollTop = 30;
    expect(wheel(-12)).toBe(false);
    expect(wheel(12)).toBe(false);
    scroller.scrollTop = 119.5;
    expect(wheel(-12)).toBe(false);
    expect(wheel(12)).toBe(true);
    pane.smooth.dispose();
  });
  test("cold Windows notch and precision reversal use the engine clock, with no wheel-handler reads", () => {
    const pane = smoothPane({
      rows: 12,
      local: Array.from({ length: 60 }, (_, i) => `L${i}`),
      dpr: 1.25,
      now: () => time,
    });
    pane.present();
    pane.finishPreview();
    pane.draw();
    pane.smooth.wheel(-80, 0, point, { wheelDeltaY: 120 });
    expect(pane.reads).toEqual([]);
    expect(pane.top).toBe(48);
    expect(pane.gpu).toEqual([]);
    tick();
    pane.draw();
    const position = () => (48 - pane.top) * CELL + (pane.gpu.at(-1)?.[0] ?? 0);
    expect(position()).toBe(6);
    pane.smooth.wheel(0.8, 0, point, { deltaX: 0.2 });
    tick();
    pane.draw();
    expect(position()).toBe(5);
    pane.smooth.wheel(9.6, 0, point);
    tick();
    pane.draw();
    expect(position()).toBe(0);
    expect(pane.reads).toEqual([]);
    pane.smooth.dispose();
  });

  test.each([60, 120, 240])(
    "one notch has one WASM commit and one reusable strip at %i Hz",
    (hz) => {
      const pane = localPane();
      pane.smooth.wheel(-100, 0, point);
      let last = 0;
      for (let frame = 0; frame < hz / 2; frame++) {
        time += 1000 / hz;
        for (const fn of clocks.keys()) fn(time);
        if (!frame) pane.draw();
        const y = (48 - pane.top) * CELL + (pane.gpu.at(-1)?.[0] ?? 0);
        expect(y).toBeGreaterThanOrEqual(last);
        expect(y).toBeLessThanOrEqual(3 * CELL);
        last = y;
      }
      expect(last).toBe(60);
      expect(pane.scrolls).toEqual([-3]);
      expect(pane.reads).toEqual([]);
      expect(pane.gpu[0]?.[3]?.map((row) => row.key)).toEqual([
        "L57",
        "L58",
        "L59",
      ]);
      expect(
        new Set(pane.gpu.filter(([y]) => y).map((frame) => frame[3])).size,
      ).toBe(1);
      expect(pane.smooth.busy).toBe(false);
      pane.smooth.dispose();
    },
  );

  test("selection interrupts a precommitted wheel on the nearest visible row", () => {
    const pane = localPane();
    pane.smooth.wheel(-100, 0, point);
    tick();
    pane.draw();
    expect(pane.top).toBe(45);
    expect(pane.gpu.at(-1)?.[0]).toBe(-54);
    pane.smooth.snap();
    pane.draw();
    expect(pane.gpu.at(-1)).toEqual([0]);
    expect(pane.top).toBe(48);
    expect(pane.smooth.busy).toBe(false);
    pane.smooth.dispose();
  });

  test("a click on either side of a translated row boundary keeps the clicked line", () => {
    for (const [y, expected] of [
      [4, 47],
      [8, 48],
    ]) {
      const pane = localPane();
      pane.smooth.wheel(-100, 0, point);
      tick();
      pane.draw();
      expect(pane.gpu.at(-1)?.[0]).toBe(-54);
      pane.smooth.snap(y);
      expect(pane.top).toBe(expected);
      expect(pane.gpu.at(-1)).toEqual([0]);
      pane.smooth.dispose();
    }
  });

  test("a stationary touch holds its fractional offset without requesting more frames", () => {
    const pane = localPane();
    pane.smooth.touch(time);
    pane.smooth.drag(13, point, time);
    tick();
    pane.draw();
    expect(pane.smooth.layer.active).toBe(true);
    expect(pane.frames).toBe(1);
    const offset = pane.gpu.at(-1);
    for (let i = 0; i < 30; i++) tick();
    expect(pane.frames).toBe(1);
    expect(pane.gpu.at(-1)).toBe(offset);
    pane.smooth.release(0, time);
    expect(pane.frames).toBe(2);
    for (let i = 0; i < 30; i++) {
      tick();
      pane.draw();
    }
    expect(pane.gpu.at(-1)).toEqual([0]);
    expect(pane.smooth.busy).toBe(false);
    pane.smooth.dispose();
  });

  test("eight high-resolution Windows ticks add up to a single three-row detent", () => {
    const pane = localPane();
    for (let i = 0; i < 8; i++) {
      pane.smooth.wheel(-12.5, 0, point, { wheelDeltaY: 15 });
      tick();
      pane.draw();
    }
    for (let i = 0; i < 30; i++) {
      tick();
      pane.draw();
    }
    expect(pane.top).toBe(45);
    expect(pane.smooth.busy).toBe(false);
    pane.smooth.dispose();
  });

  test("keyboard page replies animate the measured TUI band without injecting any wheel reports", () => {
    const pane = smoothPane({
      rows: 16,
      mouseReporting: true,
      now: () => time,
    });
    const screen = (n: number) =>
      linesState(
        [
          "menu",
          ...Array.from({ length: 14 }, (_, i) => `R${i + n}`),
          "status",
        ],
        8,
      );
    pane.finishPreview();
    pane.present();
    pane.draw(screen(10));
    expect(pane.smooth.page(14)).toBe(true);
    pane.draw(screen(7));
    expect(pane.gpu.at(-1)?.slice(0, 3)).toEqual([-60, 1, 15]);
    expect(pane.gpu.at(-1)?.[3]?.map((row) => row.key)).toEqual([
      "R21",
      "R22",
      "R23",
    ]);
    tick();
    expect(pane.gpu.at(-1)?.[0]).toBeGreaterThan(-60);
    expect(pane.gpu.at(-1)?.[0]).toBeLessThan(0);
    for (let i = 0; i < 30; i++) tick();
    expect(pane.smooth.busy).toBe(false);
    expect(pane.gpu.at(-1)).toEqual([0]);
    expect(pane.sources).toEqual(["page-key"]);
    pane.smooth.dispose();
  });

  test("remote history page preserves the bridge source and can animate larger than the hash overlap", () => {
    const pane = smoothPane({ rows: 12, now: () => time });
    const allowed = spyOn(store, "terminalScrollReason").mockReturnValue(null);
    try {
      const draw = (top: number) => {
        pane.present({ top, total: 50, rows: 12, cols: 8, revision: 1 });
        pane.draw(
          linesState(
            Array.from({ length: 12 }, (_, i) => `R${top + i}`),
            8,
          ),
        );
      };
      pane.finishPreview();
      draw(38);
      expect(pane.smooth.page(10)).toBe(true);
      draw(28);
      expect(pane.gpu.at(-1)?.slice(0, 3)).toEqual([-200, 0, 12]);
      for (let i = 0; i < 30; i++) tick();
      expect(pane.smooth.page(-5)).toBe(true);
      draw(33);
      expect(pane.gpu.at(-1)?.slice(0, 3)).toEqual([100, 0, 12]);
      expect(pane.sources).toEqual(["page-key", "history"]);
      draw(34);
      expect(pane.gpu.at(-1)).toEqual([0]);
      expect(pane.smooth.busy).toBe(false);
    } finally {
      allowed.mockRestore();
      pane.smooth.dispose();
    }
  });

  test("a bounded history rollover needs a unique shift; a replacement clears old output", () => {
    const pane = smoothPane({ rows: 12, now: () => time });
    pane.finishPreview();
    const draw = (revision: number, lines: string[]) => {
      pane.present({ revision, rows: 12, cols: 8, top: 20, total: 32 });
      pane.draw(linesState(lines, 8));
    };
    const alternating = Array.from({ length: 13 }, (_, i) => String(i % 2));
    draw(1, alternating.slice(0, 12));
    draw(2, alternating.slice(1));
    expect(pane.smooth.layer.active).toBe(false);
    const unique = Array.from({ length: 14 }, (_, i) => `r${i}`);
    draw(3, unique.slice(0, 12));
    draw(4, unique.slice(2));
    expect(pane.gpu.at(-1)?.[0]).toBe(40);
    draw(5, ["r2", ...alternating.slice(2)]);
    expect(pane.gpu.at(-1)).toEqual([0]);
    pane.smooth.dispose();
  });

  test("the first scrollback line glides without enabling input on a history-free pane", () => {
    const pane = smoothPane({
      rows: 12,
      local: Array.from({ length: 12 }, (_, i) => `L${i}`),
      now: () => time,
    });
    pane.finishPreview();
    pane.present();
    pane.draw();
    expect(pane.smooth.enabled).toBe(false);
    pane.output(["L12"]);
    pane.draw();
    expect(pane.smooth.enabled).toBe(true);
    expect(pane.gpu.at(-1)?.[0]).toBe(CELL);
    expect(pane.gpu.at(-1)?.[3]?.[0]?.key).toBe("L0");
    pane.smooth.dispose();
  });

  test("new output during a stepped return to live never pulls the viewport back", () => {
    const pane = localPane();
    pane.smooth.page(3);
    for (let i = 0; i < 24; i++) {
      tick();
      pane.draw();
    }
    expect(pane.top).toBe(45);
    pane.smooth.follow(true);
    tick();
    pane.draw();
    expect(pane.top).toBe(48);
    expect(pane.smooth.layer.active).toBe(true);
    pane.output(["L60", "L61"]);
    tick();
    pane.draw();
    expect(pane.top).toBe(50);
    expect(pane.smooth.layer.active).toBe(false);
    expect(pane.smooth.busy).toBe(false);
    pane.smooth.dispose();
  });

  test("incremental output draws the previous top rows immediately, without moving history", () => {
    const pane = localPane();
    pane.output(["line60", "line61"]);
    pane.draw();
    expect(pane.top).toBe(50);
    expect(pane.gpu.at(-1)?.[0]).toBe(40);
    expect(pane.gpu.at(-1)?.[3]?.map((row) => row.key)).toEqual(["L48", "L49"]);
    expect(pane.frames).toBe(1);
    tick();
    expect(pane.gpu.at(-1)?.[0]).toBeGreaterThan(0);
    expect(pane.gpu.at(-1)?.[0]).toBeLessThan(40);
    for (let i = 0; i < 15; i++) tick();
    expect(pane.smooth.busy).toBe(false);
    const frames = pane.frames;
    for (let i = 0; i < 20; i++) {
      tick();
      pane.draw();
    }
    expect(pane.frames).toBe(frames);
    expect(pane.gpu.at(-1)).toEqual([0]);
    expect(pane.top).toBe(50);
    expect(pane.reads).toEqual([]);
    pane.smooth.dispose();
  });

  test.each(["clear", "alternate", "theme", "echo"])(
    "output glide stops on %s",
    (change) => {
      const pane = localPane();
      pane.output(["line60"]);
      pane.draw();
      expect(pane.smooth.layer.active).toBe(true);
      if (change === "clear") {
        for (const text of ["\x1b", "[2", "J"])
          pane.smooth.presented({
            incremental: true,
            text,
          } as TerminalPresentationFrame);
      } else if (change === "alternate")
        pane.term.buffer.active.type = "alternate";
      else if (change === "theme")
        pane.term.options.theme = { background: "#fff", foreground: "#222" };
      else pane.term.predicting = true;
      tick();
      pane.draw();
      expect(pane.smooth.busy).toBe(false);
      expect(pane.gpu.at(-1)).toEqual([0]);
      if (change === "echo" || change === "alternate") {
        pane.output(["line61"]);
        pane.draw();
        expect(pane.smooth.layer.active).toBe(false);
      }
      pane.smooth.dispose();
    },
  );

  test("bursting output cancels the old glide; touching history owns the display", () => {
    const pane = localPane();
    for (let i = 0; i < 5; i++) {
      pane.output([`small${i}`]);
      pane.draw();
      tick();
    }
    expect(pane.smooth.layer.active).toBe(false);
    pane.output(Array.from({ length: 500 }, (_, i) => `large${i}`));
    pane.draw();
    expect(pane.top).toBe(553);
    expect(pane.smooth.layer.active).toBe(false);
    time += 200;
    pane.output(["more"]);
    pane.draw();
    time += 200;
    pane.output(["more2"]);
    pane.draw();
    expect(pane.smooth.layer.active).toBe(true);
    pane.smooth.touch(time);
    expect(pane.smooth.layer.active).toBe(false);
    pane.smooth.drag(CELL * 3, point, time);
    tick();
    pane.draw();
    const top = pane.top;
    pane.output(["latest"]);
    pane.draw();
    expect(pane.top).toBe(top);
    expect(pane.smooth.layer.active).toBe(false);
    pane.smooth.dispose();
  });

  test("remote history glides on live output, never while scrolled back", () => {
    const pane = smoothPane({ rows: 12, now: () => time });
    pane.finishPreview();
    const draw = (top: number, total: number, revision: number) => {
      pane.present({ top, total, rows: 12, cols: 8, revision });
      pane.draw(
        linesState(
          Array.from({ length: 12 }, (_, i) => `R${top + i}`),
          8,
        ),
      );
    };
    draw(10, 22, 1);
    draw(11, 23, 2);
    expect(pane.gpu.at(-1)?.[0]).toBe(20);
    draw(6, 23, 2);
    expect(pane.smooth.layer.active).toBe(false);
    draw(6, 24, 3);
    expect(pane.smooth.layer.active).toBe(false);
    pane.smooth.dispose();
  });

  test("reduced motion prevents automatic output glide", () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { matchMedia: () => ({ matches: true }) },
    });
    try {
      const pane = localPane();
      pane.output(["line60"]);
      pane.draw();
      expect(pane.gpu).toEqual([]);
      expect(pane.smooth.busy).toBe(false);
      pane.smooth.page(10);
      tick();
      pane.draw();
      expect(pane.top).toBe(39);
      pane.smooth.wheel(80, 0, point, { wheelDeltaY: -120 });
      tick();
      pane.draw();
      expect(pane.top).toBe(42);
      expect(pane.gpu).toEqual([]);
      pane.smooth.dispose();
    } finally {
      if (original) Object.defineProperty(globalThis, "window", original);
      else Reflect.deleteProperty(globalThis, "window");
    }
  });
  test("nearby top and bottom jumps glide; distant jumps do not race through history", () => {
    const pane = localPane();
    expect(pane.smooth.jump(false)).toBe(true);
    expect(pane.top).toBe(0);
    pane.smooth.page(-20);
    for (let i = 0; i < 40; i++) {
      tick();
      pane.draw();
    }
    expect(pane.top).toBe(20);
    pane.smooth.jump(false);
    tick();
    pane.draw();
    expect(pane.top).toBeGreaterThan(0);
    expect(pane.top).toBeLessThan(20);
    pane.smooth.follow(true);
    tick();
    pane.draw();
    expect(pane.top).toBeLessThan(48);
    for (let i = 0; i < 40; i++) {
      tick();
      pane.draw();
    }
    expect(pane.top).toBe(48);
    pane.smooth.dispose();
  });

  test("local history follows scaled touch with one trailing row, preserves output and returns to live", async () => {
    const pane = localPane(0.5);
    const { smooth } = pane;
    smooth.touch(time);
    smooth.drag(45, point, time);
    tick();
    expect(smooth.offsetPx).toBe(90);
    expect(pane.reads).toEqual([]);
    pane.draw();
    expect(pane.gpu.at(-1)?.[3]?.map((r) => r.key)).toEqual(["L55"]);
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

  test("local scroll drops outward boundary remainder for immediate 1:1 reversal and prefetches >= 2x screen height", async () => {
    const pane = localPane();
    const { smooth } = pane;
    // Idle prefetch runs on a non-blocking idle task (not pre-paint microtask).
    await new Promise((r) => setTimeout(r, 35));
    // Idle paint prefetches at least 2 screens above live bottom (rows=12 -> >= 24 lines).
    expect(pane.reads.some((at) => at <= 48 - 24)).toBe(true);
    // Scroll to the very top (top = 0) and keep pushing outward past top.
    smooth.page(80);
    for (let i = 0; i < 80; i++) {
      tick();
      pane.draw();
    }
    expect(pane.top).toBe(0);
    smooth.touch(time);
    smooth.drag(200, point, time); // outward push past top=0
    tick();
    pane.draw();
    expect(pane.top).toBe(0);
    expect(smooth.offsetPx).toBe(0);
    // Immediate inward reversal responds on the very first pixel without dead zone.
    smooth.drag(-40, point, time + 16); // 2 rows down
    tick();
    pane.draw();
    expect(pane.top * CELL - smooth.offsetPx).toBeCloseTo(40, 4);
    smooth.release(0, time + 32);
    for (let i = 0; i < 60; i++) {
      tick();
      pane.draw();
    }
    expect(pane.top).toBe(2);
    smooth.dispose();
  });

  test("fresh whole-row drag preserves fling velocity without foreground read-ahead", () => {
    const pane = localPane();
    const { smooth } = pane;
    // Fresh touch + exact whole-row drag (2 rows = 40px) without prior localModel.
    smooth.touch(time);
    smooth.drag(40, point, time + 16);
    tick();
    pane.draw();
    expect(smooth.busy).toBe(true);
    // Delayed release with fling speed must carry into momentum, not drop.
    smooth.release(1.2, time + 32);
    for (let i = 0; i < 60; i++) {
      tick();
      pane.draw();
    }
    expect(pane.top).toBeLessThan(40);
    smooth.wheel(-20, 0, point); // 1 row older
    tick();
    pane.draw();
    expect(pane.reads).toEqual([]);
    smooth.dispose();
  });

  test("Finding #20 & #21: remount sharing one ConnectionClient evicts stale single-prompt rows and cold idle read-ahead fills 2 contiguous screens", async () => {
    const sharedClient = {
      connectionId: "shared-remount",
      serverRuntimeGeneration: 1,
      generation: 1,
      isCurrent: () => true,
      call: () => new Promise(() => {}),
    } as unknown as ConnectionClient;
    const oldLines = Array.from({ length: 60 }, (_, i) =>
      i === 59 ? "$" : `OLD_${i}`,
    );
    const first = smoothPane({
      rows: 12,
      local: oldLines,
      now: () => time,
      client: sharedClient,
    });
    first.present();
    first.finishPreview();
    first.draw();
    await new Promise((r) => setTimeout(r, 35));
    // #21: cold pane fills full contiguous [48 - 24, 60) coverage in the shared cache
    const cache = terminalScrollCache(sharedClient).scrollback(
      terminalScrollCache(sharedClient).key("pane", "terminal"),
    );
    const cov = cache.coverageAround({
      revision: cache.currentRevision,
      top: 48,
      total: 60,
      rows: 12,
      cols: 8,
    });
    expect(cov.start).toBeLessThanOrEqual(24);
    expect(cov.end).toBeGreaterThanOrEqual(60);
    first.smooth.dispose();

    // #20: remount on the SAME ConnectionClient with completely new lines sharing only one "$" prompt
    const newLines = Array.from({ length: 60 }, (_, i) =>
      i === 59 ? "$" : `NEW_${i}`,
    );
    const second = smoothPane({
      rows: 12,
      local: newLines,
      now: () => time,
      client: sharedClient,
    });
    second.present();
    second.finishPreview();
    second.draw();
    second.smooth.touch(time);
    second.smooth.drag(20, point, time + 16);
    tick();
    second.draw();
    // The newly exposed line comes straight from WASM, not a previous mount.
    expect(second.term.currentRenderState()?.codepoints?.[0]).toBe(
      "N".charCodeAt(0),
    );
    expect(
      second.gpu
        .flatMap(([, , , rows]) => rows ?? [])
        .some((r) => r.key.startsWith("OLD_")),
    ).toBe(false);
    expect(second.reads).toEqual([]);
    second.smooth.dispose();
  });

  test("Finding #3: real TUI smooth scroll observes a late post-timeout redraw and clears end on a latency spike", () => {
    const doc = Array.from({ length: 80 }, (_, i) => `TUI_${i}`);
    let top = 40;
    const queued: { at: number; lines: number }[] = [];
    const pane = smoothPane({
      rows: 12,
      mouseReporting: true,
      rtt: 40,
      now: () => time,
      send: (lines) => {
        // First burst suffers a 600ms latency spike (past ~250ms timeout).
        queued.push({ at: time + 600, lines });
      },
    });
    const renderTop = () => {
      pane.draw(linesState(doc.slice(top, top + 12), 8));
    };
    pane.present();
    pane.finishPreview();
    renderTop();

    // Notch wheel up; wait past timeout so animation settles with end = +1.
    pane.smooth.wheel(-120, 0, point);
    for (let i = 0; i < 60 && frames.size > 0; i++) {
      tick();
    }
    expect(frames.size).toBe(0);
    expect(queued.length).toBeGreaterThan(0);

    // Late redraw arrives at +600ms while follower is passively observing.
    time += 200;
    while (queued.length && queued[0]!.at <= time) {
      const req = queued.shift()!;
      top = Math.max(0, top - req.lines);
    }
    renderTop();
    // Settle the late glide.
    for (let i = 0; i < 60 && frames.size > 0; i++) tick();

    // Immediate next wheel up must dispatch right away (end was cleared by late redraw!).
    const sentBefore = queued.length;
    pane.smooth.wheel(-120, 0, point);
    tick();
    expect(queued.length).toBeGreaterThan(sentBefore);
    pane.smooth.dispose();
  });

  test("Final review #9: two identical generic rows on remount never serve stale scrollback without live reads", () => {
    const sharedClient = {
      connectionId: "shared-two-generic",
      serverRuntimeGeneration: 1,
      generation: 1,
      isCurrent: () => true,
      call: () => new Promise(() => {}),
    } as unknown as ConnectionClient;
    const oldLines = [
      ...Array.from({ length: 30 }, (_, i) => `old${i}`),
      "welcome",
      "$",
      "",
      "",
    ];
    const first = smoothPane({
      rows: 4,
      local: oldLines,
      now: () => time,
      client: sharedClient,
    });
    first.present();
    first.finishPreview();
    first.draw();
    first.smooth.touch(time);
    first.smooth.drag(20, point, time + 16);
    tick();
    first.draw();
    first.smooth.dispose();

    const newLines = [
      ...Array.from({ length: 30 }, (_, i) => `new${i}`),
      "welcome",
      "$",
      "",
      "",
    ];
    const second = smoothPane({
      rows: 4,
      local: newLines,
      now: () => time,
      client: sharedClient,
    });
    second.present();
    second.finishPreview();
    second.draw();
    second.smooth.touch(time);
    second.smooth.drag(5, point, time + 16);
    tick();
    second.draw();

    expect(second.reads).toEqual([]);
    expect(second.top).toBe(29);
    expect(second.gpu.at(-1)?.[0]).toBe(-15);
    expect(second.term.currentRenderState()?.codepoints?.[0]).toBe(
      "n".charCodeAt(0),
    );
    second.smooth.dispose();
  });

  test("Final review #10: foreground mouse-reporting TUI render invalidates delayed passive refresh", async () => {
    const resolvers: Array<(value: { text: string }) => void> = [];
    const client = {
      connectionId: "shared-tui-passive",
      serverRuntimeGeneration: 1,
      generation: 1,
      isCurrent: () => true,
      supports: (cap: string) => cap === "terminal_stream_continuous",
      call: () =>
        new Promise<{ text: string }>((resolve) => {
          resolvers.push(resolve);
        }),
    } as unknown as ConnectionClient;
    const scrollCache = terminalScrollCache(client);
    const paneKey = scrollCache.key("pane", "terminal");
    const theme = { background: "#000000", foreground: "#ffffff" };
    // Start a passive background refresh for this pane before it becomes foreground TUI.
    scrollCache.tickBackgroundRefresh({
      panes: [
        {
          pane_id: "other",
          workspace_id: "ws1",
          tab_id: "tab1",
          terminal_id: "term-other",
          focused: true,
          agent_status: "idle",
          last_activity_at: 200,
          revision: 1,
        },
        {
          pane_id: "pane",
          workspace_id: "ws1",
          tab_id: "tab1",
          terminal_id: "terminal",
          focused: false,
          agent_status: "idle",
          last_activity_at: 100,
          revision: 1,
        },
      ],
      activePaneId: "other",
      cols: 8,
      rows: 4,
      theme,
      now: 10_000,
    });
    expect(resolvers).toHaveLength(1);

    // Mount foreground mouse-reporting TUI and render its live screen.
    const pane = smoothPane({
      rows: 4,
      mouseReporting: true,
      now: () => time,
      client,
    });
    pane.present();
    pane.finishPreview();
    pane.draw(linesState(["live0", "live1", "live2", "live3"], 8));

    // Delayed passive response arrives AFTER foreground TUI rendered.
    resolvers[0]!({ text: "stale0\nstale1\nstale2\nstale3\n" });
    await new Promise((r) => setTimeout(r, 10));

    expect(scrollCache.passiveRows(paneKey, 8)).toBeNull();
    pane.smooth.dispose();
  });

  test("Final review #19: expired late-redraw observer snaps without snapshotting or reading deviceGrid", () => {
    const doc = Array.from({ length: 40 }, (_, i) => `ROW_${i}`);
    const pane = smoothPane({
      rows: 12,
      mouseReporting: true,
      rtt: 40,
      now: () => time,
      send: () => {
        // Drop the reply completely so the follower times out and enters passive observation.
      },
    });
    pane.present();
    pane.finishPreview();
    pane.draw(linesState(doc.slice(10, 22), 8));

    pane.smooth.wheel(-120, 0, point);
    for (let i = 0; i < 60 && frames.size > 0; i++) tick();
    expect(frames.size).toBe(0);

    // Advance past the 5s late-redraw window.
    time += 6_000;
    const gridCallsBefore = pane.gridCalls;
    const imagesBefore = pane.painted.images.length;
    // Subsequent idle TUI renders must snap the expired observer before deviceGrid/captureScreen.
    pane.draw(linesState(doc.slice(11, 23), 8));
    pane.draw(linesState(doc.slice(12, 24), 8));
    pane.draw(linesState(doc.slice(13, 25), 8));
    expect(pane.gridCalls).toBe(gridCallsBefore);
    expect(pane.painted.images.length).toBe(imagesBefore);
    pane.smooth.dispose();
  });
});
