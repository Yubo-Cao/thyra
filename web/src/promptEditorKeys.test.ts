import { describe, expect, test } from "bun:test";
import {
  createPromptEditorKeys,
  type PromptEditorKeyEvent,
  promptEditorKeyAction,
} from "./promptEditorKeys";
import { KEY_CTRL, KEY_ALT, KEY_SHIFT } from "../../shared/terminalKey";
import { defaultShortcutBindings } from "./shortcutBindings";

const linux = defaultShortcutBindings("linux");
const mac = defaultShortcutBindings("mac");

function key(
  keyName: string,
  modifiers: Partial<PromptEditorKeyEvent> = {},
): PromptEditorKeyEvent {
  return {
    type: "keydown",
    repeat: false,
    key: keyName,
    code: /^[a-z]$/i.test(keyName) ? `Key${keyName.toUpperCase()}` : keyName,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 0,
    ...modifiers,
  };
}

const draft = {
  empty: false,
  context: { apple: false, optionAsAlt: "left" as const },
  bindings: linux,
  enterSends: true,
};
const empty = { ...draft, empty: true };

describe("prompt editor keys", () => {
  test("Enter sends; Shift+Enter and Alt+Enter break the line", () => {
    expect(promptEditorKeyAction(key("Enter"), draft)).toEqual({
      type: "send",
    });
    // An on-screen keyboard's Return has no Shift: it stays the editor's
    // own line break, keeping auto-indent, suggest and undo intact.
    expect(
      promptEditorKeyAction(key("Enter"), { ...draft, enterSends: false }),
    ).toBeNull();
    expect(
      promptEditorKeyAction(key("Enter", { shiftKey: true }), draft),
    ).toEqual({ type: "newline" });
    expect(
      promptEditorKeyAction(key("Enter", { altKey: true }), draft),
    ).toEqual({ type: "newline" });
    expect(
      promptEditorKeyAction(key("Enter", { shiftKey: true }), empty),
    ).toEqual({ type: "newline" });
  });

  test("Ctrl+Enter (Cmd+Enter on macOS) sends", () => {
    expect(
      promptEditorKeyAction(key("Enter", { ctrlKey: true }), draft),
    ).toEqual({ type: "send" });
    expect(
      promptEditorKeyAction(key("Enter", { metaKey: true }), {
        ...draft,
        bindings: mac,
      }),
    ).toEqual({ type: "send" });
  });

  test("IME composition keeps every key, Enter included", () => {
    expect(
      promptEditorKeyAction(
        key("Enter", { ctrlKey: true, isComposing: true }),
        draft,
      ),
    ).toBeNull();
    expect(
      promptEditorKeyAction(key("Enter", { keyCode: 229 }), empty),
    ).toBeNull();
    expect(
      promptEditorKeyAction(key("Escape", { isComposing: true }), empty),
    ).toBeNull();
  });

  test("empty drafts use semantic terminal presses for non-text keys", () => {
    for (const [name, expected] of Object.entries({
      Enter: "Enter",
      Escape: "Esc",
      Tab: "Tab",
      ArrowUp: "Up",
      ArrowDown: "Down",
      ArrowLeft: "Left",
      ArrowRight: "Right",
      Home: "Home",
      End: "End",
      Backspace: "Backspace",
      Delete: "Delete",
      Insert: "Insert",
    } as const))
      expect(promptEditorKeyAction(key(name), empty)).toEqual({
        type: "forward",
        key: { key: expected, mods: 0, kind: "press" },
      });
    for (const [event, expected] of [
      [key("Enter", { ctrlKey: true }), { key: "Enter", mods: KEY_CTRL }],
      [key("Tab", { shiftKey: true }), { key: "Tab", mods: KEY_SHIFT }],
      [key("F24"), { key: "F", fn: 24, mods: 0 }],
      [key("f", { altKey: true }), { key: "Char", char: "f", mods: KEY_ALT }],
      [
        key("/", { code: "Slash", ctrlKey: true }),
        { key: "Char", char: "/", mods: KEY_CTRL },
      ],
    ] as const)
      expect(promptEditorKeyAction(event, empty)).toEqual({
        type: "forward",
        key: { ...expected, kind: "press" },
      });
    for (const char of "cdfhlrsxz")
      expect(
        promptEditorKeyAction(key(char, { ctrlKey: true }), empty),
      ).toEqual({
        type: "forward",
        key: { key: "Char", char, mods: KEY_CTRL, kind: "press" },
      });
  });

  test("typing, dead keys, AltGr and composing Option stay local", () => {
    for (const event of [
      key("a"),
      key(" "),
      key("G", { shiftKey: true }),
      key("Dead"),
      key("Process"),
      key("Shift"),
      key("Unidentified"),
      key("@", {
        code: "KeyQ",
        ctrlKey: true,
        altKey: true,
        getModifierState: (name) => name === "AltGraph",
      }),
    ])
      expect(promptEditorKeyAction(event, empty)).toBeNull();
    const event = key("ƒ", { code: "KeyF", altKey: true });
    const context = { ...empty.context, apple: true };
    expect(
      promptEditorKeyAction(event, {
        ...empty,
        context: { ...context, altSide: "right" },
      }),
    ).toBeNull();
    expect(
      promptEditorKeyAction(event, {
        ...empty,
        context: { ...context, altSide: "left" },
      }),
    ).toEqual({
      type: "forward",
      key: { key: "Char", char: "f", mods: KEY_ALT, kind: "press" },
    });
  });

  test("paste stays local even with the paste shortcut disabled", () => {
    const options = { ...empty, bindings: { ...linux, "terminal.paste": [] } };
    for (const event of [
      key("v", { ctrlKey: true }),
      key("v", { metaKey: true }),
      key("V", { ctrlKey: true, shiftKey: true }),
      key("Insert", { shiftKey: true }),
    ])
      expect(promptEditorKeyAction(event, options)).toBeNull();
  });

  test("selection prompts also take digits and yes/no, never ordinary text", () => {
    for (const char of "0123456789yYnN") {
      const event = key(char, { shiftKey: /[YN]/.test(char) });
      expect(promptEditorKeyAction(event, empty)).toBeNull();
      expect(
        promptEditorKeyAction(event, { ...empty, selection: true }),
      ).toMatchObject({ type: "forward", key: { text: char } });
      expect(
        promptEditorKeyAction(event, { ...draft, selection: true }),
      ).toBeNull();
    }
    expect(
      promptEditorKeyAction(key("q"), { ...empty, selection: true }),
    ).toBeNull();
  });

  test("page keys page the agent through the terminal bindings", () => {
    expect(promptEditorKeyAction(key("PageUp"), empty)).toEqual({
      type: "page",
      direction: "up",
    });
    expect(promptEditorKeyAction(key("PageDown"), empty)).toEqual({
      type: "page",
      direction: "down",
    });
  });

  test("a draft keeps editing keys for the editor", () => {
    for (const event of [
      key("c", { ctrlKey: true }),
      key("ArrowUp"),
      key("Tab"),
      key("PageUp"),
      key("d", { ctrlKey: true }),
      key("l", { ctrlKey: true, shiftKey: true }),
    ])
      expect(promptEditorKeyAction(event, draft)).toBeNull();
  });

  test("configured shortcuts and browser commands are reserved", () => {
    const bindings = {
      ...linux,
      "promptEditor.toggle": ["Ctrl+X"],
      "command.2": ["Alt+P"],
      "composer.send": ["Ctrl+G"],
    };
    for (const event of [
      key("F11"),
      key("x", { ctrlKey: true }),
      key("g", { ctrlKey: true }),
      key("p", { altKey: true }),
      key("a", { ctrlKey: true }),
      key("m", { ctrlKey: true }),
    ])
      expect(promptEditorKeyAction(event, { ...empty, bindings })).toBeNull();
    for (const name of ["r", "l", "a", "f", "c", "Enter"])
      expect(
        promptEditorKeyAction(key(name, { metaKey: true }), {
          ...empty,
          bindings: mac,
          context: { ...draft.context, apple: true },
        }),
      ).toBeNull();
  });

  test("pending images count as content and composition takes precedence", () => {
    for (const event of [
      key("Tab"),
      key("x", { ctrlKey: true }),
      key("Enter"),
      key("Enter", { ctrlKey: true }),
    ]) {
      expect(
        promptEditorKeyAction(event, { ...empty, uploadPending: true })?.type,
      ).not.toBe("forward");
      expect(
        promptEditorKeyAction(event, { ...empty, composing: true }),
      ).toBeNull();
    }
  });

  test("idle Esc keeps a draft, including an upload, and closes editor UI first", () => {
    for (const options of [empty, draft, { ...empty, uploadPending: true }]) {
      expect(promptEditorKeyAction(key("Escape"), options)?.type).toBe(
        "forward",
      );
      for (const state of [
        { searchOpen: true },
        { hasSelection: true },
        { multipleCursors: true },
      ])
        expect(
          promptEditorKeyAction(key("Escape"), { ...options, ...state }),
        ).toBeNull();
    }
  });

  test("an empty draft keeps Thyra's own chords and forwards the rest", () => {
    for (const char of ["b", "i", "k", "e"])
      expect(
        promptEditorKeyAction(key(char, { ctrlKey: true }), empty)?.type,
      ).toBe("forward");
    // Command menu and sidebar on macOS.
    for (const char of ["k", "b"])
      expect(
        promptEditorKeyAction(key(char, { metaKey: true }), {
          ...empty,
          bindings: mac,
        }),
      ).toBeNull();
  });

  test("interrupt a working agent only when the editor can spare the key", () => {
    const working = { ...draft, working: true };
    const esc = key("Escape");
    const copy = key("c", { ctrlKey: true });
    for (const event of [esc, copy]) {
      expect(promptEditorKeyAction(event, working)?.type).toBe("forward");
      for (const state of [{ hasSelection: true }, { composing: true }])
        expect(
          promptEditorKeyAction(event, { ...working, ...state }),
        ).toBeNull();
    }
    for (const state of [{ searchOpen: true }, { multipleCursors: true }]) {
      expect(promptEditorKeyAction(esc, { ...working, ...state })).toBeNull();
      expect(promptEditorKeyAction(copy, { ...working, ...state })?.type).toBe(
        "forward",
      );
    }
    for (const event of [
      key("Escape", { shiftKey: true }),
      key("c", { metaKey: true }),
      key("x", { ctrlKey: true }),
      key("ArrowLeft"),
    ])
      expect(promptEditorKeyAction(event, working)).toBeNull();
  });
});

