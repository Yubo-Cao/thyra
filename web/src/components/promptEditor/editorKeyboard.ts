import { useLayoutEffect, useRef } from "react";
import { coarsePrimaryPointer } from "../../localEditorPolicy";
import { editorPan } from "../terminal/editorPan";

/** Local travel in CSS pixels. The draft's own lift is already in bottom. */
export class EditorKeyboard {
  private limit = 0;
  private offset = 0;
  private dpr = 1;
  get shift() {
    return Math.round(this.offset * this.dpr) / this.dpr;
  }
  layout(
    height: number,
    inset: number,
    bottom: number,
    dpr: number,
    margin = 8,
  ) {
    const panned = this.limit - this.offset;
    this.dpr = dpr;
    this.limit = Math.max(
      0,
      Math.min(inset, bottom - (height - inset) + margin),
    );
    this.offset = Math.max(0, this.limit - panned);
  }
  pan(dy: number) {
    const before = this.offset;
    this.offset = Math.max(0, Math.min(this.limit, before - dy));
    const excess = dy - (before - this.offset);
    return Math.abs(excess) < 1e-6 ? 0 : excess;
  }
  reveal() {
    this.offset = this.limit;
  }
}

export function useEditorKeyboard(
  element: HTMLElement,
  active: boolean,
  bottom: number,
) {
  const refresh = useRef<(() => void) | null>(null);
  const edge = useRef(bottom);
  useLayoutEffect(() => {
    edge.current = bottom;
    refresh.current?.();
  }, [bottom]);
  useLayoutEffect(() => {
    const root = document.documentElement;
    const view = element.parentElement;
    const stage = view?.parentElement;
    if (
      !active ||
      !stage ||
      !view ||
      (root.dataset.layout !== "mobile" && !coarsePrimaryPointer())
    )
      return;
    const keyboard = new EditorKeyboard();
    stage.setAttribute("data-inline-editor", "");
    const render = () => {
      stage.style.setProperty("--editor-shift", `${-keyboard.shift}px`);
    };
    const measure = () => {
      // In split layouts only the part of this pane behind the keyboard
      // is occluded. Neither sibling's transform affects this measurement.
      const bounds = stage.getBoundingClientRect();
      const inset =
        parseFloat(root.style.getPropertyValue("--keyboard-inset-content")) ||
        0;
      const overlap = Math.max(
        0,
        Math.min(inset, bounds.bottom - window.innerHeight + inset),
      );
      keyboard.layout(
        bounds.height,
        overlap,
        edge.current,
        window.devicePixelRatio || 1,
      );
      stage.style.setProperty("--editor-occluded", `${overlap}px`);
      render();
    };
    refresh.current = measure;
    const reveal = () => {
      keyboard.reveal();
      render();
    };
    const follow = (event: Event) => {
      if (
        event.target instanceof Element &&
        event.target.closest(".terminal-live-button")
      )
        reveal();
    };
    editorPan.set(view, (dy) => {
      const left = keyboard.pan(dy);
      if (dy !== left) render();
      return left;
    });
    const resize = new ResizeObserver(measure);
    resize.observe(stage);
    window.addEventListener("thyra:keyboard", measure);
    stage.addEventListener("input", reveal);
    stage.addEventListener("focusin", reveal);
    stage.addEventListener("click", follow);
    measure();
    return () => {
      editorPan.delete(view);
      refresh.current = null;
      resize.disconnect();
      window.removeEventListener("thyra:keyboard", measure);
      stage.removeEventListener("input", reveal);
      stage.removeEventListener("focusin", reveal);
      stage.removeEventListener("click", follow);
      stage.removeAttribute("data-inline-editor");
      stage.style.removeProperty("--editor-shift");
      stage.style.removeProperty("--editor-occluded");
    };
  }, [element, active]);
}
