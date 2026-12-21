import { afterEach, beforeEach, expect, test } from "bun:test";
import { FULL_STAGE_RECT, stageChange, type StageCell } from "../paneStage";
import { PaneStageMotion } from "./paneStageMotion";

// A minimal element: computed sizes come from `layout`, inline styles are
// recorded, and each `animate()` hands the test its own animation to settle.
type FakeAnimation = {
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  finished: Promise<unknown>;
  finish(): void;
  cancel(): void;
  cancelled: boolean;
};
class FakeElement {
  layout: Record<string, number> = {};
  dataset: Record<string, string> = {};
  animations: FakeAnimation[] = [];
  inline = new Map<string, string>();
  styleWrites: string[] = [];
  view: FakeElement | null = null;
  style = {
    set flex(value: string) {
      this.owner.write("flex", value);
    },
    set width(value: string) {
      this.owner.write("width", value);
    },
    set height(value: string) {
      this.owner.write("height", value);
    },
    removeProperty: (name: string) => this.write(name, ""),
    owner: this as FakeElement,
  };
  write(name: string, value: string) {
    this.styleWrites.push(`${name}=${value}`);
    if (value) this.inline.set(name, value);
    else this.inline.delete(name);
  }
  querySelector(selector: string) {
    return selector === ".terminal-view" ? this.view : null;
  }
  animate(keyframes: Keyframe[], options: KeyframeAnimationOptions) {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const finished = new Promise<unknown>((ok, fail) => {
      resolve = () => ok(undefined);
      reject = fail;
    });
    const animation: FakeAnimation = {
      keyframes,
      options,
      finished,
      cancelled: false,
      finish: () => resolve(),
      cancel: () => {
        animation.cancelled = true;
        reject(new Error("AbortError"));
      },
    };
    this.animations.push(animation);
    return animation;
  }
}

const original = globalThis.getComputedStyle;
beforeEach(() => {
  globalThis.getComputedStyle = ((element: FakeElement) => {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(element.layout))
      out[name] = `${value}px`;
    // A held view reports its inline size, as the browser would.
    for (const name of ["width", "height"])
      if (element.inline.has(name)) out[name] = element.inline.get(name)!;
    return out;
  }) as unknown as typeof getComputedStyle;
});
afterEach(() => {
  globalThis.getComputedStyle = original;
});

