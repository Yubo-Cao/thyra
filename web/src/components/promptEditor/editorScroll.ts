import { type RefObject, useLayoutEffect, useState } from "react";
import type { ScrollPresentation, TerminalEngine } from "../../terminalEngine";
import { snapScrollOffsetToDevicePixel as snap } from "../../terminalSmoothScroll";
import type { TerminalMetrics } from "./metrics";

/** The band is in source rows, even when the live box is in the trailing strip. */
export function editorShift(
  metrics: TerminalMetrics,
  row: number,
  end: number,
  scroll: Readonly<ScrollPresentation>,
) {
  const fraction =
    row < scroll.end && end > scroll.top
      ? (scroll.y / scroll.dpr) * metrics.scale
      : 0;
  return snap(scroll.backRows * metrics.rowHeight + fraction, metrics.dpr);
}

/** Clip only the editors. Badges, touch controls and previews are siblings. */
export function editorClip(metrics: TerminalMetrics | null) {
  if (!metrics) return;
  return {
    clipPath: `inset(${metrics.gridTop}px 0 max(0px, 100% - ${metrics.gridBottom}px) 0)`,
  };
}

type Anchor = {
  /** Null for a dock, which stays put even while the terminal scrolls. */
  row: number | null;
  end: number;
  top: number;
  height: number;
  lift: number;
};

/** One synchronous compositor update. No React, DOM measurements or cell reads. */
export function trackEditorScroll(
  term: TerminalEngine,
  root: HTMLElement,
  metrics: TerminalMetrics,
  { row, end, top, height, lift }: Anchor,
  lifted: RefObject<number>,
  onOffscreen: (off: boolean) => void,
) {
  const terminal = term.element.style;
  const previous = terminal.translate;
  let lastShift = NaN;
  let off = false;
  let reported: boolean | undefined;
  let queued = false;
  let disposed = false;
  // A detent may precommit several rows, then compensate with a negative GPU
  // offset inside the same draw. Only report the final visibility of that draw.
  const report = () => {
    queued = false;
    if (disposed || off === reported) return;
    reported = off;
    onOffscreen(off);
  };
  const apply = (scroll: Readonly<ScrollPresentation>) => {
    const shift = row === null ? 0 : editorShift(metrics, row, end, scroll);
    if (shift === lastShift) return;
    lastShift = shift;
    const remaining = snap(metrics.gridBottom - top - shift, metrics.dpr);
    const hidden =
      remaining <= 0 ||
      snap(top + height + shift, metrics.dpr) <= metrics.gridTop;
    if (hidden !== off || reported === undefined) {
      off = hidden;
      root.toggleAttribute("data-scrolled-off", off);
      if (reported !== undefined && !queued) {
        queued = true;
        queueMicrotask(report);
      }
    }
    if (!off)
      root.style.transform = shift ? `translate3d(0, ${shift}px, 0)` : "";
    // Keep the terminal's prompt aligned until it leaves the canvas. As
    // the extra draft rows slide out, give their space back pixel by pixel.
    const offset = off ? 0 : Math.min(lift, remaining);
    if (lifted.current !== offset) {
      terminal.translate = offset ? `0 ${-offset}px` : previous;
      lifted.current = offset;
    }
  };
  apply(term.scrollPresentation());
  report();
  const listener = row === null ? null : term.onScrollPresentation(apply);
  return () => {
    disposed = true;
    listener?.dispose();
    root.removeAttribute("data-scrolled-off");
    root.style.transform = "";
    if (lifted.current) terminal.translate = previous;
    lifted.current = 0;
  };
}

export function useEditorScroll(
  term: TerminalEngine,
  root: RefObject<HTMLElement | null>,
  metrics: TerminalMetrics | null,
  lifted: RefObject<number>,
  { row, end, top, height, lift }: Anchor,
) {
  const [scrolledOff, setScrolledOff] = useState(false);
  useLayoutEffect(() => {
    if (!metrics || !root.current || !height) return;
    return trackEditorScroll(
      term,
      root.current,
      metrics,
      { row, end, top, height, lift },
      lifted,
      setScrolledOff,
    );
  }, [term, root, metrics, lifted, row, end, top, height, lift]);
  return scrolledOff;
}
