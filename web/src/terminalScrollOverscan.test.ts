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

/** Track both native frame submissions and any accidental canvas work. */
function fakeLayer() {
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
  const frames: Parameters<
    import("./terminalEngine").TerminalEngine["setScroll"]
  >[] = [];
  const layer = new WebScrollOverscanLayer(
    host as unknown as HTMLElement,
    (...frame) => frames.push(frame),
  );
  return { layer, draws, images, frames, created };
}

describe("GPU overscan", () => {
  const grid = { cellH: 21, dpr: 1.25 };
  const edge = live(["one", "two", "three"]).rows;
  test("clamps to available cells, snaps device pixels and does no Canvas2D work", () => {
    const { layer, frames, created, images } = fakeLayer();
    layer.apply(3.8, grid, 0, 20, []);
    expect(layer.active).toBe(false);
    layer.apply(3.8, grid, 0, 20, edge);
    expect(frames.at(-1)).toEqual([63, 0, 20, edge, 0]);
    layer.apply(0.49, grid, 0, 20, edge);
    expect(frames.at(-1)?.[0]).toBe(10);
    expect(frames.at(-1)?.[3]).toBe(frames[0]?.[3]);
    layer.apply(-0.49, grid, 0, 20, edge);
    expect(frames.at(-1)?.[0]).toBe(-10);
    layer.apply(-1, grid, 0, 20, []);
    expect(frames.at(-1)).toEqual([0]);
    expect(created).toEqual([]);
    expect(images).toEqual([]);
  });

  test("a long transcript keeps one bounded window, in screen order, on either side of a band", () => {
    const { layer, frames, created } = fakeLayer();
    const rows = live(Array.from({ length: 500 }, (_, i) => `R${i}`)).rows;
    for (const sign of [-1, 1]) {
      layer.apply(101.25 * sign, grid, 3, 13, rows, true);
      const [pixels, top, end, strip, skip] = frames.at(-1)!;
      expect([pixels, top, end]).toEqual([sign * 2126, 3, 13]);
      expect(strip!.length).toBeLessThanOrEqual(19);
      expect(strip!.at(0)).toBe(
        rows[sign > 0 ? rows.length - skip! - strip!.length : skip!],
      );
      for (const pos of [101, 100.5, 99.2]) {
        layer.apply(pos * sign, grid, 3, 13, rows, true);
        expect(frames.at(-1)?.[3]).toBe(strip);
      }
    }
    layer.apply(0, grid, 3, 13, rows, true);
    expect(layer.active).toBe(false);
    expect(created).toHaveLength(0);
  });

  test("cold live coverage is empty and missing history never becomes a blank strip", () => {
    const cache = new WebScrollbackCache();
    expect(cache.liveCoverageAround(history(40, 60, 12, 8))).toEqual({
      start: 40,
      end: 40,
    });
    const { layer, frames } = fakeLayer();
    layer.apply(1, grid, 0, 12, []);
    expect(frames).toEqual([]);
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
  test("detached previews paint styled runs and reuse unchanged rows without readback", () => {
    const { layer, draws, images } = fakeLayer();
    const state = renderState(["one", "two", "three"], 8);
    const a = layer.paintScreen(state, view)!;
    expect(images).toEqual([]);
    expect(draws.text).toBe(3);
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
    const d = layer.paintScreen(
      renderState(["one", "next", "three"], 9),
      view,
      c,
    )!;
    expect(d.canvas).not.toBe(c.canvas);
    expect(draws.text).toBe(7);
    expect(images).toEqual([]);
  });
});