const half = { left: 0, top: 0, width: 50, height: 100 };
const cell = (key: string, rect = half, shown = true): StageCell => ({
  key,
  paneId: key,
  rect,
  shown,
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup() {
  const stage = new FakeElement();
  stage.layout = { width: 1000, height: 600 };
  const a = new FakeElement();
  // React already laid the cell out at its new (full) box; the terminal view
  // under its 28px header has not been resized by anything yet.
  a.layout = { width: 1000, height: 600, left: 0, top: 0 };
  a.view = new FakeElement();
  a.view.layout = { width: 1000, height: 572 };
  const cells = new Map([["a", a as unknown as HTMLElement]]);
  return { stage, a, view: a.view, cells };
}

test("a growing pane keeps its terminal size until the motion settles, then refits once", async () => {
  const { stage, a, view, cells } = setup();
  const motion = new PaneStageMotion(200);
  const change = stageChange(
    [cell("a"), cell("b", { ...half, left: 50 })],
    [cell("a", FULL_STAGE_RECT)],
  );
  motion.run(stage as unknown as HTMLElement, cells, change, {
    reveal: true,
    conceal: true,
  });
  // Held at its old box: half the stage, minus the same header.
  expect(view.inline.get("width")).toBe("500px");
  expect(view.inline.get("height")).toBe("572px");
  expect(a.dataset.motion).toBe("move");
  expect(a.animations).toHaveLength(1);
  const [move] = a.animations;
  expect(move!.keyframes).toEqual([
    { left: "0%", top: "0%", width: "50%", height: "100%" },
    { left: "0%", top: "0%", width: "100%", height: "100%" },
  ]);
  expect(move!.options).toMatchObject({ duration: 200 });
  expect(motion.holds("a")).toBe(true);
  const writes = view.styleWrites.length;

  move!.finish();
  await tick();
  // One release: the view's ResizeObserver then sees a single change.
  expect(view.inline.size).toBe(0);
  expect(view.styleWrites.length).toBe(writes + 3);
  expect(a.dataset.motion).toBeUndefined();
  expect(motion.holds("a")).toBe(false);
});

test("an interrupted motion continues from where the pane is and still releases once", async () => {
  const { stage, a, view, cells } = setup();
  const motion = new PaneStageMotion(200);
  motion.run(
    stage as unknown as HTMLElement,
    cells,
    stageChange([cell("a")], [cell("a", FULL_STAGE_RECT)]),
    { reveal: true, conceal: true },
  );
  const first = a.animations[0]!;
  // Mid-motion the cell is 700px wide; the layout changes again.
  a.layout.width = 700;
  motion.run(
    stage as unknown as HTMLElement,
    cells,
    stageChange(
      [cell("a", FULL_STAGE_RECT)],
      [cell("a", { ...half, width: 30 })],
    ),
    { reveal: true, conceal: true },
  );
  expect(first.cancelled).toBe(true);
  const second = a.animations[1]!;
  expect(second.keyframes[0]).toMatchObject({ width: "70%" });
  expect(second.keyframes[1]).toMatchObject({ width: "30%" });
  // Still the size from before the first change.
  expect(view.inline.get("width")).toBe("500px");
  await tick();
  // Still held: flex, width and height.
  expect(view.inline.size).toBe(3);
  second.finish();
  await tick();
  expect(view.inline.size).toBe(0);
});

test("new panes grow in, closed ones fade out, and finish() releases everything", async () => {
  const { stage, a, view, cells } = setup();
  const b = new FakeElement();
  const hidden = new FakeElement();
  cells.set("b", b as unknown as HTMLElement);
  cells.set("h", hidden as unknown as HTMLElement);
  const motion = new PaneStageMotion(200);
  motion.run(
    stage as unknown as HTMLElement,
    cells,
    stageChange(
      [cell("a", FULL_STAGE_RECT), cell("h")],
      [cell("a"), cell("b", { ...half, left: 50 }), cell("h", half, false)],
    ),
    { reveal: true, conceal: true },
  );
  expect(b.animations[0]!.keyframes[0]).toMatchObject({ opacity: 0 });
  // A concealed pane stays visible while it fades.
  expect(hidden.animations[0]!.keyframes[0]).toMatchObject({
    opacity: 1,
    visibility: "visible",
  });
  let gone = false;
  const ghost = new FakeElement();
  motion.exit(ghost as unknown as HTMLElement, () => {
    gone = true;
  });
  expect(ghost.animations[0]!.keyframes[1]).toMatchObject({ opacity: 0 });
  ghost.animations[0]!.finish();
  await tick();
  expect(gone).toBe(true);

  motion.finish();
  await tick();
  expect(a.animations[0]!.cancelled).toBe(true);
  expect(view.inline.size).toBe(0);
  expect(a.dataset.motion).toBeUndefined();
});

test("a phone switching panes does not fade them", () => {
  const { stage, cells } = setup();
  const b = new FakeElement();
  cells.set("b", b as unknown as HTMLElement);
  new PaneStageMotion(200).run(
    stage as unknown as HTMLElement,
    cells,
    stageChange(
      [cell("a", FULL_STAGE_RECT), cell("b", FULL_STAGE_RECT, false)],
      [cell("a", FULL_STAGE_RECT, false), cell("b", FULL_STAGE_RECT)],
    ),
    { reveal: false, conceal: false },
  );
  expect(b.animations).toHaveLength(0);
});
