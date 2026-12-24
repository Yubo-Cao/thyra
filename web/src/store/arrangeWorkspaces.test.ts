import { expect, test } from "bun:test";
import { bridge } from "../api";
import type { Workspace } from "../types";
import { __storeTesting, store } from "./index";

const workspaces: Workspace[] = ["a", "b"].map((id, index) => ({
  workspace_id: id,
  number: index + 1,
  label: id,
  focused: false,
  pane_count: 1,
  tab_count: 1,
  agent_status: "idle",
  ...(id === "a" ? { group: "R" } : {}),
}));
const nestB = {
  workspaces: [{ workspace_id: "b", group: "R", parent: "a" }],
};

/** Nest b in a; reports what was sent and shown while the server decides. */
async function arrange(nesting: boolean, answer: () => Promise<unknown>) {
  const originalConnection = bridge.connection;
  const previous = store.get();
  const sent: unknown[] = [];
  let shown: Workspace[] = [];
  bridge.connection = ((connectionId: string) => ({
    connectionId,
    generation: 1,
    isCurrent: () => true,
    call: (_method: string, params: unknown) => {
      sent.push(params);
      shown = store.get().workspaces;
      return answer();
    },
  })) as unknown as typeof bridge.connection;
  try {
    // Not "connected": the refresh that follows stays out of the way.
    __storeTesting.replaceState({
      ...previous,
      status: "disconnected",
      connectionPaused: false,
      error: null,
      nesting,
      workspaces,
    });
    await store.arrangeWorkspaces(nestB);
    return { sent, shown, after: store.get() };
  } finally {
    bridge.connection = originalConnection;
    __storeTesting.replaceState(previous);
  }
}

test("a nested workspace shows in its parent's folder before the reply", async () => {
  const { sent, shown } = await arrange(true, async () => ({ type: "ok" }));
  expect(sent).toEqual([nestB]);
  expect(shown[1]).toMatchObject({ group: "R", parent: "a" });
});

test("a refused arrangement is taken back", async () => {
  const { after } = await arrange(true, async () => {
    throw new Error("workspace not found: a");
  });
  expect(after.workspaces).toBe(workspaces);
  expect(after.error).toBe("workspace not found: a");
});

test("a server without nesting gets folders only and answers first", async () => {
  const { sent, shown } = await arrange(false, async () => ({ type: "ok" }));
  expect(sent).toEqual([{ workspaces: [{ workspace_id: "b", group: "R" }] }]);
  expect(shown).toBe(workspaces);
});
