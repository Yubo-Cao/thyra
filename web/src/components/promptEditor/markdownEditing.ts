import { isolateHistory } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import { insertNewlineContinueMarkupCommand } from "@codemirror/lang-markdown";
import {
  EditorSelection,
  type EditorState,
  type StateCommand,
} from "@codemirror/state";

const continueMarkup = insertNewlineContinueMarkupCommand({
  nonTightLists: false,
});

/** Leave an empty quote on the first blank line, just like an empty item. */
export const markdownNewline: StateCommand = (target) => {
  const { state, dispatch } = target;
  const main = state.selection.main;
  if (main.empty && state.selection.ranges.length === 1) {
    const line = state.doc.lineAt(main.head);
    const mark = />\s*$/.exec(line.text);
    if (
      mark &&
      line.to === main.head &&
      /^[\s>]*$/.test(line.text) &&
      syntaxTree(state).resolveInner(line.from + mark.index, 1).name ===
        "QuoteMark"
    ) {
      dispatch(
        state.update({
          changes: { from: line.from + mark.index, to: line.to },
          userEvent: "input",
          scrollIntoView: true,
        }),
      );
      return true;
    }
  }
  return continueMarkup(target);
};

const formats: Record<string, string> = { b: "**", i: "*", e: "`", k: "[" };
const pairs: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "<": ">",
  "*": "*",
  "`": "`",
};

export function wrapMarkdown(state: EditorState, event: KeyboardEvent) {
  if (
    !state.doc.length ||
    state.readOnly ||
    event.altKey ||
    event.isComposing ||
    event.keyCode === 229
  )
    return null;
  const chord = event.ctrlKey || event.metaKey;
  const left = chord ? formats[event.key.toLowerCase()] : event.key;
  if (
    !left ||
    (chord
      ? event.shiftKey
      : !pairs[left] || state.selection.ranges.some((r) => r.empty))
  )
    return null;
  const link = chord && left === "[";
  const right = link ? "]()" : (pairs[left] ?? left);
  const changes = state.changeByRange((range) => {
    const text = state.sliceDoc(range.from, range.to);
    const insert = left + text + right;
    return {
      changes: { from: range.from, to: range.to, insert },
      range:
        link && !range.empty
          ? EditorSelection.cursor(range.from + insert.length - 1)
          : EditorSelection.range(
              range.anchor + left.length,
              range.head + left.length,
            ),
    };
  });
  return state.update(changes, {
    userEvent: "input",
    annotations: isolateHistory.of("full"),
    scrollIntoView: true,
  });
}
