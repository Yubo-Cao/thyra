import { describe, expect, test } from "bun:test";
import type { Tab } from "./types";
import { workspaceTreeEntries } from "./workspaceTreeSessions";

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

/** Entries as "tab:<id>:<count>" and "  <pane>" / "<pane>" lines. */
function outline(entries: ReturnType<typeof workspaceTreeEntries>) {
  return entries.map((entry) =>
    entry.kind === "tab"
      ? `tab:${entry.tab.tab_id}:${entry.sessionCount}`
      : `${entry.underHeading ? "  " : ""}${entry.pane.pane_id}`,
  );
}

describe("workspace tree sessions", () => {
  test("only a split tab has a heading; others share their terminal's row", () => {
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
      "claude",
      "codex",
      "tab:pick:2",
      "  left",
      "  right",
    ]);
  });
});
