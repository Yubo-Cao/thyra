import { expect, test } from "bun:test";
import { type KeyboardPlace, promptEditorTakesKey } from "./typingCapture";

const takes = (
  key: string,
  place: KeyboardPlace = "terminal",
  hasDraft = false,
  event: Partial<KeyboardEvent> & { altGraph?: boolean } = {},
  suggests = false,
) =>
  promptEditorTakesKey(
    {
      key,
      keyCode: 0,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      getModifierState: (name: string) =>
        name === "AltGraph" && !!event.altGraph,
      ...event,
    },
    place,
    hasDraft,
    suggests,
  );

test("an empty editor that shows a suggestion takes the keys that enter it", () => {
  for (const key of ["Tab", "ArrowRight"]) {
    expect(takes(key, "terminal", false, {}, true)).toBe(true);
    expect(takes(key)).toBe(false);
    // Tab moves the focus elsewhere, and Shift+Tab is the agent's.
    expect(takes(key, "nothing", false, {}, true)).toBe(false);
    expect(takes(key, "terminal", false, { shiftKey: true }, true)).toBe(false);
  }
  expect(takes("ArrowUp", "terminal", false, {}, true)).toBe(false);
});

test("what writes goes to the prompt editor wherever the keyboard is", () => {
  for (const place of ["terminal", "nothing", "control"] as const) {
    expect(takes("h", place)).toBe(true);
    expect(takes("中", place)).toBe(true);
  }
  expect(takes(" ")).toBe(true);
  // A button's own key, and other text fields.
  expect(takes(" ", "control")).toBe(false);
  expect(takes("h", "field")).toBe(false);
  // An input method's first key, and AltGr's characters.
  expect(takes("Process", "terminal", false, { keyCode: 229 })).toBe(true);
  expect(
    takes("@", "terminal", false, {
      ctrlKey: true,
      altKey: true,
      altGraph: true,
    }),
  ).toBe(true);
});

test("the agent keeps its controls, a draft its editing keys", () => {
  for (const key of ["Escape", "Tab", "F2", "PageUp"]) {
    expect(takes(key)).toBe(false);
    expect(takes(key, "terminal", true)).toBe(false);
  }
  expect(takes("c", "terminal", true, { ctrlKey: true })).toBe(false);
  for (const key of ["Enter", "Backspace", "ArrowUp"]) {
    expect(takes(key)).toBe(false);
    expect(takes(key, "terminal", true)).toBe(true);
    expect(takes(key, "control", true)).toBe(false);
  }
});
