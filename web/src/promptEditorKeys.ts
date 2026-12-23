import { KEY_CTRL, type TerminalKey } from "../../shared/terminalKey";
import {
  browserKeepsKey,
  createTerminalKeyPresses,
  type TerminalKeyContext,
  terminalKeyContext,
  type TerminalKeyEventLike,
  terminalKeyFromEvent,
} from "./components/terminal/terminalKeyEvents";
import {
  detectShortcutPlatform,
  SHORTCUT_IDS,
  type ShortcutBindings,
  shortcutFromEvent,
} from "./shortcutBindings";

export type PromptEditorKeyEvent = TerminalKeyEventLike;

export type PromptEditorKeyAction =
  | { type: "send" }
  | { type: "newline" }
  | { type: "suggestion" }
  | { type: "forward"; key: TerminalKey }
  | { type: "page"; direction: "up" | "down" }
  | { type: "consume" };

export type PromptEditorKeyState = {
  hasSelection: boolean;
  multipleCursors: boolean;
  searchOpen: boolean;
};

type PromptKeyOptions = Partial<PromptEditorKeyState> & {
  empty: boolean;
  uploadPending?: boolean;
  bindings: ShortcutBindings;
  enterSends: boolean;
  selection?: boolean;
  working?: boolean;
  /** The empty editor shows a prompt that the agent suggests. */
  suggestion?: boolean;
  composing?: boolean;
  context?: TerminalKeyContext;
};

const CHORD_TIMEOUT_MS = 1500;
const PASTE_SHORTCUTS = new Set([
  "Ctrl+V",
  "Meta+V",
  "Ctrl+Shift+V",
  "Meta+Shift+V",
  "Shift+Insert",
]);

/** Leave typing and local commands to the surface. Only the terminal
 * decides how a forwarded key is encoded for the current pane. */
export function promptEditorKeyAction(
  event: PromptEditorKeyEvent,
  options: PromptKeyOptions,
  chord = false,
): PromptEditorKeyAction | null {
  if (options.composing || event.isComposing || event.keyCode === 229)
    return null;
  const {
    bindings,
    enterSends,
    selection,
    working,
    hasSelection,
    multipleCursors,
    searchOpen,
  } = options;
  const empty = options.empty && !options.uploadPending;
  const shortcut = shortcutFromEvent(event);
  if (shortcut && PASTE_SHORTCUTS.has(shortcut)) return null;
  if (!empty && shortcut && bindings["composer.send"].includes(shortcut))
    return { type: "send" };
  if (event.key === "Enter" && !event.ctrlKey && !event.metaKey) {
    if (event.shiftKey || event.altKey) return { type: "newline" };
    if (!empty) return enterSends ? { type: "send" } : null;
  }
  const escape =
    event.key === "Escape" &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey;
  // The agent would enter it in its own box, which the editor then yields to.
  if (
    empty &&
    options.suggestion &&
    !selection &&
    (shortcut === "Tab" || shortcut === "ArrowRight")
  )
    return { type: "suggestion" };
  if (escape && (hasSelection || multipleCursors || searchOpen)) return null;
  if (!empty) {
    if (shortcut === "Ctrl+S") return { type: "consume" };
    if (!escape && !(working && !hasSelection && shortcut === "Ctrl+C"))
      return null;
  } else if (shortcut) {
    if (bindings["terminal.pageUp"].includes(shortcut))
      return { type: "page", direction: "up" };
    if (bindings["terminal.pageDown"].includes(shortcut))
      return { type: "page", direction: "down" };
  }
  if (
    shortcut &&
    SHORTCUT_IDS.some((id) => {
      // Line end is the pane's own key, not a Thyra command.
      if (empty && shortcut === "Ctrl+E" && id === "terminal.lineEnd")
        return false;
      // Ctrl+Enter doubles as Send. Without a draft the pane gets it.
      if (
        shortcut === "Ctrl+Enter" &&
        (id === "composer.send" || id === "terminal.ctrlEnter")
      )
        return false;
      return bindings[id].includes(shortcut);
    })
  )
    return shortcut === "Ctrl+S" ? { type: "consume" } : null;
  const context =
    options.context ?? terminalKeyContext(detectShortcutPlatform() === "mac");
  if (browserKeepsKey(event, context.apple)) return null;
  const key = terminalKeyFromEvent(event, context);
  if (!key) return null;
  if (key.text !== undefined) {
    // Composing Option and AltGr produce text even with modifiers down.
    if (event.altKey || event.ctrlKey || event.metaKey) return null;
    if (!chord && !(selection && /^[0-9yYnN]$/.test(key.text))) return null;
  }
  return { type: "forward", key };
}

/** One prefix and set of held keys per editor, across React renders. */
export function createPromptEditorKeys() {
  const presses = createTerminalKeyPresses();
  let chordUntil = 0;
  return {
    keyDown(event: KeyboardEvent, options: PromptKeyOptions) {
      if (event.defaultPrevented) return null;
      const chord =
        event.timeStamp < chordUntil ||
        (event.repeat && presses.has(event.code));
      const action = promptEditorKeyAction(event, options, chord);
      if (!["Control", "Shift", "Alt", "Meta", "AltGraph"].includes(event.key))
        chordUntil = 0;
      if (action?.type === "forward") {
        const { key } = action;
        presses.press(event, key);
        if (key.key === "Char" && key.char === "x" && key.mods === KEY_CTRL)
          chordUntil = event.timeStamp + CHORD_TIMEOUT_MS;
      }
      if (action?.type === "consume") {
        event.preventDefault();
        event.stopPropagation();
      }
      return action;
    },
    keyUp: presses.release,
    reset() {
      chordUntil = 0;
      presses.clear();
    },
  };
}
