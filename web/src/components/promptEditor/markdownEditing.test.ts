import { expect, test } from "bun:test";
import { EditorState, EditorSelection } from "@codemirror/state";
import { livePreview } from "./livePreview";
import { markdownNewline, wrapMarkdown } from "./markdownEditing";

test("continue lists and quotes and exit an empty item", () => {
  for (const [source, next] of [
    ["1. one", "1. one\n2. "],
    ["- first\n- ", "- first\n"],
    ["> hello", "> hello\n> "],
    ["> hello\n> ", "> hello\n"],
    ["- [x] done", "- [x] done\n- [ ] "],
  ]) {
    let state = EditorState.create({
      doc: source,
      selection: { anchor: source.length },
      extensions: livePreview(),
    });
    markdownNewline({
      state,
      dispatch: (tr) => {
        state = tr.state;
      },
    });
    expect(state.doc.toString()).toBe(next);
  }
});
test("formatting wraps the selection in one edit, except while composing", () => {
  const state = EditorState.create({
    doc: "word",
    selection: EditorSelection.single(0, 4),
  });
  for (const [key, result] of Object.entries({
    b: "**word**",
    i: "*word*",
    e: "`word`",
    k: "[word]()",
    "[": "[word]",
    "*": "*word*",
    "`": "`word`",
    "(": "(word)",
  })) {
    const event = { key, ctrlKey: /[bike]/.test(key) } as KeyboardEvent;
    expect(wrapMarkdown(state, event)?.newDoc.toString()).toBe(result);
    expect(
      wrapMarkdown(state, { ...event, isComposing: true } as KeyboardEvent),
    ).toBeNull();
    expect(wrapMarkdown(EditorState.create(), event)).toBeNull();
  }
});
