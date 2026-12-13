import type { PaneLayout, Rect } from "./types";

// About 60 columns at the default desktop density. A laptop can keep a
// pair of terminals mounted alongside the workspace list.
export const MIN_SPLIT_PANE_WIDTH = 520;

/**
 * Render split ratios, independent of which device last sized Herdr's tab.
 * Its integer cell rectangles round each split and can reserve a gap. Feeding
 * those rounded widths back to the browser can make every focus change refit
 * both panes, or even unmount them at the responsive breakpoint.
 *
 * Herdr lists parents before children. Use the observed cells only to locate
 * each child, then divide the browser's space at the unrounded ratio. Keep
 * the original snapshot for endpoint sizing and other protocol operations.
 */
export function browserSplitLayout(layout: PaneLayout): PaneLayout {
  const { area, splits, panes } = layout;
  if (layout.zoomed || !splits.length || splits.length !== panes.length - 1)
    return layout;
  const project = (rect: Rect, ancestors: number): Rect => {
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    const result = { ...area };
    for (let i = 0; i < ancestors; i++) {
      const { rect: parent, direction, ratio } = splits[i];
      if (
        x < parent.x ||
        x >= parent.x + parent.width ||
        y < parent.y ||
        y >= parent.y + parent.height
      )
        continue;
      const horizontal = direction === "right";
      const axis = horizontal ? "x" : "y";
      const extent = horizontal ? "width" : "height";
      const point = horizontal ? x : y;
      const first = result[extent] * ratio;
      if (point < parent[axis] + Math.round(parent[extent] * ratio)) {
        result[extent] = first;
      } else {
        result[axis] += first;
        result[extent] -= first;
      }
    }
    return result;
  };
  return {
    ...layout,
    panes: panes.map((pane) => ({
      ...pane,
      rect: project(pane.rect, splits.length),
    })),
    splits: splits.map((split, i) => ({
      ...split,
      rect: project(split.rect, i),
    })),
  };
}

/**
 * Switch to one-pane navigation before a horizontal split makes a terminal
 * too narrow to remain useful. Vertically stacked panes keep their full width.
 */
export function paneLayoutNeedsSwitcher(
  layout: PaneLayout,
  containerWidth: number,
  minimumPaneWidth = MIN_SPLIT_PANE_WIDTH,
) {
  if (
    layout.zoomed ||
    layout.panes.length <= 1 ||
    !Number.isFinite(containerWidth) ||
    containerWidth <= 0 ||
    layout.area.width <= 0
  ) {
    return false;
  }

  return layout.panes.some((pane) => {
    const paneWidth = (pane.rect.width / layout.area.width) * containerWidth;
    return paneWidth < minimumPaneWidth;
  });
}
