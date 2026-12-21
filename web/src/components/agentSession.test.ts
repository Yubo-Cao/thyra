import { describe, expect, test } from "bun:test";
import {
  agentStateKind,
  paneHasAgent,
  shouldShowAgentStatusLabel,
  summarizeTabAgents,
} from "./agentSession";

describe("agent session presentation", () => {
  test("treats an agent pane with unknown status as an agent", () => {
    expect(paneHasAgent({ agent: "codex", agent_status: "unknown" })).toBe(
      true,
    );
    expect(paneHasAgent({ agent: "   " })).toBe(false);
    expect(paneHasAgent(null)).toBe(false);
  });

  test("summarizes the focused tab agent and its work state", () => {
    const panes = [
      {
        agent: "pi",
        agent_status: "working",
        focused: false,
        tab_id: "t1",
      },
      {
        agent: "codex",
        agent_status: "idle",
        focused: true,
        tab_id: "t1",
      },
      {
        agent: "PI",
        agent_status: "blocked",
        focused: false,
        tab_id: "t1",
      },
    ];

    expect(summarizeTabAgents(panes, "t1")).toEqual({
      primaryAgent: "codex",
      additionalAgents: 1,
      agents: ["codex", "pi"],
      status: "idle",
    });
    expect(
      summarizeTabAgents(
        panes.map((pane) => ({ ...pane, focused: false })),
        "t1",
      ),
    ).toMatchObject({ primaryAgent: "pi", status: "blocked" });
    expect(summarizeTabAgents(panes, "missing")).toBeNull();
    expect(agentStateKind("WORKING")).toBe("working");
    expect(agentStateKind("stopped")).toBe("unknown");
    expect(agentStateKind("error")).toBe("error");
    expect(shouldShowAgentStatusLabel("error")).toBe(true);
    expect(shouldShowAgentStatusLabel("idle")).toBe(false);
    expect(shouldShowAgentStatusLabel("unknown")).toBe(false);
    expect(shouldShowAgentStatusLabel("working")).toBe(true);
    expect(shouldShowAgentStatusLabel("blocked")).toBe(true);
    expect(shouldShowAgentStatusLabel("done")).toBe(true);
    expect(agentStateKind("background")).toBe("background");
    expect(shouldShowAgentStatusLabel("background")).toBe(true);
  });

  test("background work ranks below working and above idle in a tab", () => {
    const panes = [
      { agent: "claude", agent_status: "idle", focused: false, tab_id: "t1" },
      {
        agent: "claude",
        agent_status: "background",
        focused: false,
        tab_id: "t1",
      },
    ];
    expect(summarizeTabAgents(panes, "t1")?.status).toBe("background");
    expect(
      summarizeTabAgents(
        [...panes, { ...panes[0]!, agent_status: "working" }],
        "t1",
      )?.status,
    ).toBe("working");
  });
});
