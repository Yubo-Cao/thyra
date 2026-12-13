import { describe, expect, test } from "bun:test";
import {
  browserSplitLayout,
  paneLayoutNeedsSwitcher,
} from "./paneLayoutSizing";
import type { PaneLayout } from "./types";

function layout(
  panes: PaneLayout["panes"],
  area: PaneLayout["area"] = { x: 0, y: 0, width: 200, height: 100 },
): PaneLayout {
  return {
    workspace_id: "w1",
    tab_id: "t1",
    zoomed: false,
    focused_pane_id: panes[0]?.pane_id ?? "",
    panes,
    splits: [],
    area,
  };
}

describe("responsive terminal pane layout", () => {
  test("keeps comfortably wide horizontal panes visible together", () => {
    const split = layout([
      {
        pane_id: "left",
        focused: true,
        rect: { x: 0, y: 0, width: 100, height: 100 },
      },
      {
        pane_id: "right",
        focused: false,
        rect: { x: 100, y: 0, width: 100, height: 100 },
      },
    ]);

    expect(paneLayoutNeedsSwitcher(split, 1600)).toBe(false);
  });

  test("uses one-pane navigation when any horizontal pane is too narrow", () => {
    const split = layout([
      {
        pane_id: "left",
        focused: true,
        rect: { x: 0, y: 0, width: 70, height: 100 },
      },
      {
        pane_id: "right",
        focused: false,
        rect: { x: 70, y: 0, width: 130, height: 100 },
      },
    ]);

    expect(paneLayoutNeedsSwitcher(split, 1400)).toBe(true);
  });

  test("does not collapse vertically stacked panes", () => {
    const stacked = layout([
      {
        pane_id: "top",
        focused: true,
        rect: { x: 0, y: 0, width: 200, height: 50 },
      },
      {
        pane_id: "bottom",
        focused: false,
        rect: { x: 0, y: 50, width: 200, height: 50 },
      },
    ]);

    expect(paneLayoutNeedsSwitcher(stacked, 900)).toBe(false);
  });
});

test("shared cell rounding never moves nested dividers or switches desktop modes", () => {
  for (const width of [200, 201, 202, 199, 101]) {
    const left = Math.round(width / 2);
    const area = { x: 1, y: 2, width, height: 81 };
    const rect = { ...area, width: left };
    const snapshot = layout(
      [
        {
          pane_id: "a",
          focused: true,
          rect: { ...rect, width: left - 1, height: 20 },
        },
        {
          pane_id: "b",
          focused: false,
          rect: { ...rect, width: left - 1, y: 22, height: 61 },
        },
        {
          pane_id: "c",
          focused: false,
          rect: { ...area, x: 1 + left, width: width - left },
        },
      ],
      area,
    );
    snapshot.splits = [
      { id: "ab-c", direction: "right", ratio: 0.5, rect: area },
      { id: "a-b", direction: "down", ratio: 0.25, rect },
    ];
    const projected = browserSplitLayout(snapshot);
    expect(projected.panes.map((pane) => pane.rect.width / width)).toEqual([
      0.5, 0.5, 0.5,
    ]);
    expect(projected.panes[1].rect.y).toBe(22.25);
    expect(projected.splits[1].rect.width).toBe(width / 2);
    expect(snapshot.panes[0].rect.width).toBe(left - 1);
    expect(paneLayoutNeedsSwitcher(projected, 1040)).toBe(false);
    expect(paneLayoutNeedsSwitcher(projected, 1039)).toBe(true);
  }
});
