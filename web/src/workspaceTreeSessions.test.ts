import { describe, expect, test } from "bun:test";
import type { Tab } from "./types";
import {
  tabHasHeading,
  tabSessionCountShown,
  workspaceTreeEntries,
} from "./workspaceTreeSessions";

const tab = (tab_id: string, label: string, number: number): Tab => ({
  tab_id,
  workspace_id: "w1",
  number,
  label,
  focused: false,
  pane_count: 1,
  agent_status: "idle",
});

const panes = (...ids: string[]) => ids.map((pane_id) => ({ pane_id }));

/** Entries as "tab:<id>[:count]" and "  <pane>" / "<pane>" lines. */
function outline(entries: ReturnType<typeof workspaceTreeEntries>) {
  return entries.map((entry) =>
    entry.kind === "tab"
      ? `tab:${entry.tab.tab_id}${
          tabSessionCountShown(entry.sessionCount)
            ? `:${entry.sessionCount}`
            : ""
        }`
      : `${entry.underHeading ? "  " : ""}${entry.pane.pane_id}`,
  );
}

describe("workspace tree sessions", () => {
  test("a lone unnamed single-terminal tab puts its session under the workspace", () => {
    const tabs = [tab("t1", "Tab 1", 1)];
    expect(
      outline(workspaceTreeEntries(tabs, new Map([["t1", panes("p1")]]))),
    ).toEqual(["p1"]);
    // herdr-app names unnamed tabs by number; Thyra's projection says "Tab N".
    expect(tabHasHeading({ label: "1" }, 1, 1)).toBe(false);
    expect(tabHasHeading({ label: "Tab 1" }, 1, 1)).toBe(false);
  });

  test("a named, split, or sibling tab gets a heading; only splits get a count", () => {
    const tabs = [
      tab("vpn", "vpn", 1),
      tab("t2", "Tab 2", 2),
      tab("pick", "选课", 3),
      tab("empty", "empty", 4),
    ];
    const byTab = new Map([
      ["vpn", panes("claude")],
      ["t2", panes("codex")],
      ["pick", panes("left", "right")],
    ]);
    expect(outline(workspaceTreeEntries(tabs, byTab))).toEqual([
      "tab:vpn",
      "  claude",
      "tab:t2",
      "  codex",
      "tab:pick:2",
      "  left",
      "  right",
    ]);
    // Alone in its workspace, a named tab still shows its name, and a split
    // tab its count.
    expect(tabHasHeading({ label: "vpn" }, 1, 1)).toBe(true);
    expect(
      outline(
        workspaceTreeEntries(
          [tab("t1", "Tab 1", 1)],
          new Map([["t1", panes("a", "b")]]),
        ),
      ),
    ).toEqual(["tab:t1:2", "  a", "  b"]);
  });
});
