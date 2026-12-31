import { expect, test } from "bun:test";
import { TerminalEngine } from "../../terminalEngine";
import { editorShift, trackEditorScroll } from "./editorScroll";
import type { TerminalMetrics } from "./metrics";

const grid: TerminalMetrics = {
  dpr: 1.25,
  gridTop: 4,
  gridBottom: 244,
  scale: 1,
  left: 4,
  top: 4,
  width: 640,
  cols: 80,
  rows: 12,
  rowHeight: 20,
  cellWidth: 8,
  fontFamily: "monospace",
  fontSize: 13,
};

function pane(row: number | null = 9, lift = 0) {
  let offset = 100;
  const modes = new Set<number>();
  const term = Object.assign(Object.create(TerminalEngine.prototype), {
    rows: grid.rows,
    privateModes: modes,
    element: { style: { translate: "" } },
    screen: { style: {} },
    links: { refresh() {} },
    host: {
      grid: () => grid,
      scrollbar: () => ({ total: 112, len: 12, offset }),
      scrollViewport: (lines: number) => {
        offset = Math.max(0, Math.min(100, offset + lines));
      },
      selection: () => null,
      setScroll() {},
    },
  }) as TerminalEngine;
  const style = { transform: "" };
  let hidden = false;
  const root = {
    style,
    toggleAttribute(_: string, off: boolean) {
      hidden = off;
    },
    removeAttribute() {
      hidden = false;
    },
  } as unknown as HTMLElement;
  const lifted = { current: 0 };
  const changes: boolean[] = [];
  const top = grid.top + (row ?? 9) * grid.rowHeight - lift;
  const stop = trackEditorScroll(
    term,
    root,
    grid,
    {
      row,
      end: 12,
      top,
      height: grid.gridBottom - top,
      lift,
    },
    lifted,
    (off) => changes.push(off),
  );
  return { term, stop, changes, style, lifted, modes, hidden: () => hidden };
}

test("one precommitted detent glides through the grid edge exactly once each way", async () => {
  const { term, changes, style, hidden, stop } = pane();
  term.scrollLines(-3);
  term.setScroll(-68, 0, 12);
  expect(style.transform).toBe("translate3d(0, 5.6px, 0)");
  expect(hidden()).toBe(false);
  await Promise.resolve();
  expect(changes).toEqual([false]);
  for (let y = -67; y < 0; y++) {
    term.setScroll(y, 0, 12);
    expect(style.transform).toBe(`translate3d(0, ${(75 + y) / 1.25}px, 0)`);
    expect(hidden()).toBe(false);
  }
  term.setScroll(0);
  expect(hidden()).toBe(true);
  await Promise.resolve();
  term.scrollLines(-5);
  term.scrollLines(5);
  await Promise.resolve();
  expect(changes).toEqual([false, true]);
  term.scrollToBottom();
  term.setScroll(74, 0, 12);
  expect(style.transform).toBe("translate3d(0, 59.2px, 0)");
  expect(hidden()).toBe(false);
  await Promise.resolve();
  term.setScroll(0);
  expect(style.transform).toBe("");
  expect(changes).toEqual([false, true, false]);
  stop();
  term.scrollLines(-10);
  expect(hidden()).toBe(false);
});

test("only bands intersecting the prompt or shell cursor row translate them", () => {
  for (const row of [9, 11]) {
    const { term, style, hidden, stop } = pane(row);
    term.setScroll(13, 0, row);
    expect(style.transform).toBe("");
    term.setScroll(13, 0, row + 1);
    expect(style.transform).toBe("translate3d(0, 10.4px, 0)");
    term.setScroll(-10, row, 12);
    expect(style.transform).toBe("translate3d(0, -8px, 0)");
    term.setScroll(-300, 0, 12);
    expect(hidden()).toBe(true);
    stop();
  }
  const dock = pane(null);
  dock.term.scrollLines(-10);
  dock.term.setScroll(60, 0, 12);
  expect(dock.style.transform).toBe("");
  expect(dock.hidden()).toBe(false);
  dock.stop();
});

test("a lifted draft releases its lift as its final rows leave, then restores it", () => {
  const { term, lifted, style, stop } = pane(9, 40);
  expect(lifted.current).toBe(40);
  term.setScroll(8, 0, 9);
  expect(style.transform).toBe("");
  term.setScroll(0);
  term.scrollLines(-4);
  expect(lifted.current).toBe(20);
  term.scrollLines(-1);
  expect(lifted.current).toBe(0);
  expect(term.element.style.translate).toBe("");
  term.scrollToBottom();
  expect(term.element.style.translate).toBe("0 -40px");
  stop();
  expect(lifted.current).toBe(0);
});

test("follow scaling snaps the combined displacement, not the individual terms", () => {
  const scaled = { ...grid, rowHeight: 13.22, scale: 0.661 };
  const shift = editorShift(scaled, 9, 12, {
    top: 0,
    end: 12,
    y: -5,
    dpr: 1.25,
    backRows: 1,
  });
  expect(shift).toBe(10.4);
});
