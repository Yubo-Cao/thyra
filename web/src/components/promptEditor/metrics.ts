import { undimmedLine as undimmed } from "termglide/agents";
import { terminalCells } from "../../terminalEcho";
import { useLayoutEffect } from "react";
import { snapScrollOffsetToDevicePixel as snap } from "../../terminalSmoothScroll";
import { SHELL_GEOMETRY_CHANGE_EVENT } from "../../app/shellLayout";
import type { TerminalBufferLine, TerminalEngine } from "../../terminalEngine";

export type TerminalMetrics = {
  left: number;
  top: number;
  width: number;
  scale: number;
  dpr: number;
  gridTop: number;
  gridBottom: number;
  rows: number;
  cols: number;
  rowHeight: number;
  cellWidth: number;
  fontSize: number;
  fontFamily: string;
};

/** The terminal grid in the editor's coordinates (follow scale included). */
export function measureTerminal(
  term: TerminalEngine,
  host: HTMLElement | null,
  liftedPx = 0,
  ratio = globalThis.devicePixelRatio || 1,
): TerminalMetrics | null {
  const screen = term.screenSize();
  if (!host || !screen.height || !term.rows || !term.cols) return null;
  const bounds = term.screenBounds();
  if (!bounds.height || !bounds.width) return null;
  const origin = host.getBoundingClientRect();
  const left = bounds.left - origin.left;
  const top = bounds.top - origin.top + liftedPx;
  const scale = bounds.height / screen.height;
  // Restty rounds the font size to a whole device pixel before shaping.
  const fontSizePx = Math.max(
    1,
    Math.round((term.options.fontSize ?? 13) * ratio),
  );
  return {
    left,
    top,
    scale,
    dpr: ratio,
    gridTop: snap(Math.max(0, top), ratio),
    gridBottom: snap(Math.min(origin.height, top + bounds.height), ratio),
    width: Math.max(0, Math.min(bounds.width, host.clientWidth - left)),
    rows: term.rows,
    cols: term.cols,
    rowHeight: bounds.height / term.rows,
    cellWidth: bounds.width / term.cols,
    fontSize: (fontSizePx / ratio) * scale,
    fontFamily: term.cssFontFamily,
  };
}

/** Whether two measurements describe the same grid, so state can keep one. */
export function sameTerminalMetrics(
  a: TerminalMetrics | null,
  b: TerminalMetrics | null,
): boolean {
  if (!a || !b) return a === b;
  return (
    a.rows === b.rows &&
    a.cols === b.cols &&
    a.dpr === b.dpr &&
    Math.abs(a.scale - b.scale) < 0.0001 &&
    a.gridTop === b.gridTop &&
    a.gridBottom === b.gridBottom &&
    a.fontFamily === b.fontFamily &&
    Math.abs(a.left - b.left) < 0.01 &&
    Math.abs(a.top - b.top) < 0.01 &&
    Math.abs(a.width - b.width) < 0.01 &&
    Math.abs(a.rowHeight - b.rowHeight) < 0.01 &&
    Math.abs(a.cellWidth - b.cellWidth) < 0.01 &&
    Math.abs(a.fontSize - b.fontSize) < 0.01
  );
}

/** Track changes to the grid's dimensions and position in the editor host. */
export function observeTerminalGeometry(
  term: TerminalEngine,
  host: HTMLElement | null,
  measureNow: () => void,
  scheduleRemeasure: () => void,
) {
  const resized = term.onResize(measureNow);
  const metricsChanged = term.onMetricsChange(measureNow);
  const sizes = new ResizeObserver(scheduleRemeasure);
  sizes.observe(term.element);
  sizes.observe(term.screen);
  if (host) sizes.observe(host);

  // Follow mode sets variables on the parent; pinch preview edits transform.
  // Our own translate (draft lift) never changes the unlifted grid.
  const stage = term.element.parentElement;
  const style = term.element.style;
  let transform = style.transform;
  const transforms = new MutationObserver((records) => {
    if (
      transform !== style.transform ||
      records.some((r) => r.target === stage || r.attributeName === "class")
    ) {
      transform = style.transform;
      scheduleRemeasure();
    }
  });
  const attributes = { attributeFilter: ["style", "class"], attributes: true };
  if (stage) transforms.observe(stage, attributes);
  transforms.observe(term.element, attributes);

  window.addEventListener("resize", scheduleRemeasure);
  window.addEventListener(SHELL_GEOMETRY_CHANGE_EVENT, scheduleRemeasure);
  return () => {
    resized.dispose();
    metricsChanged.dispose();
    sizes.disconnect();
    transforms.disconnect();
    window.removeEventListener("resize", scheduleRemeasure);
    window.removeEventListener(SHELL_GEOMETRY_CHANGE_EVENT, scheduleRemeasure);
  };
}

/** Blank dim hints, including a reverse-video cursor over their first glyph. */
export function undimmedLine(line: TerminalBufferLine | undefined): string {
  return line ? undimmed(terminalCells(line)) : "";
}

/** Rows a local editor covers, in the pane's coordinates. */
export type EditorSpan = { top: number; bottom: number };

/**
 * Reports what a local editor covers (null while hidden), so the pane's
 * floating touch controls can stand clear of it.
 */
export function useEditorSpan(
  top: number | null,
  height: number,
  onChange: (span: EditorSpan | null) => void,
) {
  const bottom = top === null ? null : top + height;
  useLayoutEffect(
    () => onChange(top === null || bottom === null ? null : { top, bottom }),
    [bottom, onChange, top],
  );
  useLayoutEffect(() => () => onChange(null), [onChange]);
}

/**
 * How far to move the terminal up for `rows` of its rows, `rowHeight`
 * viewport pixels each: whole device pixels, since a fractional move
 * resamples (and blurs) the canvas. A row is a whole number of them.
 */
export function liftOffset(rows: number, rowHeight: number, ratio: number) {
  if (rows <= 0 || rowHeight <= 0) return 0;
  return Math.round(rows * rowHeight * ratio) / ratio;
}

/** Snap edges, not dimensions: the right and bottom share the canvas pixels. */
export function editorBounds(
  metrics: TerminalMetrics,
  topPx: number,
  heightPx: number,
  leftCol = 0,
  rightCol = metrics.cols - 1,
) {
  const { dpr, cellWidth } = metrics;
  const left = snap(metrics.left + leftCol * cellWidth, dpr);
  const right = snap(
    metrics.left + Math.min(metrics.width, (rightCol + 1) * cellWidth),
    dpr,
  );
  const top = snap(metrics.top + topPx, dpr);
  const bottom = snap(metrics.top + topPx + heightPx, dpr);
  return { left, top, width: Math.max(0, right - left), height: bottom - top };
}
