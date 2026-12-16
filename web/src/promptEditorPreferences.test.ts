import { expect, test } from "bun:test";
import { promptEditorOpen } from "./promptEditorPreferences";

test("agent editing is opt-in and the pane toggle takes precedence", () => {
  const off = { enabled: false, panes: { p2: true } };
  const on = { enabled: true, panes: { p2: false } };
  expect(promptEditorOpen(off, "p1", true)).toBe(false);
  expect(promptEditorOpen(off, "p2", true)).toBe(true);
  expect(promptEditorOpen(on, "p1", true)).toBe(true);
  expect(promptEditorOpen(on, "p2", true)).toBe(false);
  expect(promptEditorOpen(off, "p2", false)).toBe(false);
  expect(promptEditorOpen(on, "p1", false)).toBe(false);
});
