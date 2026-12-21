import { describe, expect, test } from "bun:test";
import {
  agentAttentionPriority,
  agentStatusText,
  selectPanesWithoutActivity,
  stablePanesWithoutActivity,
  withAgentActivity,
} from "./agentOrder";
import { mostUrgentAgentStatus } from "./tabIdentity";
import type { Pane } from "./types";

describe("agent attention", () => {
  test("ranks what needs a look first, background work after done", () => {
    const order = [
      "blocked",
      "error",
      "done",
      "background",
      "working",
      "idle",
      "unknown",
    ];
    expect(
      [...order]
        .reverse()
        .sort((a, b) => agentAttentionPriority(a) - agentAttentionPriority(b)),
    ).toEqual(order);
    expect(agentAttentionPriority("BACKGROUND")).toBe(3);
    expect(agentAttentionPriority("new-status")).toBe(order.length - 1);
    expect(
      mostUrgentAgentStatus([
        { agent_status: "working" },
        { agent_status: "background" },
        { agent_status: "idle" },
      ]),
    ).toBe("background");
    expect(agentStatusText("background")).toBe("Background");
    expect(agentStatusText("blocked")).toBe("Needs you");
  });
});

const activityPane = {
  pane_id: "p1",
  terminal_id: "t1",
  workspace_id: "w1",
  tab_id: "tab1",
  focused: false,
  agent: "codex",
  agent_status: "idle",
  revision: 1,
};

describe("Herdr activity metadata", () => {
  test("reconstructs recency from fresh snapshots without mutating pane data", () => {
    const result = { agents: [{ ...activityPane, state_change_seq: 42 }] };
    expect(withAgentActivity([activityPane], result)[0]?.state_change_seq).toBe(
      42,
    );
    expect(
      withAgentActivity([structuredClone(activityPane)], result)[0]
        ?.state_change_seq,
    ).toBe(42);
    expect(activityPane).not.toHaveProperty("state_change_seq");
    expect(
      withAgentActivity([activityPane], {
        agents: [{ ...activityPane, state_change_seq: 0 }],
      })[0]?.state_change_seq,
    ).toBe(0);
  });

  test("preserves completion recency when acknowledging Done races the two snapshots", () => {
    for (const [paneStatus, agentStatus] of [
      ["idle", "done"],
      ["done", "idle"],
    ]) {
      const pane = { ...activityPane, agent_status: paneStatus };
      const result = {
        agents: [{ ...pane, agent_status: agentStatus, state_change_seq: 42 }],
      };
      const merged = withAgentActivity([pane], result)[0]!;
      expect(merged.state_change_seq).toBe(42);
      expect(merged.agent_status).toBe(paneStatus);
    }
  });

  test("does not join activity across terminal, agent, or status changes", () => {
    for (const mismatch of [
      { terminal_id: "replacement" },
      { agent: "claude" },
      { agent_status: "working" },
      { pane_id: "other" },
    ]) {
      const result = {
        agents: [{ ...activityPane, state_change_seq: 42, ...mismatch }],
      };
      expect(withAgentActivity([activityPane], result)[0]).toBe(activityPane);
    }
  });

  test("tolerates missing metadata and rejects invalid sequence numbers", () => {
    for (const result of [
      null,
      {},
      { agents: {} },
      { agents: [null, 42, {}] },
    ]) {
      expect(withAgentActivity([activityPane], result)).toEqual([activityPane]);
    }
    for (const state_change_seq of [
      undefined,
      -1,
      1.5,
      "42",
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(
        withAgentActivity([activityPane], {
          agents: [{ ...activityPane, state_change_seq }],
        }),
      ).toEqual([activityPane]);
    }
  });
});

describe("session activity metadata", () => {
  test("retains timestamps across Done/Idle acknowledgements even without a sequence", () => {
    const merged = withAgentActivity([activityPane], {
      agents: [
        { ...activityPane, agent_status: "done", last_activity_at: 1234 },
      ],
    });
    expect(merged[0]?.last_activity_at).toBe(1234);
    expect(merged[0]?.agent_status).toBe("idle");
    expect(merged[0]).not.toHaveProperty("state_change_seq");
  });

  test("rejects invalid activity values independently of valid sequence values", () => {
    for (const time of [undefined, null, "1234", 0, -1, NaN, Infinity]) {
      const merged = withAgentActivity([activityPane], {
        agents: [
          { ...activityPane, state_change_seq: 42, last_activity_at: time },
        ],
      });
      expect(merged[0]?.state_change_seq).toBe(42);
      expect(merged[0]).not.toHaveProperty("last_activity_at");
    }
  });
});

describe("activity-stable pane selection", () => {
  const pane = (pane_id: string, fields: Partial<Pane> = {}): Pane => ({
    pane_id,
    terminal_id: `term-${pane_id}`,
    workspace_id: "w1",
    tab_id: "w1:t1",
    focused: false,
    agent: "claude",
    agent_status: "idle",
    revision: 1,
    ...fields,
  });

  test("an activity tick keeps every pane and the list itself", () => {
    const first = stablePanesWithoutActivity(
      [pane("p1", { last_activity_at: 10 }), pane("p2")],
      [],
    );
    expect(first.map((entry) => "last_activity_at" in entry)).toEqual([
      false,
      false,
    ]);
    const ticked = stablePanesWithoutActivity(
      [pane("p1", { last_activity_at: 99 }), pane("p2")],
      first,
    );
    expect(ticked).toBe(first);
  });

  test("a real change replaces only the pane that changed", () => {
    const incident = { processes: 1, limit_bytes: 1024 };
    const first = stablePanesWithoutActivity(
      [
        pane("p1"),
        pane("p2", { memory_incident: { ...incident } }),
        pane("p3"),
      ],
      [],
    );
    const next = stablePanesWithoutActivity(
      [
        pane("p1", { last_activity_at: 5 }),
        pane("p2", { memory_incident: { ...incident } }),
        pane("p3", { agent_status: "working" }),
      ],
      first,
    );
    expect(next).not.toBe(first);
    expect(next[0]).toBe(first[0]);
    expect(next[1]).toBe(first[1]);
    expect(next[2]).not.toBe(first[2]);
    expect(next[2]?.agent_status).toBe("working");
  });

  test("added, removed and reordered panes produce a new list", () => {
    const first = stablePanesWithoutActivity([pane("p1"), pane("p2")], []);
    const reordered = stablePanesWithoutActivity(
      [pane("p2"), pane("p1")],
      first,
    );
    expect(reordered).not.toBe(first);
    expect(reordered[0]).toBe(first[1]);
    expect(stablePanesWithoutActivity([pane("p1")], first)).toEqual([
      first[0]!,
    ]);
  });

  test("the store selector is memoized on the panes array", () => {
    const state = { panes: [pane("p1", { last_activity_at: 1 })] };
    const selected = selectPanesWithoutActivity(state);
    expect(selectPanesWithoutActivity(state)).toBe(selected);
    expect(
      selectPanesWithoutActivity({
        panes: [pane("p1", { last_activity_at: 2 })],
      }),
    ).toBe(selected);
    expect(
      selectPanesWithoutActivity({ panes: [pane("p1", { focused: true })] }),
    ).not.toBe(selected);
  });
});