function press(
  name: string,
  timeStamp: number,
  modifiers: Partial<KeyboardEvent> = {},
) {
  const { type, ...fields } = key(name, modifiers);
  const event = new Event(type, { cancelable: true });
  Object.defineProperty(event, "timeStamp", { value: timeStamp });
  return Object.assign(event, fields) as KeyboardEvent;
}

test("Tab and the right arrow enter a suggestion instead of reaching the agent", () => {
  const shown = { ...empty, suggestion: true };
  for (const name of ["Tab", "ArrowRight"]) {
    expect(promptEditorKeyAction(key(name), shown)).toEqual({
      type: "suggestion",
    });
    expect(promptEditorKeyAction(key(name), empty)?.type).toBe("forward");
    expect(
      promptEditorKeyAction(key(name), { ...shown, selection: true })?.type,
    ).toBe("forward");
    expect(
      promptEditorKeyAction(key(name), { ...shown, empty: false }),
    ).toBeNull();
  }
  expect(
    promptEditorKeyAction(key("Tab", { shiftKey: true }), shown)?.type,
  ).toBe("forward");
});

describe("prompt editor key sequences", () => {
  const ctrl = { ctrlKey: true };
  test("Ctrl+X Ctrl+S forwards both keys and suppresses browser actions", () => {
    const keys = createPromptEditorKeys();
    for (const name of ["x", "s"]) {
      const event = press(name, 25, ctrl);
      expect(keys.keyDown(event, empty)).toMatchObject({
        type: "forward",
        key: { char: name, mods: KEY_CTRL },
      });
      expect(event.defaultPrevented).toBe(true);
      expect(event.cancelBubble).toBe(true);
    }
    const save = press("s", 40, ctrl);
    expect(keys.keyDown(save, draft)?.type).toBe("consume");
    expect(save.defaultPrevented).toBe(true);
  });

  test("one printable continuation, including repeats and release without text", () => {
    const keys = createPromptEditorKeys();
    keys.keyDown(press("x", 10, ctrl), empty);
    keys.keyDown(press("Shift", 300), empty);
    const event = press("A", 400, { shiftKey: true });
    expect(keys.keyDown(event, empty)).toMatchObject({
      type: "forward",
      key: { text: "A" },
    });
    expect(event.defaultPrevented).toBe(true);
    expect(event.cancelBubble).toBe(true);
    expect(keys.keyDown(press("b", 500), empty)).toBeNull();
    expect(
      keys.keyDown(press("A", 1600, { repeat: true, shiftKey: true }), empty),
    ).toMatchObject({ type: "forward", key: { kind: "repeat" } });
    const release = press("a", 1700);
    expect(keys.keyUp(release)).toEqual({
      key: "Char",
      char: "a",
      shifted: "A",
      mods: KEY_SHIFT,
      kind: "release",
    });
    expect(release.defaultPrevented).toBe(true);
    expect(release.cancelBubble).toBe(true);
    expect(keys.keyDown(press("b", 1800), empty)).toBeNull();
    expect(keys.keyUp(press("b", 1801))).toBeNull();
  });

  test("the prefix is per editor and only starts on a forwarded Ctrl+X", () => {
    const keys = createPromptEditorKeys();
    expect(keys.keyDown(press("x", 5, ctrl), draft)).toBeNull();
    expect(keys.keyDown(press("a", 6), empty)).toBeNull();
    keys.keyDown(press("x", 10, ctrl), empty);
    expect(createPromptEditorKeys().keyDown(press("b", 15), empty)).toBeNull();
    expect(keys.keyDown(press("a", 1509), empty)?.type).toBe("forward");
  });

  test("timeout, blur, composition and local commands end the chord", () => {
    const keys = createPromptEditorKeys();
    keys.keyDown(press("x", 10, ctrl), empty);
    expect(keys.keyDown(press("a", 1511), empty)).toBeNull();
    keys.keyDown(press("x", 2000, ctrl), empty);
    keys.reset();
    expect(keys.keyUp(press("x", 2050))).toBeNull();
    expect(keys.keyDown(press("a", 2100), empty)).toBeNull();
    for (const event of [
      press("a", 2250, { isComposing: true }),
      press("v", 2250, ctrl),
      press("F11", 2250),
    ]) {
      keys.keyDown(press("x", 2200, ctrl), empty);
      expect(keys.keyDown(event, empty)).toBeNull();
      expect(event.defaultPrevented).toBe(false);
      expect(keys.keyDown(press("b", 2300), empty)).toBeNull();
    }
  });

  test("a key claimed by a capture listener is not sent again", () => {
    const event = press("Escape", 10);
    event.preventDefault();
    expect(createPromptEditorKeys().keyDown(event, empty)).toBeNull();
  });
});
