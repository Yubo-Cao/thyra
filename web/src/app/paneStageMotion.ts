import {
  STAGE_EASING,
  STAGE_MOTION_MS,
  STAGE_PANE_SCALE,
  type StageChange,
  type StageRect,
} from "../paneStage";

const box = (rect: StageRect): Keyframe => ({
  left: `${rect.left}%`,
  top: `${rect.top}%`,
  width: `${rect.width}%`,
  height: `${rect.height}%`,
});

const px = (value: string) => Number.parseFloat(value) || 0;

/**
 * Plays one layout change of the pane stage with the Web Animations API, the
 * way a desktop window manager does: siblings grow into a closed pane's space
 * while it fades and shrinks away, and a new pane grows in.
 *
 * A moving pane's terminal keeps the size it had until the motion settles;
 * its cell clips it. The terminal's ResizeObserver therefore sees one change,
 * at the end, so the grid refits and `terminal.resize` goes out once, never
 * per frame. A followed (scaled) view rescales once the same way.
 */
export class PaneStageMotion {
  private moves = new Map<
    string,
    { cell: HTMLElement; animation: Animation }
  >();
  private fades = new Map<string, Animation>();
  /** Terminal views held at their size, by cell key. */
  private frozen = new Map<string, { cell: HTMLElement; view: HTMLElement }>();

  constructor(private duration = STAGE_MOTION_MS) {}

  run(
    stage: HTMLElement,
    cells: ReadonlyMap<string, HTMLElement>,
    change: StageChange,
    fadeHidden: { reveal: boolean; conceal: boolean },
  ) {
    const timing: KeyframeAnimationOptions = {
      duration: this.duration,
      easing: STAGE_EASING,
    };
    for (const { key, from, to } of change.moved) {
      const cell = cells.get(key);
      if (!cell) continue;
      // An interrupted motion continues from where the pane is now.
      const running = this.moves.get(key);
      const start = running ? (this.shownRect(cell, stage) ?? from) : from;
      running?.animation.cancel();
      this.freeze(key, cell, stage, start);
      cell.dataset.motion = "move";
      const animation = cell.animate([box(start), box(to)], timing);
      this.moves.set(key, { cell, animation });
      animation.finished.then(
        () => {
          if (this.moves.get(key)?.animation !== animation) return;
          this.moves.delete(key);
          delete cell.dataset.motion;
          this.settle(key);
        },
        () => undefined,
      );
    }
    const fade = (key: string, keyframes: Keyframe[]) => {
      const cell = cells.get(key);
      if (!cell) return;
      this.fades.get(key)?.cancel();
      const animation = cell.animate(keyframes, timing);
      this.fades.set(key, animation);
      const done = () => {
        if (this.fades.get(key) === animation) this.fades.delete(key);
      };
      animation.finished.then(done, done);
    };
    for (const key of change.entering)
      fade(key, [
        { opacity: 0, transform: `scale(${STAGE_PANE_SCALE})` },
        { opacity: 1, transform: "none" },
      ]);
    if (fadeHidden.reveal)
      for (const key of change.revealed)
        fade(key, [{ opacity: 0 }, { opacity: 1 }]);
    // Hidden cells stay on screen while they fade, under the panes that move.
    if (fadeHidden.conceal)
      for (const key of change.concealed)
        fade(key, [
          { opacity: 1, visibility: "visible" },
          { opacity: 0, visibility: "visible" },
        ]);
  }

  /** A closed pane fades and shrinks where it was; `done` drops it. */
  exit(cell: HTMLElement, done: () => void) {
    const animation = cell.animate(
      [
        { opacity: 1, transform: "none" },
        { opacity: 0, transform: `scale(${STAGE_PANE_SCALE})` },
      ],
      { duration: this.duration, easing: STAGE_EASING, fill: "forwards" },
    );
    animation.finished.then(done, done);
    return animation;
  }

  /** Ends every motion now; held terminals refit to their boxes. */
  finish() {
    for (const { cell, animation } of this.moves.values()) {
      animation.cancel();
      delete cell.dataset.motion;
    }
    for (const animation of this.fades.values()) animation.cancel();
    this.moves.clear();
    this.fades.clear();
    for (const key of [...this.frozen.keys()]) this.settle(key);
  }

  /** Whether a cell's terminal is held at its pre-motion size. */
  holds(key: string) {
    return this.frozen.has(key);
  }

  /** The box a cell shows mid-animation, in percent of the stage. */
  private shownRect(cell: HTMLElement, stage: HTMLElement): StageRect | null {
    const stageStyle = getComputedStyle(stage);
    const width = px(stageStyle.width);
    const height = px(stageStyle.height);
    if (width <= 0 || height <= 0) return null;
    const style = getComputedStyle(cell);
    return {
      left: (px(style.left) / width) * 100,
      top: (px(style.top) / height) * 100,
      width: (px(style.width) / width) * 100,
      height: (px(style.height) / height) * 100,
    };
  }

  /**
   * Hold the terminal view at the size it had at `start`: React has already
   * laid the cell out at its new box, and the view's size differs from the
   * cell's by the cell's fixed chrome (its header), which does not change.
   */
  private freeze(
    key: string,
    cell: HTMLElement,
    stage: HTMLElement,
    start: StageRect,
  ) {
    if (this.frozen.has(key)) return;
    const view = cell.querySelector<HTMLElement>(".terminal-view");
    if (!view) return;
    const stageStyle = getComputedStyle(stage);
    const cellStyle = getComputedStyle(cell);
    const viewStyle = getComputedStyle(view);
    const width =
      px(viewStyle.width) -
      (px(cellStyle.width) - (start.width / 100) * px(stageStyle.width));
    const height =
      px(viewStyle.height) -
      (px(cellStyle.height) - (start.height / 100) * px(stageStyle.height));
    if (!(width > 0 && height > 0)) return;
    view.style.flex = "0 0 auto";
    view.style.width = `${width}px`;
    view.style.height = `${height}px`;
    this.frozen.set(key, { cell, view });
  }

  private settle(key: string) {
    const held = this.frozen.get(key);
    if (!held) return;
    this.frozen.delete(key);
    for (const name of ["flex", "width", "height"])
      held.view.style.removeProperty(name);
  }
}
