import { describe, expect, test } from "bun:test";
import {
  activePaneIdForSnapshot,
  jumpTarget,
  paneCanClose,
  recentTabJumpEntries,
  tabJumpSearchEntries,
} from "./paneJump";
import type { Pane, Tab, Workspace } from "./types";

function workspace(workspaceId: string, label: string, number = 1): Workspace {
  return {
    workspace_id: workspaceId,
    number,
    label,
    focused: false,
    pane_count: 1,
    tab_count: 1,
    agent_status: "unknown",
  };
}

function tab(tabId: string, workspaceId: string, number = 1, label = ""): Tab {
  return {
    tab_id: tabId,
    workspace_id: workspaceId,
    number,
    label: label || String(number),
    focused: false,
    pane_count: 1,
    agent_status: "unknown",
  };
}

function pane(
  paneId: string,
  workspaceId: string,
  tabId: string,
  agent?: string,
  extra: Partial<Pane> = {},
): Pane {
  return {
    pane_id: paneId,
    terminal_id: `terminal-${paneId}`,
    workspace_id: workspaceId,
    tab_id: tabId,
    focused: false,
    cwd: `/repos/${workspaceId}`,
    agent,
    agent_status: agent ? "working" : "unknown",
    revision: 1,
    ...extra,
  };
}

const unit = { x: 0, y: 0, width: 1, height: 1 };

describe("active terminal", () => {
  test("falls back from a stale selection to the layout-focused terminal", () => {
    const layout = {
      focused_pane_id: "mobile-active",
      panes: [{ pane_id: "mobile-active", focused: true, rect: unit }],
    };

    expect(activePaneIdForSnapshot({ selectedPaneId: "stale", layout })).toBe(
      "mobile-active",
    );
    expect(
      activePaneIdForSnapshot({ selectedPaneId: "mobile-active", layout }),
    ).toBe("mobile-active");
  });

  test("only allows inline close when a split has a sibling in its tab", () => {
    const panes = [
      pane("p1", "w1", "t1"),
      pane("p2", "w1", "t1"),
      pane("p3", "w1", "t2"),
    ];

    expect(paneCanClose(panes, "p1")).toBe(true);
    expect(paneCanClose(panes, "p2")).toBe(true);
    expect(paneCanClose(panes, "p3")).toBe(false);
    expect(paneCanClose(panes, "missing")).toBe(false);
  });
});

describe("recent tab switcher", () => {
  test("lists a tab once with its agents, named by tab and workspace", () => {
    const entries = recentTabJumpEntries(
      {
        layout: { panes: [{ pane_id: "p1", focused: true, rect: unit }] },
        panes: [
          pane("p1", "w1", "t1", "codex"),
          pane("p2", "w1", "t1", undefined, { cwd: "/repos/w1/docs" }),
        ],
        recentPaneIds: ["p2", "p1"],
        tabs: [tab("t1", "w1", 1, "review")],
        workspaces: [workspace("w1", "example-repo")],
      },
      "p1",
    );

    expect(entries).toEqual([
      {
        key: "tab:t1",
        kind: "tab",
        tabId: "t1",
        title: "review",
        workspaceLabel: "example-repo",
        tabLabel: "review",
        // The terminal last visited in the tab speaks for it.
        cwd: "/repos/w1/docs",
        agents: [{ paneId: "p1", agent: "codex", status: "working" }],
        agentStatus: "working",
        splitCount: 2,
        current: true,
        search: expect.any(String),
      },
    ]);
  });

  test("keeps recent order, then the shown tab, and never lists agents", () => {
    const entries = recentTabJumpEntries({
      layout: {
        panes: [
          { pane_id: "p1", focused: false, rect: unit },
          { pane_id: "p3", focused: true, rect: unit },
        ],
      },
      panes: [
        pane("p1", "w1", "t1"),
        pane("p2", "w2", "t2", "claude"),
        pane("p3", "w1", "t1", "codex"),
      ],
      recentPaneIds: ["p2", "p2"],
      tabs: [tab("t1", "w1"), tab("t2", "w2")],
      workspaces: [workspace("w1", "one"), workspace("w2", "two")],
    });

    expect(entries.map((entry) => entry.key)).toEqual(["tab:t2", "tab:t1"]);
    expect(entries[0].title).toBe("Tab 1");
    expect(entries[0].workspaceLabel).toBe("two");
    expect(entries[1].agentStatus).toBe("working");
  });

  test("omits agent state for a tab of plain terminals", () => {
    const [entry] = recentTabJumpEntries({
      panes: [pane("p1", "w1", "t1")],
      recentPaneIds: ["p1"],
      tabs: [tab("t1", "w1")],
      workspaces: [workspace("w1", "one")],
    });

    expect(entry.agents).toEqual([]);
    expect(entry.agentStatus).toBeUndefined();
  });

  test("goes to a tab, or to an agent's own terminal, but not to where it is", () => {
    const entries = tabJumpSearchEntries(
      {
        panes: [
          pane("p1", "w1", "t1", "codex"),
          pane("p2", "w1", "t1"),
          pane("p3", "w1", "t2"),
        ],
        recentPaneIds: ["p1", "p3"],
        tabs: [tab("t1", "w1", 1), tab("t2", "w1", 2)],
        workspaces: [workspace("w1", "one")],
      },
      "",
      "p1",
    );

    expect(entries.map((entry) => entry.key)).toEqual([
      "tab:t1",
      "agent:p1",
      "tab:t2",
    ]);
    expect(jumpTarget(entries, 0)).toBeNull();
    expect(jumpTarget(entries, 1)).toBeNull();
    expect(jumpTarget(entries, 2)).toEqual({ tabId: "t2" });
    expect(jumpTarget(entries, 3)).toBeNull();
    const elsewhere = tabJumpSearchEntries(
      {
        panes: [pane("p1", "w1", "t1", "codex"), pane("p2", "w1", "t1")],
        recentPaneIds: [],
        tabs: [tab("t1", "w1")],
        workspaces: [workspace("w1", "one")],
      },
      "",
      "p2",
    );
    expect(jumpTarget(elsewhere, 1)).toEqual({ tabId: "t1", paneId: "p1" });
  });
});

