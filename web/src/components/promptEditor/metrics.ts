import { type RefObject, useLayoutEffect } from "react";
import { SHELL_GEOMETRY_CHANGE_EVENT } from "../../app/shellLayout";
import type {
  TerminalBufferCell,
  TerminalBufferLine,
  TerminalEngine,
} from "../../terminalEngine";

export type TerminalMetrics = {
  left: number;
  top: number;
  width: number;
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
  // Restty rounds the font size to a whole device pixel before shaping.
  const fontSizePx = Math.max(
    1,
    Math.round((term.options.fontSize ?? 13) * ratio),
  );
  return {
    left,
    top: bounds.top - origin.top + liftedPx,
    width: Math.max(0, Math.min(bounds.width, host.clientWidth - left)),
    rows: term.rows,
    cols: term.cols,
    rowHeight: bounds.height / term.rows,
    cellWidth: bounds.width / term.cols,
    fontSize: (fontSizePx / ratio) * (bounds.height / screen.height),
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
  const rendered = term.onRender(scheduleRemeasure);
  const sizes = new ResizeObserver(scheduleRemeasure);
  sizes.observe(term.element);
  sizes.observe(term.screen);
  if (host) sizes.observe(host);

  const transforms = new MutationObserver(scheduleRemeasure);
  const attributes = { attributeFilter: ["style", "class"], attributes: true };
  // Follow mode sets variables on the parent; pinch preview edits the engine.
  const stage = term.element.parentElement;
  if (stage) transforms.observe(stage, attributes);
  transforms.observe(term.element, attributes);

  window.addEventListener("resize", scheduleRemeasure);
  window.addEventListener(SHELL_GEOMETRY_CHANGE_EVENT, scheduleRemeasure);
  return () => {
    resized.dispose();
    metricsChanged.dispose();
    rendered.dispose();
    sizes.disconnect();
    transforms.disconnect();
    window.removeEventListener("resize", scheduleRemeasure);
    window.removeEventListener(SHELL_GEOMETRY_CHANGE_EVENT, scheduleRemeasure);
  };
}

/** Blank dim hints, including a reverse-video cursor over their first glyph. */
export function undimmedLine(line: TerminalBufferLine | undefined): string {
  const cells: TerminalBufferCell[] = [];
  for (let col = 0; line && col < line.length; col++) {
    const cell = line.getCell(col);
    if (cell && cell.getWidth() !== 0) cells.push(cell);
  }
  return cells
    .map((cell, index) =>
      cell.isDim() ||
      (cells[index + 1]?.isDim() &&
        (cell.isInverse?.() ||
          // Herdr may resolve Cursor's inverse first glyph to RGB colors.
          (cells[index - 2]?.getChars() === "\u2192" &&
            cells[index - 2].isDim() &&
            cells[index - 1].isDim())))
        ? " "
        : cell.getChars() || " ",
    )
    .join("");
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

/**
 * Moves the terminal up by `rows` rows while a local editor grows above the
 * agent's box, so the newest output shows above the editor rather than
 * under it. The pane keeps its size: the agent neither reflows nor sees
 * the move. `liftedPx` holds the applied translation in pane pixels.
 */
export function useTerminalLift(
  term: TerminalEngine,
  rows: number,
  rowHeight: number,
  liftedPx: RefObject<number>,
) {
  useLayoutEffect(() => {
    if (rows <= 0) return;
    const element = term.element;
    const previous = element.style.translate;
    const applyLift = () => {
      const offset = liftOffset(rows, rowHeight, window.devicePixelRatio || 1);
      if (liftedPx.current === offset) return;
      element.style.translate = `0 ${-offset}px`;
      liftedPx.current = offset;
    };
    applyLift();
    const metricsChanged = term.onMetricsChange(applyLift);
    window.addEventListener("resize", applyLift);
    return () => {
      metricsChanged.dispose();
      window.removeEventListener("resize", applyLift);
      element.style.translate = previous;
      liftedPx.current = 0;
    };
  }, [liftedPx, rowHeight, rows, term]);
}
