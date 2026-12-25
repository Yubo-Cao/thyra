import { describe, expect, test } from "bun:test";
import type { RenderState } from "./terminalEngine";
import {
  type CachedRow,
  captureRenderStateRow,
  MAX_PARSE_ROWS,
  parseHistoryRows,
  renderStateRowHash,
  resolveHistoryBaseLine,
  STYLE_BOLD,
  STYLE_INVERSE,
  STYLE_ITALIC,
  snapshotRenderState,
  type TuiExitedRow,
  WebScrollbackCache,
  WebScrollOverscanLayer,
} from "./terminalScrollOverscan";

const WHITE = [255, 255, 255, 255];

/** A render state of `lines`, each `cols` wide; "界" takes two cells. */
function renderState(
  lines: string[],
  cols: number,
  style: (row: number, col: number) => number = () => 0,
): RenderState {
  const rows = lines.length;
  const cells = rows * cols;
  const codepoints = new Uint32Array(cells);
  const wide = new Uint8Array(cells);
  const styleFlags = new Uint16Array(cells);
  const fgBytes = new Uint8Array(cells * 4);
  const bgBytes = new Uint8Array(cells * 4);
  for (let row = 0; row < rows; row++) {
    let col = 0;
    for (const char of lines[row]!) {
      if (col >= cols) break;
      const index = row * cols + col;
      codepoints[index] = char.codePointAt(0)!;
      styleFlags[index] = style(row, col);
      if (char === "界") {
        wide[index] = 1;
        wide[index + 1] = 2;
        col++;
      }
      col++;
    }
    for (let c = 0; c < cols; c++) fgBytes.set(WHITE, (row * cols + c) * 4);
  }
  return {
    rows,
    cols,
    codepoints,
    wide,
    styleFlags,
    fgBytes,
    bgBytes,
    graphemeOffset: new Uint32Array(cells),
    graphemeLen: new Uint32Array(cells),
    graphemeBuffer: new Uint32Array(0),
    cursor: null,
  };
}

const keys = (rows: (CachedRow | undefined)[]) => rows.map((row) => row?.key);
const history = (top: number, total: number, rows = 4, revision = 1) => ({
  revision,
  top,
  total,
  cols: 8,
  rows,
});
const live = (lines: string[]) => snapshotRenderState(renderState(lines, 8));

describe("live RenderState capture", () => {
  test("history uses the rendered subgrid and the canvas stride", () => {
    const state = renderState(["abc!", "def!", "   !", "pad!"], 4);
    const cropped = snapshotRenderState(state, [], { cols: 3, rows: 3 });
    expect(keys(cropped.rows)).toEqual(["abc", "def", ""]);
    expect(cropped.hashes).toEqual(
      snapshotRenderState(renderState(["abc", "def", "   "], 3)).hashes,
    );
    expect([...cropped.nonBlank]).toEqual([1, 1, 0]);
  });
  test("copies text, wide cells, styles and packed colours", () => {
    const state = renderState(["a界b"], 6, (_, col) =>
      col === 0 ? STYLE_BOLD | STYLE_ITALIC : STYLE_INVERSE,
    );
    state.bgBytes!.set([10, 20, 30, 255], 3 * 4);
    state.graphemeLen![0] = 1;
    state.graphemeOffset![0] = 0;
    state.graphemeBuffer = new Uint32Array([0x301]);
    const row = captureRenderStateRow(state, 0);
    expect(row.chars.slice(0, 4)).toEqual(["a\u0301", "界", "", "b"]);
    expect([...row.wide.slice(0, 4)]).toEqual([0, 1, 2, 0]);
    expect(row.flags[0]).toBe(STYLE_BOLD | STYLE_ITALIC);
    expect(row.flags[1]).toBe(STYLE_INVERSE);
    expect(row.fg[0]).toBe(0xffffffff);
    expect(row.bg[3]).toBe(0x0a141eff);
    expect(row.bg[0]).toBe(0);
    expect(row.key).toBe("a\u0301界b");
    expect(row.blank).toBe(false);
    expect(row.hash).toBe(renderStateRowHash(state, 0));
    // The views die with the frame; the copy does not.
    state.codepoints!.fill(0);
    expect(row.chars[3]).toBe("b");
  });

  test("marks rows that show anything as non-blank", () => {
    const state = renderState(["text", "", "    ", "x", ""], 8, (row) =>
      row === 3 ? STYLE_INVERSE : 0,
    );
    state.bgBytes!.set([10, 20, 30, 255], (4 * 8 + 2) * 4);
    state.styleFlags![1 * 8 + 5] = STYLE_INVERSE;
    expect([...snapshotRenderState(state).nonBlank]).toEqual([1, 1, 0, 1, 1]);
  });

  test("hashes content and style, and reuses unchanged rows", () => {
    const first = renderState(["one", "two", ""], 8);
    const second = renderState(["one", "TWO", ""], 8);
    const a = snapshotRenderState(first);
    const b = snapshotRenderState(second, a.rows);
    expect(b.rows[0]).toBe(a.rows[0]!);
    expect(b.rows[1]).not.toBe(a.rows[1]!);
    expect(b.hashes[1]).not.toBe(a.hashes[1]!);
    expect(a.rows[2]!.blank).toBe(true);
    const bold = renderState(["one"], 8, () => STYLE_BOLD);
    expect(renderStateRowHash(bold, 0)).not.toBe(a.hashes[0]!);
    expect(a.hashes.every((hash) => hash !== 0)).toBe(true);
  });
});

