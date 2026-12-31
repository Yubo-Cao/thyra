import { expect, test } from "bun:test";
import {
  capturePromptTyping,
  type KeyboardPlace,
  promptEditorTakesKey,
} from "./typingCapture";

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

test("typing wakes the live prompt before the terminal can send the key; menus and history controls keep it", () => {
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  let keyDown!: (event: KeyboardEvent) => void;
  const doc = { activeElement: null as unknown, body: {} };
  const terminal = {
    contains: (focused: unknown) => focused === terminal,
    ownerDocument: doc,
  };
  const surface = {
    dispatchEvent: (copy: KeyboardEvent) => received.push(copy.key),
  };
  const received: string[] = [];
  const globals = {
    document: doc,
    window: {
      addEventListener(_: string, listener: typeof keyDown) {
        keyDown = listener;
      },
    },
    KeyboardEvent: class {
      constructor(_: string, event: KeyboardEventInit) {
        Object.assign(this, event);
      }
    },
  };
  let menu = false;
  let follows = 0;
  try {
    for (const [key, value] of Object.entries(globals))
      Object.defineProperty(globalThis, key, { configurable: true, value });
    capturePromptTyping({
      terminal: terminal as unknown as Element,
      editor: () => ({
        visible: () => !menu,
        focus(followLive) {
          if (!followLive) return false;
          follows++;
          doc.activeElement = surface;
          return true;
        },
      }),
      hasDraft: () => false,
      append: () => false,
      suspended: () => false,
      signal: new AbortController().signal,
    });
    const press = (key: string, ctrlKey = false, shiftKey = false) => {
      let stopped = false;
      keyDown({
        isTrusted: true,
        key,
        ctrlKey,
        shiftKey,
        timeStamp: 10,
        getModifierState: () => false,
        stopImmediatePropagation() {
          stopped = true;
        },
      } as unknown as KeyboardEvent);
      return stopped;
    };
    doc.activeElement = terminal;
    for (const key of ["Escape", "PageUp", "PageDown"])
      expect(press(key)).toBe(false);
    expect(press("c", true)).toBe(false);
    expect(press("C", true, true)).toBe(false);
    menu = true;
    expect(press("y")).toBe(false);
    expect(follows).toBe(0);
    menu = false;
    expect(press("a")).toBe(true);
    doc.activeElement = null;
    expect(press("b")).toBe(true);
    doc.activeElement = terminal;
    expect(press("Process")).toBe(true);
    expect(follows).toBe(3);
    expect(received).toEqual(["a", "b"]);
  } finally {
    for (const name of Object.keys(globals)) {
      if (saved[name]) Object.defineProperty(globalThis, name, saved[name]);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
