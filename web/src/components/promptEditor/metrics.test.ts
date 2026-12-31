import { expect, test } from "bun:test";
import type { TerminalBufferLine, TerminalEngine } from "../../terminalEngine";
import {
  editorBounds,
  liftOffset,
  measureTerminal,
  sameTerminalMetrics,
  undimmedLine,
} from "./metrics";

test("prompt width is clipped to the visible pane and follows the grid's scale", () => {
  const term = {
    screenSize: () => ({ width: 500, height: 400 }),
    screenBounds: () => ({ left: 30, top: 50, width: 1000, height: 800 }),
    rows: 20,
    cols: 100,
    options: { fontSize: 14 },
    cssFontFamily: "monospace",
  } as unknown as TerminalEngine;
  const host = {
    clientWidth: 300,
    getBoundingClientRect: () => ({ left: 10, top: 10, height: 700 }),
  } as unknown as HTMLElement;
  expect(measureTerminal(term, host)).toEqual({
    left: 20,
    top: 40,
    width: 280,
    scale: 2,
    dpr: 1,
    gridTop: 40,
    gridBottom: 700,
    rows: 20,
    cols: 100,
    rowHeight: 40,
    cellWidth: 10,
    fontSize: 28,
    fontFamily: "monospace",
  });
  expect(measureTerminal(term, host, 0, 1.25)?.fontSize).toBe(28.8);
});

test("measurement cancels the applied lift even after the grid resizes", () => {
  const liftedPx = liftOffset(2, 10.3, 2);
  const term = {
    screenSize: () => ({ width: 500, height: 400 }),
    screenBounds: () => ({
      left: -25,
      top: 50 - liftedPx,
      width: 500,
      height: 400,
    }),
    rows: 20,
    cols: 100,
    options: { fontSize: 14 },
    cssFontFamily: "monospace",
  } as unknown as TerminalEngine;
  const host = {
    clientWidth: 300,
    getBoundingClientRect: () => ({ left: 10, top: 10, height: 600 }),
  } as unknown as HTMLElement;
  expect(measureTerminal(term, host, liftedPx)).toMatchObject({
    left: -35,
    top: 40,
    width: 335,
    gridTop: 40,
    gridBottom: 440,
    rowHeight: 20,
  });
});

test("the terminal lifts by whole device pixels", () => {
  expect(liftOffset(3, 17, 1)).toBe(51);
  // 22 device pixels a row at 125%.
  expect(liftOffset(4, 17.6, 1.25) * 1.25).toBe(88);
  // A follow scale's fractional rows still land on the pixel grid.
  expect(liftOffset(2, 10.3, 2) * 2).toBe(41);
  expect(liftOffset(0, 17, 1)).toBe(0);
});

test("equal measurements compare as the same grid", () => {
  const metrics = {
    left: 10,
    top: 20,
    width: 290,
    scale: 1,
    dpr: 1,
    gridTop: 20,
    gridBottom: 420,
    rows: 20,
    cols: 100,
    rowHeight: 20,
    cellWidth: 5,
    fontSize: 28,
    fontFamily: "monospace",
  };
  expect(sameTerminalMetrics(metrics, { ...metrics })).toBe(true);
  expect(sameTerminalMetrics(metrics, { ...metrics, top: 20.005 })).toBe(true);
  expect(sameTerminalMetrics(metrics, { ...metrics, top: 21 })).toBe(false);
  expect(sameTerminalMetrics(metrics, { ...metrics, cols: 101 })).toBe(false);
  expect(
    sameTerminalMetrics(metrics, { ...metrics, fontFamily: "Thyra Mono" }),
  ).toBe(false);
  expect(sameTerminalMetrics(null, null)).toBe(true);
  expect(sameTerminalMetrics(metrics, null)).toBe(false);
});

test("125% zoom rounds all four edges independently, including a clipped right edge", () => {
  const metrics = {
    left: 3.35,
    top: 4.15,
    width: 601.2,
    scale: 0.75,
    dpr: 1.25,
    gridTop: 4,
    gridBottom: 300,
    rows: 24,
    cols: 100,
    rowHeight: 14.35,
    cellWidth: 6.25,
    fontSize: 12,
    fontFamily: "monospace",
  };
  for (const last of [57, 99]) {
    const { left, top, width, height } = editorBounds(
      metrics,
      11.3,
      36.4,
      3,
      last,
    );
    const pixel = (v: number) => Math.round(v * 1.25);
    expect(left * 1.25).toBeCloseTo(pixel(3.35 + 3 * 6.25));
    expect(top * 1.25).toBeCloseTo(pixel(4.15 + 11.3));
    expect((left + width) * 1.25).toBeCloseTo(
      pixel(3.35 + Math.min(601.2, (last + 1) * 6.25)),
    );
    expect((top + height) * 1.25).toBeCloseTo(pixel(4.15 + 11.3 + 36.4));
  }
});

test("a cursor over a dim placeholder is blanked across wide-cell continuation", () => {
  const cell = (
    chars: string,
    width: number,
    dim = false,
    inverse = false,
  ) => ({
    getChars: () => chars,
    getWidth: () => width,
    isDim: () => dim,
    isInverse: () => inverse,
  });
  const cells = [
    cell("\u2192", 1),
    cell("", 1),
    cell("\u5f85", 2, false, true),
    cell("", 0),
    cell("a", 1, true),
    cell("b", 1, true),
  ];
  const line = {
    length: cells.length,
    getCell: (col: number) => cells[col],
  } as TerminalBufferLine;
  expect(undimmedLine(line)).toBe("\u2192");
  cells[4] = cell("x", 1);
  expect(undimmedLine(line)).toBe("\u2192 \u5f85x");

  // The same cursor after the bridge has resolved inverse video to RGB.
  cells.splice(
    0,
    cells.length,
    cell("\u2192", 1, true),
    cell(" ", 1, true),
    cell("P", 1),
    cell("l", 1, true),
    cell("a", 1, true),
    cell("n", 1, true),
  );
  expect(undimmedLine(line)).toBe("");
  cells[3] = cell("l", 1);
  expect(undimmedLine(line)).toBe("  Pl");
});