describe("WebScrollbackCache", () => {
  test("records the viewport at its absolute lines", () => {
    const cache = new WebScrollbackCache();
    const view = history(10, 40);
    cache.captureViewport(view, live(["l10", "l11", "l12", "l13"]).rows);
    expect(cache.cachedAbsoluteCount).toBe(4);
    expect(cache.getRow(0, view, 4, 8)?.key).toBe("l10");
    expect(cache.getRow(-1, view, 4, 8)).toBeUndefined();
    // Scrolled up a line (same revision): the old rows stay addressable.
    const up = history(9, 40);
    cache.captureViewport(up, live(["l9", "l10", "l11", "l12"]).rows);
    expect(cache.getRow(4, up, 4, 8)?.key).toBe("l13");
    expect(cache.getRow(-1, history(10, 40), 4, 8)?.key).toBe("l9");
    // Another width is another layout.
    expect(cache.getRow(0, { ...up, cols: 9 }, 4, 9)).toBeUndefined();
  });

  test("keeps rows over a revision bump only while the screen still lines up", () => {
    const cache = new WebScrollbackCache();
    cache.captureViewport(history(10, 40), live(["a", "b", "c", "d"]).rows);
    const version = cache.version;
    // A spinner repainted one row: the rest still match.
    cache.captureViewport(
      history(10, 40, 4, 2),
      live(["a", "b", "c", "spin"]).rows,
    );
    expect(cache.getRow(0, history(10, 40, 4, 2), 4, 8)?.key).toBe("a");
    expect(cache.version).toBeGreaterThan(version);
    // Rows above the screen survive the bump.
    cache.captureViewport(
      history(6, 40, 4, 2),
      live(["6", "7", "8", "9"]).rows,
    );
    expect(cache.cachedAbsoluteCount).toBe(8);
    // Nothing on screen matches its cached line: the history was rewritten.
    cache.captureViewport(
      history(10, 40, 4, 3),
      live(["p", "q", "r", "s"]).rows,
    );
    expect(cache.cachedAbsoluteCount).toBe(4);
    expect(cache.getRow(-1, history(10, 40, 4, 3), 4, 8)).toBeUndefined();
    // Shrinking history (a clear) drops everything.
    cache.captureViewport(history(0, 4, 4, 4), live(["n", "e", "w", "!"]).rows);
    expect(cache.cachedAbsoluteCount).toBe(4);
  });

  test("keeps the rows a shift pushed off screen, even without history", () => {
    const cache = new WebScrollbackCache();
    const prev = live(["r0", "r1", "r2", "r3"]).rows;
    // Scrolled up two lines: r2 and r3 now lie just below the screen.
    cache.recordShiftOverscan(2, prev);
    expect(
      keys([4, 5, 6].map((r) => cache.getRow(r, undefined, 4, 8))),
    ).toEqual(["r2", "r3", undefined]);
    // Scrolled back down one: r0 lies above, and r2 is on screen again.
    cache.recordShiftOverscan(-1, live(["x0", "x1", "r0", "r1"]).rows);
    expect(cache.getRow(-1, undefined, 4, 8)?.key).toBe("x0");
    expect(cache.getRow(4, undefined, 4, 8)?.key).toBe("r3");
    cache.recordShiftOverscan(-2, live(["x1", "r0", "r1", "r2"]).rows);
    expect(
      keys([-1, -2, -3].map((r) => cache.getRow(r, undefined, 4, 8))),
    ).toEqual(["r0", "x1", "x0"]);
    // A whole screen and more replaces the strip on that side.
    cache.recordShiftOverscan(5, live(["a", "b", "c", "d"]).rows);
    expect(
      keys([4, 5, 6, 7, 8].map((r) => cache.getRow(r, undefined, 4, 8))),
    ).toEqual(["a", "b", "c", "d", undefined]);
  });

  test("bounds the shift strips to 64 rows", () => {
    const cache = new WebScrollbackCache();
    for (let i = 0; i < 100; i++)
      cache.recordShiftOverscan(-1, live([`t${i}`, "b", "c", "d"]).rows);
    expect(cache.getRow(-1, undefined, 4, 8)?.key).toBe("t99");
    expect(cache.getRow(-64, undefined, 4, 8)?.key).toBe("t36");
    expect(cache.getRow(-65, undefined, 4, 8)).toBeUndefined();
  });

  test("absolute rows win over the shift strip", () => {
    const cache = new WebScrollbackCache();
    cache.recordShiftOverscan(-1, live(["strip", "b", "c", "d"]).rows);
    const view = history(5, 20);
    cache.captureViewport(history(4, 20), live(["real", "b", "c", "d"]).rows);
    cache.captureViewport(view, live(["b", "c", "d", "e"]).rows);
    expect(cache.getRow(-1, view, 4, 8)?.key).toBe("real");
    expect(cache.getRow(-1, undefined, 4, 8)?.key).toBe("strip");
  });

  test("evicts the rows farthest from the viewport past 1500", () => {
    const cache = new WebScrollbackCache();
    const rows = Array.from({ length: 50 }, (_, i) => `r${i}`);
    for (let top = 0; top <= 2000; top += 50)
      cache.captureViewport(
        { revision: 1, top, total: 2050, cols: 8, rows: 50 },
        live(rows.map((row) => `${row}@${top}`)).rows,
      );
    expect(cache.cachedAbsoluteCount).toBeLessThanOrEqual(
      WebScrollbackCache.MAX_CACHED_ROWS,
    );
    const view = { revision: 1, top: 2000, total: 2050, cols: 8, rows: 50 };
    expect(cache.getRow(0, view, 50, 8)?.key).toBe("r0@2000");
    expect(cache.getRow(-1000, view, 50, 8)?.key).toBe("r0@1000");
    expect(cache.getRow(-2000, view, 50, 8)).toBeUndefined();
  });

  test("clear forgets everything", () => {
    const cache = new WebScrollbackCache();
    cache.captureViewport(history(0, 8), live(["a", "b", "c", "d"]).rows);
    cache.recordShiftOverscan(1, live(["a", "b", "c", "d"]).rows);
    cache.clear();
    expect(cache.cachedAbsoluteCount).toBe(0);
    expect(cache.getRow(4, history(0, 8), 4, 8)).toBeUndefined();
  });

  test("P2 #16 & #17: verifyAlignment requires >= 2 distinct anchors and passive requireAlignment rejects unrelated previews", () => {
    const cache = new WebScrollbackCache();
    cache.captureViewport(
      history(10, 40, 4, 1),
      live(["$ ", "old-1", "old-2", "old-3"]).rows,
    );
    cache.captureViewport(
      history(6, 40, 4, 1),
      live(["prev-1", "prev-2", "prev-3", "prev-4"]).rows,
    );
    // Only 1 repeated prompt line matches across revision bump -> must invalidate stale history!
    cache.captureViewport(
      history(10, 40, 4, 2),
      live(["$ ", "new-1", "new-2", "new-3"]).rows,
    );
    expect(cache.getRow(-1, history(10, 40, 4, 2), 4, 8)).toBeUndefined();

    // Unrelated passive preview with requireAlignment=true is rejected completely.
    const fresh = new WebScrollbackCache();
    const view = history(26, 30, 4, 1);
    const screen = live(["live-a", "live-b", "live-c", "live-d"]).rows;
    fresh.captureViewport(view, screen);
    const unrelated = parseHistoryRows(
      "other-1\nother-2\nother-3\nother-4",
      8,
      { foreground: "#ffffff" },
    );
    expect(
      fresh.ingestHistoryRows(unrelated, view, screen, {
        requireAlignment: true,
      }),
    ).toBe(0);
    expect(fresh.getRow(-1, view, 4, 8)).toBeUndefined();
  });

  test("Round 2 #9: same-attachment bounded scrollback rollover drops stale offscreen rows on revision change", () => {
    const cache = new WebScrollbackCache();
    // Bounded scrollback at max cap (total = 2004, viewport = [2000..2003]).
    cache.captureViewport(
      history(1996, 2004, 4, 1),
      live(["old1996", "old1997", "old1998", "old1999"]).rows,
    );
    cache.captureViewport(
      history(2000, 2004, 4, 1),
      live(["welcome", "$", "", ""]).rows,
    );
    expect(cache.getRow(-1, history(2000, 2004, 4, 1), 4, 8)?.key).toBe(
      "old1999",
    );
    expect(cache.liveCoverageAround(history(2000, 2004, 4, 1))).toEqual({
      start: 1996,
      end: 2004,
    });
    // Buffer rolls over (evicts 5 oldest, appends 5 newest, keeping total=2004 and same 2 anchors on screen).
    const afterRollover = history(2000, 2004, 4, 2);
    cache.captureViewport(afterRollover, live(["welcome", "$", "", ""]).rows);
    expect(cache.getRow(-1, afterRollover, 4, 8)).toBeUndefined();
    expect(cache.liveCoverageAround(afterRollover)).toEqual({
      start: 2000,
      end: 2004,
    });
  });
});

