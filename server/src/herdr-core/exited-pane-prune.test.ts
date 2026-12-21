// When a pane's program exits, herdr-app removes the pane from the shared
// layout itself. Thyra must not race that write (herdr-app then shows "Layout
// changed elsewhere" and snaps): it cleans the document up only later, and
// only if no other client already did.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { HerdrCoreAdapter } from "./rpc-adapter";
import { findHcBinary, type IsolatedHc, startIsolatedHc } from "./test-hc";
import { removeNodeFromTree } from "./topology";
import { type HcDocGetResult, HERDR_APP_DOC_NAME } from "./types";

const hcBin = findHcBinary();
const PRUNE_DELAY_MS = 600;

describe.skipIf(!hcBin)("exited pane cleanup", () => {
  let hc: IsolatedHc;
  beforeAll(() => {
    hc = startIsolatedHc(hcBin!, "thyra-exited-prune");
  });
  afterAll(() => hc?.dispose());

  async function setup() {
    const adapter = new HerdrCoreAdapter({
      target: { kind: "socket", socketPath: hc.socketPath },
      prunePaneDelayMs: PRUNE_DELAY_MS,
    });
    const events: Array<{ event: string; data: Record<string, unknown> }> = [];
    adapter.on("event", (ev) => events.push(ev));
    const sub = await adapter.subscribe();
    const created = await adapter.call("workspace.create", {
      cwd: hc.root,
      label: "Prune",
      argv: ["/bin/sh", "-c", "sleep 600"],
    });
    const split = await adapter.call("pane.split", {
      pane_id: created.root_pane.pane_id,
      direction: "right",
      argv: ["/bin/sh", "-c", "sleep 1.2"],
    });
    const doomed: string = split.pane.pane_id;
    const read = async () =>
      (await adapter.client.call("doc.get", {
        name: HERDR_APP_DOC_NAME,
      })) as HcDocGetResult;
    const holds = (doc: HcDocGetResult) =>
      JSON.stringify(doc.value).includes(`"${doomed}"`);
    const exited = async () => {
      const end = Date.now() + 8000;
      while (Date.now() < end) {
        if (
          events.some(
            (ev) =>
              (ev.event === "pane.exited" || ev.event === "pane.closed") &&
              ev.data.pane_id === doomed,
          )
        )
          return;
        await Bun.sleep(25);
      }
      throw new Error("pane never exited");
    };
    return {
      adapter,
      doomed,
      read,
      holds,
      exited,
      dispose: () => {
        sub.close();
        adapter.close();
      },
    };
  }

  test("leaves the document to another client during the grace period", async () => {
    const t = await setup();
    try {
      expect(t.holds(await t.read())).toBe(true);
      await t.exited();
      // Not pruned at once: herdr-app gets to do it.
      const before = await t.read();
      expect(t.holds(before)).toBe(true);
      // herdr-app removes the pane in the meantime.
      const value = structuredClone(before.value) as {
        spaces: Array<{ tabs: Array<{ root: unknown }> }>;
      };
      for (const space of value.spaces)
        for (const tab of space.tabs) {
          const res = removeNodeFromTree(tab.root as never, t.doomed);
          if (res.removed && res.root) tab.root = res.root;
        }
      const written = (await t.adapter.client.call("doc.set", {
        name: HERDR_APP_DOC_NAME,
        version: before.version,
        value,
      })) as { version: number };
      await Bun.sleep(PRUNE_DELAY_MS + 500);
      const after = await t.read();
      expect(t.holds(after)).toBe(false);
      expect(after.version).toBe(written.version);
    } finally {
      t.dispose();
    }
  }, 20_000);

  test("cleans up itself when no other client does", async () => {
    const t = await setup();
    try {
      await t.exited();
      expect(t.holds(await t.read())).toBe(true);
      const end = Date.now() + PRUNE_DELAY_MS + 3000;
      while (Date.now() < end && t.holds(await t.read())) await Bun.sleep(50);
      expect(t.holds(await t.read())).toBe(false);
    } finally {
      t.dispose();
    }
  }, 20_000);
});
