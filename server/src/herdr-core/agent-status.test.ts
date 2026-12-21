import { describe, expect, test } from "bun:test";
import { agentStatusFromTerminal, aggregateAgentStatus } from "./topology";
import type { HcTerminal } from "./types";

const terminal = (status: HcTerminal["status"]): HcTerminal =>
  ({
    address: "t1",
    argv: [],
    cols: 80,
    rows: 24,
    created_ms: 0,
    cwd: "/",
    labels: {},
    state: "live",
    status,
    title: "",
  }) as HcTerminal;

describe("agent status projection", () => {
  test("a turn that ended with background work left is background, not working", () => {
    for (const msg of [
      "3 shells still running",
      "1 shell still running",
      "2 agents still running",
      "1 shell, 2 agents still running.",
    ]) {
      expect(
        agentStatusFromTerminal(
          terminal({ state: "working", app: "claude-code", msg }),
        ),
      ).toBe("background");
    }
  });

  test("a turn in progress stays working", () => {
    for (const msg of [
      undefined,
      "",
      "Comparing status records of actively working agents",
      "Checking which jobs are still running",
    ]) {
      expect(
        agentStatusFromTerminal(
          terminal({ state: "working", app: "claude-code", msg }),
        ),
      ).toBe("working");
    }
  });

  test("only a working report becomes background", () => {
    expect(
      agentStatusFromTerminal(
        terminal({ state: "done", msg: "3 shells still running" }),
      ),
    ).toBe("done");
    expect(agentStatusFromTerminal(terminal(null))).toBe("idle");
  });

  test("background ranks below working and above done", () => {
    expect(aggregateAgentStatus(["done", "background"])).toBe("background");
    expect(aggregateAgentStatus(["background", "working"])).toBe("working");
    expect(aggregateAgentStatus(["background", "blocked"])).toBe("blocked");
  });
});
