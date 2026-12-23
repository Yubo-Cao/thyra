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

/** Entries as "tab:<id>:<count>" and "  <pane>" / "<pane> (<tab>)" lines. */
function outline(entries: ReturnType<typeof workspaceTreeEntries>) {
  return entries.map((entry) =>
    entry.kind === "tab"
      ? `tab:${entry.tab.tab_id}:${entry.sessionCount}`
      : `${entry.underHeading ? "  " : ""}${entry.pane.pane_id}${entry.namesTab ? ` (${entry.tab.label})` : ""}`,
  );
}

describe("workspace tree sessions", () => {
  test("a split tab has a heading; others are named in their terminal's row", () => {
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
      "claude (vpn)",
      "codex (Tab 2)",
      "tab:pick:2",
      "  left",
      "  right",
    ]);
  });

  test("a workspace's only tab is named once someone names it", () => {
    const only = (label: string) =>
      outline(
        workspaceTreeEntries(
          [tab("t1", label, 1)],
          new Map([["t1", panes("p1")]]),
        ),
      );
    expect(only("Tab 1")).toEqual(["p1"]);
    expect(only("vpn")).toEqual(["p1 (vpn)"]);
  });
});
