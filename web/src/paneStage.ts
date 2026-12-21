import type { Rect } from "../../shared/protocol/generated";

/** A pane's box on the stage, in percent of the tab's area. */
export type StageRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

/**
 * How the stage shows a tab: one pane, its splits side by side, one zoomed
 * split, or (phones and narrow windows) one split at a time under the map.
 */
export type StageMode = "single" | "split" | "zoomed" | "switcher";

/** One mounted pane. Hidden cells stay attached and live, off screen. */
export type StageCell = {
  key: string;
  paneId: string;
  rect: StageRect;
  shown: boolean;
};

/** How long a layout change moves panes, and along which curve. */
export const STAGE_MOTION_MS = 220;
/** Ease-out cubic, the curve `easeOutCubic` computes. */
export const STAGE_EASING = "cubic-bezier(0.33, 1, 0.68, 1)";
/** Where a closing pane shrinks to and an opening one grows from. */
export const STAGE_PANE_SCALE = 0.96;

export const easeOutCubic = (t: number) =>
  1 - (1 - Math.min(1, Math.max(0, t))) ** 3;

export const FULL_STAGE_RECT: StageRect = {
  left: 0,
  top: 0,
  width: 100,
  height: 100,
};

/** Herdr's cell rectangle as a share of the tab's area. */
export function stageRect(rect: Rect, area: Rect): StageRect {
  const width = Math.max(1, area.width);
  const height = Math.max(1, area.height);
  return {
    left: ((rect.x - area.x) / width) * 100,
    top: ((rect.y - area.y) / height) * 100,
    width: (rect.width / width) * 100,
    height: (rect.height / height) * 100,
  };
}

export function stageMode(
  layout: { zoomed?: boolean } | null,
  laidOut: number,
  narrow: boolean,
): StageMode {
  if (!layout || laidOut <= 1) return layout?.zoomed ? "zoomed" : "single";
  if (layout.zoomed) return "zoomed";
  return narrow ? "switcher" : "split";
}

/**
 * The tab's cells: panes in the layout first, in its order, then the tab's
 * other panes (zoomed away, or stacked), which stay mounted but hidden at
 * the box they last had (`remembered`) so that showing them again neither
 * reattaches nor resizes anything.
 */
export function stageCells({
  mode,
  laidOut,
  hidden,
  activePaneId,
  keyOf,
  remembered,
}: {
  mode: StageMode;
  /** Panes in the layout with their boxes, in layout order. */
  laidOut: ReadonlyArray<{ paneId: string; rect: StageRect }>;
  /** The tab's panes outside the layout. */
  hidden: readonly string[];
  activePaneId: string | null;
  keyOf: (paneId: string) => string;
  remembered: (paneId: string) => StageRect | undefined;
}): StageCell[] {
  const split = mode === "split";
  const shownId = activePaneId ?? laidOut[0]?.paneId ?? null;
  const cells = laidOut.map(({ paneId, rect }): StageCell => {
    const shown = split || paneId === shownId;
    return {
      key: keyOf(paneId),
      paneId,
      shown,
      rect: split
        ? rect
        : shown || mode === "switcher"
          ? FULL_STAGE_RECT
          : (remembered(paneId) ?? rect),
    };
  });
  for (const paneId of hidden)
    cells.push({
      key: keyOf(paneId),
      paneId,
      shown: false,
      rect:
        mode === "switcher"
          ? FULL_STAGE_RECT
          : (remembered(paneId) ?? FULL_STAGE_RECT),
    });
  return cells;
}

/** What one layout change does to each cell, by key. */
export type StageChange = {
  /** New panes. */
  entering: string[];
  /** Panes that closed: shown before, gone now (their pane too). */
  exiting: StageCell[];
  /** Shown before and after, at another box. */
  moved: Array<{ key: string; from: StageRect; to: StageRect }>;
  revealed: string[];
  concealed: string[];
};

const sameRect = (a: StageRect, b: StageRect) =>
  Math.abs(a.left - b.left) < 0.01 &&
  Math.abs(a.top - b.top) < 0.01 &&
  Math.abs(a.width - b.width) < 0.01 &&
  Math.abs(a.height - b.height) < 0.01;

export function stageChange(
  before: readonly StageCell[],
  after: readonly StageCell[],
): StageChange {
  const previous = new Map(before.map((cell) => [cell.key, cell]));
  const next = new Map(after.map((cell) => [cell.key, cell]));
  const panes = new Set(after.map((cell) => cell.paneId));
  const change: StageChange = {
    entering: [],
    exiting: [],
    moved: [],
    revealed: [],
    concealed: [],
  };
  for (const cell of after) {
    const old = previous.get(cell.key);
    if (!old) {
      if (cell.shown) change.entering.push(cell.key);
    } else if (old.shown && cell.shown) {
      if (!sameRect(old.rect, cell.rect))
        change.moved.push({ key: cell.key, from: old.rect, to: cell.rect });
    } else if (cell.shown) change.revealed.push(cell.key);
    else if (old.shown) change.concealed.push(cell.key);
  }
  // A pane remounted under a new key (a replaced terminal) is not closing.
  for (const cell of before)
    if (cell.shown && !next.has(cell.key) && !panes.has(cell.paneId))
      change.exiting.push(cell);
  return change;
}

/** Nothing moves for people who asked for less motion. */
export function prefersReducedMotion(): boolean {
  return (
    globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true
  );
}
