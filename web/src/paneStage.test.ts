import { expect, test } from "bun:test";
import {
  easeOutCubic,
  FULL_STAGE_RECT,
  type StageCell,
  stageCells,
  stageChange,
  stageMode,
  stageRect,
} from "./paneStage";

const area = { x: 0, y: 0, width: 200, height: 50 };
const left = stageRect({ x: 0, y: 0, width: 100, height: 50 }, area);
const right = stageRect({ x: 100, y: 0, width: 100, height: 50 }, area);
const keyOf = (paneId: string) => `k:${paneId}`;
const cells = (
  mode: ReturnType<typeof stageMode>,
  laidOut: Array<{ paneId: string; rect: typeof left }>,
  activePaneId: string | null,
  hidden: string[] = [],
  remembered = new Map<string, typeof left>(),
) =>
  stageCells({
    mode,
    laidOut,
    hidden,
    activePaneId,
    keyOf,
    remembered: (paneId) => remembered.get(paneId),
  });

test("the stage mode follows the layout and the width", () => {
  expect(stageMode(null, 0, false)).toBe("single");
  expect(stageMode({ zoomed: false }, 1, true)).toBe("single");
  expect(stageMode({ zoomed: false }, 2, false)).toBe("split");
  expect(stageMode({ zoomed: false }, 2, true)).toBe("switcher");
  // A zoomed tab lists only its zoomed pane.
  expect(stageMode({ zoomed: true }, 1, false)).toBe("zoomed");
  expect(left).toEqual({ left: 0, top: 0, width: 50, height: 100 });
  expect(right.left).toBe(50);
});

test("every pane of the tab keeps a cell; only the shown ones are on screen", () => {
  const laidOut = [
    { paneId: "a", rect: left },
    { paneId: "b", rect: right },
  ];
  expect(cells("split", laidOut, "b")).toEqual([
    { key: "k:a", paneId: "a", rect: left, shown: true },
    { key: "k:b", paneId: "b", rect: right, shown: true },
  ]);
  // A phone shows the active split over the whole stage; the other stays
  // mounted behind it at the size it would be shown at.
  expect(cells("switcher", laidOut, "b")).toEqual([
    { key: "k:a", paneId: "a", rect: FULL_STAGE_RECT, shown: false },
    { key: "k:b", paneId: "b", rect: FULL_STAGE_RECT, shown: true },
  ]);
  // Zoomed: the other split keeps the box it had, so unzooming neither
  // reattaches nor resizes it.
  expect(
    cells(
      "zoomed",
      [{ paneId: "b", rect: FULL_STAGE_RECT }],
      "b",
      ["a"],
      new Map([["a", left]]),
    ),
  ).toEqual([
    { key: "k:b", paneId: "b", rect: FULL_STAGE_RECT, shown: true },
    { key: "k:a", paneId: "a", rect: left, shown: false },
  ]);
});

test("closing a split grows its sibling and fades the closed pane", () => {
  const before = cells(
    "split",
    [
      { paneId: "a", rect: left },
      { paneId: "b", rect: right },
    ],
    "b",
  );
  const after = cells("single", [{ paneId: "a", rect: FULL_STAGE_RECT }], "a");
  const change = stageChange(before, after);
  expect(change.moved).toEqual([
    { key: "k:a", from: left, to: FULL_STAGE_RECT },
  ]);
  expect(change.exiting.map((cell) => cell.paneId)).toEqual(["b"]);
  expect(change.entering).toEqual([]);
  // The reverse is a new split growing in beside a shrinking sibling.
  const opened = stageChange(after, before);
  expect(opened.entering).toEqual(["k:b"]);
  expect(opened.moved).toEqual([
    { key: "k:a", from: FULL_STAGE_RECT, to: left },
  ]);
  expect(opened.exiting).toEqual([]);
});

test("zooming moves one split and hides the others without closing them", () => {
  const split = cells(
    "split",
    [
      { paneId: "a", rect: left },
      { paneId: "b", rect: right },
    ],
    "b",
  );
  const zoomed = cells(
    "zoomed",
    [{ paneId: "b", rect: FULL_STAGE_RECT }],
    "b",
    ["a"],
    new Map([["a", left]]),
  );
  const zoom = stageChange(split, zoomed);
  expect(zoom.moved).toEqual([
    { key: "k:b", from: right, to: FULL_STAGE_RECT },
  ]);
  expect(zoom.concealed).toEqual(["k:a"]);
  expect(zoom.exiting).toEqual([]);
  const unzoom = stageChange(zoomed, split);
  expect(unzoom.revealed).toEqual(["k:a"]);
  expect(unzoom.moved[0]?.to).toEqual(right);
});

test("a phone closing its pane reveals the next one; a renumbered terminal is not closing", () => {
  const before = cells(
    "switcher",
    [
      { paneId: "a", rect: left },
      { paneId: "b", rect: right },
    ],
    "b",
  );
  const after = cells("single", [{ paneId: "a", rect: FULL_STAGE_RECT }], "a");
  const change = stageChange(before, after);
  expect(change.exiting.map((cell) => cell.paneId)).toEqual(["b"]);
  expect(change.revealed).toEqual(["k:a"]);
  expect(change.moved).toEqual([]);

  const replaced: StageCell[] = before.map((cell) =>
    cell.paneId === "b" ? { ...cell, key: "k:b:new" } : cell,
  );
  const remount = stageChange(before, replaced);
  expect(remount.exiting).toEqual([]);
  expect(remount.entering).toEqual(["k:b:new"]);
});

test("the curve eases out and stays in range", () => {
  expect(easeOutCubic(0)).toBe(0);
  expect(easeOutCubic(1)).toBe(1);
  expect(easeOutCubic(2)).toBe(1);
  expect(easeOutCubic(0.5)).toBeCloseTo(0.875);
  let last = 0;
  for (let i = 1; i <= 10; i++) {
    const value = easeOutCubic(i / 10);
    expect(value).toBeGreaterThan(last);
    // Fast at first, slow at the end.
    if (i > 1) expect(value - last).toBeLessThan(easeOutCubic(0.1));
    last = value;
  }
});
