import { expect, test } from "bun:test";
import type {
  DraftSetParams,
  PromptDraft,
  BridgeHello,
  Pane,
} from "../../shared/protocol/generated";
import type { ProtocolClient, ConnectionClient } from "./api";
import type { ThyraStorage } from "./browserStorage";
import { DraftSync, type DraftContent } from "./draftSync";
import { draftPrefix, routeComposerDrafts } from "./composerPersistence";
import {
  agentComposerDraftKey,
  terminalComposerDraftKey,
} from "./terminalComposer";

const target = {
  pane_id: "p",
  terminal_id: "t",
  terminal_created_ms: 475,
  kind: "terminal",
} as const;
const content = (text: string): DraftContent => ({ text, images: [] });
const initial: PromptDraft = {
  ...target,
  ...content(""),
  revision: 0,
  updated_at: 0,
};

function tab(id: string) {
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => !!map.set(key, value),
    removeItem: (key: string) => map.delete(key),
  } as ThyraStorage;
  const view = { ...content("") };
  const reload = () =>
    new DraftSync(
      "key",
      id,
      ({ text, images }) => Object.assign(view, { text, images }),
      storage,
    );
  return { view, map, reload, sync: reload() };
}

function bridge(...tabs: DraftSync[]) {
  let current = initial;
  const writes: DraftSetParams[] = [];
  const client = {
    call: async (method: string, params: DraftSetParams) => {
      if (method === "draft.set") {
        writes.push(params);
        const { client_id, ...body } = params;
        current = {
          ...body,
          revision: current.revision + 1,
          updated_at: Date.now(),
        };
        for (const sync of tabs) sync.receive({ ...current, client_id });
      }
      return current;
    },
  } as ProtocolClient;
  return { writes, client };
}

test("idle tabs mirror text, uploaded images and clears without echoing", async () => {
  const a = tab("a"),
    b = tab("b");
  const { client, writes } = bridge(a.sync, b.sync);
  await a.sync.connect(client, target);
  await b.sync.connect(client, target);
  const image = {
    text: "see [Image #3]",
    images: [{ ref: 3, path: "/tmp/3.png" }],
  };
  a.sync.edit(image);
  await a.sync.flush();
  expect(b.view).toEqual(image);
  b.sync.receive({ ...initial, client_id: "old" });
  await b.sync.flush();
  expect(writes).toHaveLength(1);
  const reload = b.reload();
  await reload.connect(null, target);
  expect(b.view).toEqual(image);
  a.sync.edit(content(""));
  await a.sync.flush();
  expect(b.view.text).toBe("");
  expect(b.map.size).toBe(0);
  expect(a.map.size).toBe(0);
});

test("local typing and active composition take precedence over a remote push", async () => {
  const a = tab("a"),
    b = tab("b");
  const { client, writes } = bridge(a.sync, b.sync);
  await a.sync.connect(client, target);
  await b.sync.connect(client, target);
  b.sync.edit(content("editing"));
  a.sync.edit(content("other"));
  await a.sync.flush();
  expect(b.view.text).not.toBe("other");
  await b.sync.flush();
  expect(a.view.text).toBe("editing");
  b.sync.composition(true);
  a.sync.edit(content("another"));
  await a.sync.flush();
  b.sync.edit(content("committed"));
  await b.sync.flush();
  expect(writes).toHaveLength(3);
  b.sync.composition(false);
  await b.sync.flush();
  expect(a.view.text).toBe("committed");
});

test("reconnect retries offline edits and ignores a previous lease's late read", async () => {
  const a = tab("a");
  const { client, writes } = bridge();
  const late = Promise.withResolvers<PromptDraft>();
  const stale = a.sync.connect(
    { call: () => late.promise } as ProtocolClient,
    target,
  );
  a.sync.disconnect();
  a.sync.edit(content("offline"));
  await a.sync.connect(client, target);
  late.resolve({ ...initial, text: "stale", revision: 9 });
  await stale;
  expect(writes.map((w) => w.text)).toEqual(["offline"]);
  expect(a.view.text).not.toBe("stale");
});

test("a refresh before debounce keeps the newer session copy, but a newer server clear wins", async () => {
  const a = tab("a");
  const { client, writes } = bridge();
  a.sync.edit(content("immediate"));
  a.sync.disconnect();
  await a.reload().connect(client, target);
  expect(a.view.text).toBe("immediate");
  expect(writes).toHaveLength(1);
  a.map.set(
    draftPrefix + "key",
    JSON.stringify({
      ...initial,
      text: "old",
      dirty: true,
      updated_at: Date.now() - 1000,
    }),
  );
  await a.reload().connect(
    {
      call: async () => ({ ...initial, revision: 2, updated_at: Date.now() }),
    } as ProtocolClient,
    target,
  );
  expect(a.view.text).toBe("");
  expect(a.map.size).toBe(0);
});

test("stable keys omit the generation, separate kinds and change on address reuse; legacy is local", () => {
  const hello = {
    principal: { kind: "local" },
    capabilities: { prompt_drafts: true },
  } as BridgeHello;
  const select = (generation: number, created: number, server = hello) => {
    routeComposerDrafts(
      server,
      {
        generation,
        connectionId: "c",
        isCurrent: () => true,
      } as ConnectionClient,
      0,
      [
        {
          pane_id: "p",
          terminal_id: "t",
          terminal_created_ms: created,
          workspace_id: "w",
          tab_id: "tab",
          focused: true,
          agent_status: "idle",
          revision: 1,
        } satisfies Pane,
      ],
      false,
    );
    return terminalComposerDraftKey("c", generation, "p");
  };
  const first = select(1, 40);
  expect(select(2, 40)).toBe(first);
  expect(agentComposerDraftKey("c", "p")).not.toBe(first);
  expect(select(2, 41)).not.toBe(first);
  expect(select(3, 40, { ...hello, capabilities: {} })).not.toBe(first);
});

test("a missing read that arrives after a newer push cannot erase it", async () => {
  const a = tab("a");
  const late = Promise.withResolvers<PromptDraft>();
  const opening = a.sync.connect(
    { call: () => late.promise } as ProtocolClient,
    target,
  );
  a.sync.receive({
    ...initial,
    revision: 1,
    text: "just saved",
    client_id: "b",
  });
  late.resolve(initial);
  await opening;
  expect(a.view.text).toBe("just saved");
});