type FakeElement = {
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
 * An overscan layer over stand-in DOM that counts painted rows. With
 * `canvas`, the screen is the engine's canvas of that device size.
 */
function fakeLayer(canvas?: { width: number; height: number }) {
  const draws = { rows: 0, text: 0 };
  const images: { into: FakeElement; args: unknown[] }[] = [];
  const created: FakeElement[] = [];
  const createElement = (): FakeElement => {
    const element: FakeElement = {
      className: "",
      hidden: true,
      width: 0,
      height: 0,
      style: {},
      setAttribute() {},
      remove() {},
      getContext: () => ({
        fillStyle: "",
        font: "",
        textBaseline: "",
        globalCompositeOperation: "source-over",
        fillRect() {},
        fillText() {
          draws.text++;
        },
        clearRect() {},
        setTransform() {},
        resetTransform() {},
        drawImage(...args: unknown[]) {
          draws.rows++;
          images.push({ into: element, args });
        },
        measureText: () => ({
          actualBoundingBoxAscent: 12,
          actualBoundingBoxDescent: 4,
        }),
      }),
    };
    created.push(element);
    return element;
  };
  const host = { ownerDocument: { createElement }, append() {} };
  const screen = {
    style: {} as Record<string, string>,
    offsetLeft: 3,
    offsetTop: 5,
    ...canvas,
  };
  const layer = new WebScrollOverscanLayer(
    host as unknown as HTMLElement,
    screen as unknown as HTMLElement,
  );
  return {
    layer,
    draws,
    images,
    screen,
    created,
    region: () =>
      created.filter(
        (item) => item.className === "terminal-scroll-overscan",
      )[1],
  };
}

const exited = (rows: CachedRow[]) =>
  rows.map((row) => ({ row, pixels: null }));

test("a fast fling never replaces the screen with uncached history", () => {
  const { layer, screen } = fakeLayer();
  const cache = new WebScrollbackCache();
  const viewport = history(10, 40);
  const view = {
    cache,
    history: viewport,
    rows: 4,
    cols: 8,
    cellW: 10,
    cellH: 20,
    dpr: 1,
    fontFamily: "monospace",
    fontSize: 16,
    theme: { background: "#000000", foreground: "#ffffff" },
  };
  layer.apply(140, view);
  expect(screen.style.transform ?? "").toBe("");
  layer.apply(-140, view);
  expect(screen.style.transform ?? "").toBe("");
  cache.captureViewport(history(6, 40), live(["a", "b", "c", "d"]).rows);
  layer.apply(75, view);
  expect(screen.style.transform).toBe("translate3d(0px, 75px, 0px)");
});

describe("WebScrollOverscanLayer.renderTuiRegion", () => {
  // 12 rows: a 9-row band over a 3-row pinned prompt; 20px cells at dpr 1.
  const lines = (from: number) =>
    Array.from({ length: 9 }, (_, i) => `t${from + i}`);
  const prompt = ["> ask", "────", "status"];
  const rows = live([...lines(7), ...prompt]).rows;
  const exiting = exited(live(["t16", "t17", "t18"]).rows);
  const view = (offsetPx: number, exitingRows: TuiExitedRow[] = exiting) => ({
    rows,
    cols: 8,
    regionTop: 0,
    regionBottom: 8,
    offsetPx,
    exitingRows,
    cellW: 10,
    cellH: 20,
    dpr: 1,
    fontFamily: "monospace",
    fontSize: 16,
    theme: { background: "#000000", foreground: "#ffffff" },
  });

  test("starts where the previous frame showed the band, clipped to it", () => {
    const { layer, draws, region } = fakeLayer();
    // Scrolled up three lines: the band starts three rows higher.
    layer.renderTuiRegion(view(-60));
    const canvas = region()!;
    expect(layer.tuiActive).toBe(true);
    expect(canvas.hidden).toBe(false);
    // The band and the three rows leaving below it, all painted.
    expect(canvas.height).toBe(12 * 20);
    expect(draws.rows).toBe(12);
    expect(canvas.style.left).toBe("3px");
    expect(canvas.style.top).toBe("5px");
    expect(canvas.style.height).toBe("240px");
    // t10 (new row 3) draws at row 0, where the previous frame had it.
    expect(canvas.style.transform).toBe("translate3d(0px, -60px, 0px)");
    // Only rows 0..8 show: the prompt below stays the engine's.
    expect(canvas.style.clipPath).toBe("inset(60px 0px 0px 0px)");
  });

  test("a glide moves the painted strip without repainting it", () => {
    const { layer, draws, region } = fakeLayer();
    layer.renderTuiRegion(view(-60));
    const painted = draws.rows;
    layer.renderTuiRegion(view(-31.6));
    layer.renderTuiRegion(view(-4));
    expect(draws.rows).toBe(painted);
    const canvas = region()!;
    expect(canvas.style.transform).toBe("translate3d(0px, -4px, 0px)");
    expect(canvas.style.clipPath).toBe("inset(4px 0px 56px 0px)");
    layer.renderTuiRegion(view(0));
    expect(canvas.hidden).toBe(true);
    expect(layer.tuiActive).toBe(false);
  });

  test("a downward scroll keeps the leaving rows above the band", () => {
    const { layer, region } = fakeLayer();
    const leaving = exited(live(["t3", "t4"]).rows);
    layer.renderTuiRegion(view(40, leaving));
    const canvas = region()!;
    expect(canvas.height).toBe(11 * 20);
    // The strip starts two rows above the band, then moves down 40px.
    expect(canvas.style.transform).toBe("translate3d(0px, 0px, 0px)");
    expect(canvas.style.clipPath).toBe("inset(0px 0px 40px 0px)");
  });

  test("strictly clamps TUI offset to available exiting rows so missing blank rows are never exposed", () => {
    const { layer, region } = fakeLayer();
    // Requesting -75px with only 1 exiting row (20px) must clamp cleanly to -20px.
    layer.renderTuiRegion(view(-75, exiting.slice(0, 1)));
    const canvas = region()!;
    expect(canvas.height).toBe(10 * 20);
    expect(canvas.style.transform).toBe("translate3d(0px, -20px, 0px)");
    expect(canvas.style.clipPath).toBe("inset(20px 0px 0px 0px)");
    // Requesting any non-zero offset with 0 exiting rows hides the region.
    layer.renderTuiRegion(view(-40, []));
    expect(layer.tuiActive).toBe(false);
  });

  test("a captured screen blits the engine's own pixels, never text", () => {
    const { layer, draws, images, screen, created, region } = fakeLayer({
      width: 80,
      height: 12 * 20,
    });
    expect(layer.canCaptureScreen).toBe(true);
    // The previous draw: its rows 6..8 leave the band below.
    expect(layer.captureScreen()).toBe(true);
    const frame = created[created.length - 1]!;
    expect(frame.width).toBe(80);
    expect(frame.height).toBe(240);
    expect(images[images.length - 1]).toEqual({
      into: frame,
      args: [screen, 0, 0],
    });
    const pixels = layer.capturedRows(6, 3, 20);
    expect(pixels).toHaveLength(3);
    expect(images.slice(-3).map((image) => image.args)).toEqual(
      [6, 7, 8].map((row) => [frame, 0, row * 20, 80, 20, 0, 0, 80, 20]),
    );
    // The draw that scrolled: the band comes from its capture.
    layer.captureScreen();
    images.length = 0;
    const leaving = exiting.map((entry, i) => ({
      ...entry,
      pixels: pixels[i] ?? null,
    }));
    layer.renderTuiRegion(view(-60, leaving));
    const canvas = region()!;
    expect(canvas.hidden).toBe(false);
    expect(canvas.style.transform).toBe("translate3d(0px, -60px, 0px)");
    expect(canvas.style.clipPath).toBe("inset(60px 0px 0px 0px)");
    expect(draws.text).toBe(0);
    expect(images.map((image) => image.args)).toEqual([
      [pixels[0], 0, 180],
      [pixels[1], 0, 200],
      [pixels[2], 0, 220],
      [frame, 0, 0, 80, 180, 0, 0, 80, 180],
    ]);
    expect(images.every((image) => image.into === canvas)).toBe(true);
    // A glide only moves it; a new draw repaints the band from its capture.
    layer.renderTuiRegion(view(-30, leaving));
    expect(images).toHaveLength(4);
    layer.captureScreen();
    layer.renderTuiRegion(view(-30, leaving));
    expect(images[images.length - 1]!.args).toEqual([
      frame,
      0,
      0,
      80,
      180,
      0,
      0,
      80,
      180,
    ]);
    expect(draws.text).toBe(0);
  });

  test("without a canvas screen, rows paint from their cells", () => {
    const { layer, draws } = fakeLayer();
    expect(layer.canCaptureScreen).toBe(false);
    expect(layer.captureScreen()).toBe(false);
    expect(layer.capturedRows(0, 3, 20)).toEqual([]);
    layer.renderTuiRegion(view(-60));
    expect(draws.text).toBeGreaterThan(0);
  });

  test("never slices rows outside the captured frame", () => {
    const { layer } = fakeLayer({ width: 80, height: 240 });
    expect(layer.capturedRows(0, 1, 20)).toEqual([]);
    layer.captureScreen();
    expect(layer.capturedRows(10, 3, 20)).toEqual([]);
    expect(layer.capturedRows(-1, 2, 20)).toEqual([]);
    expect(layer.capturedRows(9, 3, 20)).toHaveLength(3);
    layer.releaseScreen();
    expect(layer.capturedRows(9, 3, 20)).toEqual([]);
  });

  test("P3 #30: holdZero keeps TUI overlay visible for the settling frame and failed 2D context never shifts screen", () => {
    const { layer, region } = fakeLayer();
    layer.renderTuiRegion(view(-20));
    expect(layer.tuiActive).toBe(true);
    // Settling frame holds the overlay at offset 0 while engine paints final grid.
    layer.renderTuiRegion({ ...view(0), holdZero: true });
    expect(layer.tuiActive).toBe(true);
    expect(region()!.style.transform).toBe("translate3d(0px, 0px, 0px)");
    // Next frame without holdZero hides it cleanly.
    layer.renderTuiRegion(view(0));
    expect(layer.tuiActive).toBe(false);

    // Failed 2D context in apply() must never leave screen transformed.
    const host = {
      ownerDocument: {
        createElement: () => ({
          className: "",
          hidden: true,
          width: 0,
          height: 0,
          style: {} as Record<string, string>,
          setAttribute() {},
          remove() {},
          getContext: () => null,
        }),
      },
      append() {},
    };
    const brokenScreen = {
      style: {} as Record<string, string>,
      offsetLeft: 0,
      offsetTop: 0,
    };
    const broken = new WebScrollOverscanLayer(
      host as unknown as HTMLElement,
      brokenScreen as unknown as HTMLElement,
    );
    const cache = new WebScrollbackCache();
    cache.captureViewport(history(6, 40), live(["a", "b", "c", "d"]).rows);
    broken.apply(40, {
      cache,
      history: history(10, 40),
      rows: 4,
      cols: 8,
      cellW: 10,
      cellH: 20,
      dpr: 1,
      fontFamily: "monospace",
      fontSize: 16,
      theme: { background: "#000000", foreground: "#ffffff" },
    });
    expect(brokenScreen.style.transform ?? "").toBe("");
  });
});

describe("terminal.history ingestion", () => {
  const theme = { foreground: "#eeeeee", red: "#ff0000", blue: "#0000ff" };

  test("parses SGR colours, styles, wide characters and the row width", () => {
    const rows = parseHistoryRows(
      "\x1b[31mred\x1b[0m plain\r\n\x1b[1;44mbold\nstill\x1b[0m 界x\r\n0123456789",
      8,
      theme,
    );
    expect(keys(rows)).toEqual(["red plai", "bold", "still 界", "01234567"]);
    expect(rows[0]!.fg[0]).toBe(0xff0000ff);
    expect(rows[0]!.fg[4]).toBe(0);
    // SGR state carries across lines, as in the terminal.
    expect(rows[1]!.flags[0]! & STYLE_BOLD).toBe(STYLE_BOLD);
    expect(rows[2]!.bg[0]).toBe(0x0000ffff);
    expect(rows[2]!.flags[0]! & STYLE_BOLD).toBe(STYLE_BOLD);
    expect(rows[2]!.bg[5]).toBe(0);
    expect([...rows[2]!.wide.slice(6, 8)]).toEqual([1, 2]);
    expect(rows[2]!.chars[6]).toBe("界");
    expect(rows.every((row) => row.cols === 8)).toBe(true);
  });

  test("keeps the most recent 1000 lines", () => {
    const text = Array.from({ length: 1200 }, (_, i) => `line ${i}`).join("\n");
    const rows = parseHistoryRows(`${text}\n`, 12, theme);
    expect(rows).toHaveLength(MAX_PARSE_ROWS);
    expect(rows[0]!.key).toBe("line 200");
    expect(rows[rows.length - 1]!.key).toBe("line 1199");
    expect(parseHistoryRows("", 12, theme)).toEqual([]);
  });

  test("aligns history ending at the live bottom", () => {
    const cache = new WebScrollbackCache();
    const lines = Array.from({ length: 30 }, (_, i) => `h${i}`);
    const view = history(26, 30);
    const screen = live(lines.slice(26));
    cache.captureViewport(view, screen.rows);
    const added = cache.ingestHistoryRows(
      parseHistoryRows(lines.join("\n"), 8, theme),
      view,
      screen.rows,
    );
    expect(added).toBe(26);
    expect(cache.getRow(-1, view, 4, 8)?.key).toBe("h25");
    expect(cache.getRow(-26, view, 4, 8)?.key).toBe("h0");
    // Live rows stay live.
    expect(cache.getRow(0, view, 4, 8)).toBe(screen.rows[0]!);
  });

  test("aligns history that trimmed the screen's blank bottom lines", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `h${i}`);
    // The screen shows h24..h25 and two blank rows; history stops at h25.
    const screen = live(["h24", "h25", "", ""]);
    const parsed = parseHistoryRows(lines.slice(0, 26).join("\n"), 8, theme);
    expect(resolveHistoryBaseLine(parsed, 26, 30, screen.rows)).toBe(2);
    const cache = new WebScrollbackCache();
    const view = history(26, 30);
    cache.captureViewport(view, screen.rows);
    cache.ingestHistoryRows(parsed, view, screen.rows);
    expect(cache.getRow(-1, view, 4, 8)?.key).toBe("h23");
  });

  test("the very first scroll up finds history before any live capture", () => {
    const cache = new WebScrollbackCache();
    const lines = Array.from({ length: 20 }, (_, i) => `h${i}`);
    const view = history(16, 20);
    expect(
      cache.ingestHistoryRows(
        parseHistoryRows(lines.join("\n"), 8, theme),
        view,
      ),
    ).toBe(20);
    expect(cache.getRow(-1, view, 4, 8)?.key).toBe("h15");
    expect(cache.getRow(-16, view, 4, 8)?.key).toBe("h0");
    expect(cache.getRow(-17, view, 4, 8)).toBeUndefined();
  });

  test("ignores history for another width or an older screen", () => {
    const cache = new WebScrollbackCache();
    const view = history(6, 10);
    cache.captureViewport(view, live(["a", "b", "c", "d"]).rows);
    expect(
      cache.ingestHistoryRows(parseHistoryRows("a\nb", 9, theme), view),
    ).toBe(0);
    expect(
      cache.ingestHistoryRows(
        parseHistoryRows("a\nb", 8, theme),
        history(0, 5),
      ),
    ).toBe(0);
  });
});