describe("tab and agent search", () => {
  const snapshot = {
    layout: { panes: [{ pane_id: "p1", focused: true, rect: unit }] },
    panes: [
      pane("p1", "w1", "t1"),
      pane("p2", "w2", "t2", "codex", {
        terminal_title_stripped: "Fix login flow",
      }),
      pane("p3", "w2", "t2", "claude", { agent_status: "blocked" }),
      pane("p4", "w3", "t3"),
    ],
    recentPaneIds: ["p1"],
    tabs: [
      tab("t1", "w1"),
      tab("t2", "w2", 1, "review"),
      tab("t3", "w3", 1, "logs"),
    ],
    workspaces: [
      workspace("w1", "thyra", 1),
      workspace("w2", "herdr-docs", 2),
      workspace("w3", "thyra-site", 3),
    ],
  };
  const keys = (query: string) =>
    tabJumpSearchEntries(snapshot, query, "p1").map((entry) => entry.key);

  test("reaches every tab, and the agents of split tabs, after the recent ones", () => {
    expect(
      recentTabJumpEntries(snapshot, "p1").map((entry) => entry.key),
    ).toEqual(["tab:t1"]);
    expect(keys("")).toEqual([
      "tab:t1",
      "tab:t2",
      "agent:p2",
      "agent:p3",
      "tab:t3",
    ]);
  });

  test("names an agent by its title and places it in its tab", () => {
    const agent = tabJumpSearchEntries(snapshot, "", "p1").find(
      (entry) => entry.key === "agent:p2",
    );
    expect(agent).toMatchObject({
      kind: "agent",
      tabId: "t2",
      paneId: "p2",
      title: "Fix login flow",
      workspaceLabel: "herdr-docs",
      tabLabel: "review",
      agentStatus: "working",
      current: false,
    });
    const split = tabJumpSearchEntries(snapshot, "", "p1").find(
      (entry) => entry.key === "tab:t2",
    );
    // A tab reports the status that most needs a look.
    expect(split?.agentStatus).toBe("blocked");
  });

  test("matches workspace, tab, directory, agent and title case-insensitively", () => {
    expect(keys("HERDR")).toEqual(["tab:t2", "agent:p2", "agent:p3"]);
    expect(keys("codex")).toEqual(["tab:t2", "agent:p2"]);
    expect(keys("login")).toEqual(["tab:t2", "agent:p2"]);
    expect(keys("logs")).toEqual(["tab:t3"]);
    expect(keys("/repos/w3")).toEqual(["tab:t3"]);
    expect(keys("thyra")).toEqual(["tab:t1", "tab:t3"]);
    expect(keys("nothing here")).toEqual([]);
  });

  test("requires every token but ignores their order", () => {
    expect(keys("blocked claude")).toEqual(["tab:t2", "agent:p3"]);
    expect(keys("codex thyra")).toEqual([]);
    expect(keys("  review   herdr  ")).toEqual([
      "tab:t2",
      "agent:p2",
      "agent:p3",
    ]);
  });

  test("keeps the recent order ahead of the remaining tabs", () => {
    const entries = tabJumpSearchEntries(
      { ...snapshot, recentPaneIds: ["p4", "p3"] },
      "",
      "p4",
    );

    expect(entries.map((entry) => entry.key)).toEqual([
      "tab:t3",
      "tab:t2",
      "agent:p2",
      "agent:p3",
      "tab:t1",
    ]);
    expect(entries[0].current).toBe(true);
    expect(entries[1].current).toBe(false);
  });
});
