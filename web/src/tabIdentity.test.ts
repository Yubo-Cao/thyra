import { describe, expect, test } from "bun:test";
import {
  mostUrgentAgentStatus,
  tabName,
  terminalLocation,
  tabNameBeside,
  terminalTitle,
} from "./tabIdentity";

describe("tab identity", () => {
  test("names a tab by its label, or by number when Herdr numbered it", () => {
    expect(tabName({ label: "review", number: 2 })).toBe("review");
    expect(tabName({ label: "2", number: 2 })).toBe("Tab 2");
    expect(tabName({ label: "", number: 3 })).toBe("Tab 3");
    // Automatic labels follow the tab's place after others close.
    expect(tabName({ label: "Tab 3", number: 2 })).toBe("Tab 2");
    expect(tabName(undefined)).toBe("");
  });

  test("names a terminal by its label, its program's title, folder, then agent", () => {
    const base = { agent: "claude", cwd: "/home/me/thyra" };
    expect(terminalTitle({ ...base, label: " ship it " })).toBe("ship it");
    expect(
      terminalTitle({ ...base, terminal_title_stripped: "Refactor sidebar" }),
    ).toBe("Refactor sidebar");
    expect(terminalTitle(base)).toBe("thyra");
    expect(terminalTitle({ agent: "codex" })).toBe("codex");
    expect(terminalTitle({})).toBe("Terminal");
  });

  test("a tab's own name beats the folder of the one terminal in it", () => {
    const pane = { cwd: "/home/me/exponent-network" };
    const tab = { label: "exponent derivation" };
    expect(terminalTitle(pane, tab)).toBe("exponent derivation");
    expect(terminalTitle(pane, { label: "Tab 3" })).toBe("exponent-network");
    expect(
      terminalTitle({ ...pane, terminal_title_stripped: "Fit the loop" }, tab),
    ).toBe("Fit the loop");
  });

  test("a tab's name stands beside its session's only when it says more", () => {
    const beside = (title: string, label: string) =>
      tabNameBeside(title, { label });
    expect(beside("ptno-supervisor", "supervisor")).toBe("");
    expect(beside("ptno-solps-eirene-gpu", "SOLPS EIRENE GPU")).toBe("");
    expect(beside("oconnet-followup", "O-ConNet follow-up")).toBe("");
    expect(beside("修折行", "修折行问题")).toBe("");
    expect(beside("lean-prover-paper", "Lean feedback paper")).toBe(
      "Lean feedback paper",
    );
    // Automatic names are no news.
    for (const label of ["main", "Tab 2", "2", ""])
      expect(beside("research", label)).toBe("");
  });

  test("skips titles that are only a prompt, a path, or the agent's name", () => {
    const base = { agent: "codex", cwd: "/home/me/api" };
    for (const title of ["me@host: ~/api", "~/api", "/srv/api", "Codex"]) {
      expect(terminalTitle({ ...base, terminal_title_stripped: title })).toBe(
        "api",
      );
    }
    expect(
      terminalTitle({
        foreground_cwd: "C:\\work\\site",
        terminal_title_stripped: "C:\\work\\site",
      }),
    ).toBe("site");
  });

  test("places a terminal as workspace / tab", () => {
    expect(
      terminalLocation("thyra", {
        tab_id: "t1",
        workspace_id: "w1",
        number: 1,
        label: "review",
        focused: false,
        pane_count: 2,
        agent_status: "idle",
      }),
    ).toBe("thyra / review");
    expect(terminalLocation("thyra")).toBe("thyra");
  });

  test("picks the status that most needs a look", () => {
    const of = (...statuses: string[]) =>
      mostUrgentAgentStatus(statuses.map((agent_status) => ({ agent_status })));
    expect(of("idle", "working", "done")).toBe("done");
    expect(of("working", "blocked", "error")).toBe("blocked");
    expect(of("working", "error")).toBe("error");
    expect(of("idle")).toBe("idle");
    expect(of()).toBeUndefined();
  });
});