describe("cached terminal screen pixels", () => {
  const view = {
    cellW: 10,
    cellH: 20,
    dpr: 1,
    fontFamily: "monospace",
    fontSize: 16,
    theme: { background: "#ffffff", foreground: "#000000" },
  };
  test("the browser reuses the scroll copy, then paints only changed rows on later visits", () => {
    const { layer, draws, images } = fakeLayer({ width: 80, height: 60 });
    const state = renderState(["one", "two", "three"], 8);
    layer.captureScreen(snapshotRenderState(state).hashes, 20);
    const frame = images[0]!.into;
    const a = layer.paintScreen(state, view)!;
    expect(images[1]?.args).toEqual([frame, 0, 0]);
    expect(draws.text).toBe(0);
    const b = layer.paintScreen(
      renderState(["one", "next", "three"], 8),
      view,
      a,
    )!;
    expect(b.canvas).toBe(a.canvas);
    expect(draws.text).toBe(4);
    const c = layer.paintScreen(
      renderState(["one", "next", "three"], 8),
      view,
      b,
    )!;
    expect(c.canvas).toBe(a.canvas);
    expect(draws.text).toBe(4);
    layer.releaseScreen();
    expect(layer.capturedHashes).toBeUndefined();
    const d = layer.paintScreen(
      renderState(["one", "next", "three"], 9),
      view,
      c,
    )!;
    expect(d.canvas).not.toBe(c.canvas);
    expect(draws.text).toBe(16);
  });
  test("separate dirty spans stay separate and resizing forces a full copy", () => {
    const { layer, images, screen } = fakeLayer({ width: 80, height: 100 });
    layer.captureScreen(new Uint32Array([1, 2, 3, 4, 5]), 20);
    images.length = 0;
    const hashes = new Uint32Array([2, 3, 3, 4, 6]);
    layer.captureScreen(hashes, 20);
    expect(images.map((i) => i.args)).toEqual([
      [screen, 0, 0, 80, 40, 0, 0, 80, 40],
      [screen, 0, 80, 80, 20, 0, 80, 80, 20],
    ]);
    screen.width = 84;
    layer.captureScreen(hashes, 20);
    expect(images[images.length - 1]?.args).toEqual([screen, 0, 0]);
  });

  test("Finding #21 & #28: liveCoverageAround is empty when cold, rowBitmap fallback paints directly, and incomplete render hides atomically", () => {
    const cache = new WebScrollbackCache();
    expect(cache.liveCoverageAround(history(40, 60, 12, 8))).toEqual({
      start: 40,
      end: 40,
    });

    // Simulate failed offscreen rowBitmap canvas (3rd canvas created returns null getContext)
    const draws = { text: 0, rows: 0 };
    const created: FakeElement[] = [];
    const createElement = (): FakeElement => {
      const idx = created.length;
      const el: FakeElement = {
        className: "",
        hidden: true,
        width: 0,
        height: 0,
        style: {},
        setAttribute() {},
        remove() {},
        getContext:
          idx >= 2
            ? () => null
            : () => ({
                fillStyle: "",
                font: "",
                textBaseline: "",
                globalCompositeOperation: "source-over",
                fillRect() {},
                fillText() {
                  draws.text++;
                },
                clearRect() {},
                setTransform() {},
                resetTransform() {},
                drawImage() {
                  draws.rows++;
                },
                measureText: () => ({
                  actualBoundingBoxAscent: 12,
                  actualBoundingBoxDescent: 4,
                }),
              }),
      };
      created.push(el);
      return el;
    };
    const host = { ownerDocument: { createElement }, append() {} };
    const screen = {
      style: {} as Record<string, string>,
      offsetLeft: 0,
      offsetTop: 0,
      width: 80,
      height: 80,
    };
    const layer = new WebScrollOverscanLayer(
      host as unknown as HTMLElement,
      screen as unknown as HTMLElement,
    );
    const shown = live(["rowA", "rowB"]).rows;
    const exiting = live(["above0"]).rows;
    layer.renderTuiRegion({
      rows: shown,
      cols: 8,
      regionTop: 0,
      regionBottom: 1,
      offsetPx: -10,
      exitingRows: exiting.map((row) => ({ row, pixels: null })),
      cellW: 10,
      cellH: 20,
      dpr: 1,
      fontFamily: "monospace",
      fontSize: 16,
      theme: { background: "#000000", foreground: "#ffffff" },
    });
    expect(layer.tuiActive).toBe(true);
    expect(draws.text).toBeGreaterThan(0);

    // Missing visible row in local apply() hides atomically without applying transform.
    const incomplete = new WebScrollbackCache();
    layer.apply(30, {
      cache: incomplete,
      history: history(10, 40, 4, 8),
      rows: 4,
      cols: 8,
      cellW: 10,
      cellH: 20,
      dpr: 1,
      fontFamily: "monospace",
      fontSize: 16,
      theme: { background: "#000000", foreground: "#ffffff" },
    });
    expect(created[0]?.hidden ?? true).toBe(true);
    expect(screen.style.transform ?? "").toBe("");
  });
});
