import { inputMethodKey } from "../terminal/terminalKeyEvents";

type Key = Pick<
  KeyboardEvent,
  | "key"
  | "keyCode"
  | "ctrlKey"
  | "metaKey"
  | "altKey"
  | "shiftKey"
  | "isComposing"
  | "getModifierState"
>;

const DRAFT_KEYS =
  /^(?:Enter|Backspace|Delete|Home|End|Arrow(?:Up|Down|Left|Right))$/;

/** Where the keyboard is: a pane's terminal, nothing, or some other control. */
export type KeyboardPlace = "terminal" | "nothing" | "control" | "field";

/**
 * Whether a key pressed outside the shown prompt editor is meant for it: any
 * that writes, with a draft those that edit or send it, and in the terminal
 * those that enter a suggestion which the empty editor shows. The agent keeps
 * the rest (Esc, Ctrl+C, arrows in its menus, chords such as Ctrl+X Ctrl+K).
 */
export function promptEditorTakesKey(
  event: Key,
  place: KeyboardPlace,
  hasDraft: boolean,
  suggests = false,
): boolean {
  if (place === "field") return false;
  if (inputMethodKey(event)) return place !== "control";
  const composed = event.getModifierState("AltGraph");
  if ((event.ctrlKey || event.metaKey || event.altKey) && !composed)
    return false;
  if (event.key === "Dead") return true;
  // A focused button takes the space bar itself.
  if ([...event.key].length === 1)
    return place !== "control" || event.key !== " ";
  if (suggests && !hasDraft && !event.shiftKey && place === "terminal")
    return event.key === "Tab" || event.key === "ArrowRight";
  return hasDraft && place !== "control" && DRAFT_KEYS.test(event.key);
}

export function keyboardPlace(
  focused: Element | null,
  terminal: Element,
): KeyboardPlace {
  if (!focused || focused === focused.ownerDocument.body) return "nothing";
  if (terminal.contains(focused)) return "terminal";
  return focused.matches(
    "input, textarea, select, iframe, [contenteditable], [contenteditable] *",
  )
    ? "field"
    : "control";
}

const CHORD_MS = 1500;

/**
 * Sends what is typed anywhere on the page to the prompt editor laid over the
 * active pane, so no letter crosses the link into the agent's own box (which
 * would make the editor yield to it). `editor` is null until it has loaded:
 * letters then go to the draft it will open with.
 */
export function capturePromptTyping(options: {
  terminal: Element;
  editor(): {
    visible(): boolean;
    focus(followLive: boolean): boolean;
    suggests?(): boolean;
  } | null;
  hasDraft(): boolean;
  /** Adds text to the draft of an editor still loading; false to let it be. */
  append(text: string): boolean;
  /** The user asked for the terminal, a dialog is open, or the like. */
  suspended(): boolean;
  signal: AbortSignal;
}) {
  let chordUntil = 0;
  window.addEventListener(
    "keydown",
    (event) => {
      if (!event.isTrusted || event.defaultPrevented) return;
      if (/^(?:Control|Shift|Alt|Meta|AltGraph|CapsLock)$/.test(event.key))
        return;
      const place = keyboardPlace(document.activeElement, options.terminal);
      const chord = event.timeStamp < chordUntil;
      const editor = options.editor();
      chordUntil =
        place === "terminal" && event.ctrlKey && event.key.toLowerCase() === "x"
          ? event.timeStamp + CHORD_MS
          : 0;
      if (
        chord ||
        !promptEditorTakesKey(
          event,
          place,
          options.hasDraft(),
          !!editor?.visible() && !!editor.suggests?.(),
        ) ||
        options.suspended()
      )
        return;
      if (!editor) {
        const text = [...event.key].length === 1 ? event.key : "";
        // Neither may Enter send half of what is being typed.
        if (inputMethodKey(event) || !options.append(text)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (!editor.visible() || !editor.focus(true)) return;
      event.stopImmediatePropagation();
      // The browser types into whatever has focus when this handler returns.
      // The editor's own handlers see a copy first: they may send the draft,
      // answer the agent's question, or edit by a binding.
      if (inputMethodKey(event)) return;
      const copy = new KeyboardEvent("keydown", {
        key: event.key,
        code: event.code,
        keyCode: event.keyCode,
        location: event.location,
        repeat: event.repeat,
        shiftKey: event.shiftKey,
        modifierAltGraph: event.getModifierState("AltGraph"),
        bubbles: true,
        cancelable: true,
      });
      document.activeElement!.dispatchEvent(copy);
      if (copy.defaultPrevented) event.preventDefault();
    },
    { capture: true, signal: options.signal },
  );
}
