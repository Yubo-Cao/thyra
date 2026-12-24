import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Pane, Workspace } from "../../../shared/protocol/generated";
import { HerdrCoreAdapter } from "./rpc-adapter";
import { findHcBinary, type IsolatedHc, startIsolatedHc } from "./test-hc";

const hcBin = findHcBinary();

describe.skipIf(!hcBin)("moving a pane in the shared document", () => {
  let hc: IsolatedHc;
  const open: HerdrCoreAdapter[] = [];
  const connect = () => {
    const adapter = new HerdrCoreAdapter({
      target: { kind: "socket", socketPath: hc.socketPath },
    });
    open.push(adapter);
    return adapter;
  };
  beforeAll(() => {
    hc = startIsolatedHc(hcBin!, "thyra-pane-move");
  });
  afterAll(() => {
    for (const adapter of open) adapter.close();
    hc?.dispose();
  });

  test("into a workspace and beside a pane, with its program running", async () => {
    const adapter = connect();
    const argv = ["/bin/sh", "-c", "sleep 600"];
    const create = (label: string) =>
      adapter.call("workspace.create", { cwd: hc.root, label, argv });
    const a = await create("a");
    const b = await create("b");
    const from: string = a.workspace.workspace_id;
    const to: string = b.workspace.workspace_id;
    const first: string = a.root_pane.pane_id;
    const second: string = (
      await adapter.call("pane.split", { target_pane_id: first, argv })
    ).pane.pane_id;
    const pids = async () =>
      Object.fromEntries(
        await Promise.all(
          [first, second].map(async (id) => [
            id,
            (await adapter.call("pane.process_info", { pane_id: id }))
              .process_info.shell_pid,
          ]),
        ),
      );
    const running = await pids();
    const shape = async (from: HerdrCoreAdapter) => {
      const { workspaces } = await from.call("workspace.list", {});
      const { panes } = await from.call("pane.list", {});
      return (workspaces as Workspace[]).map((w) => [
        w.label,
        w.tab_count,
        (panes as Pane[])
          .filter((p) => p.workspace_id === w.workspace_id)
          .map((p) => p.pane_id),
      ]);
    };

    const other = connect();
    const sub = await other.subscribe();
    await shape(other);
    const heard: string[] = [];
    const events: any[] = [];
    other.on("event", (event) => {
      heard.push(event.event);
      events.push(event);
    });
    const until = async (name: string) => {
      while (!heard.includes(name)) await Bun.sleep(20);
    };
    const move = (pane_id: string, destination: Record<string, unknown>) =>
      adapter.call("pane.move", { pane_id, destination });
    const into = { type: "workspace", workspace_id: to };

    // Out of a split: a tab of its own.
    const split = await move(second, into);
    expect(split.move_result.changed).toBe(true);
    expect(split.move_result.pane.workspace_id).toBe(to);
    const rootB = b.root_pane.pane_id;
    expect(await shape(adapter)).toEqual([
      ["a", 1, [first]],
      ["b", 2, [rootB, second]],
    ]);
    await until("pane.moved");
    expect(events.find((e) => e.event === "pane.moved").data).toMatchObject({
      previous_pane_id: second,
      previous_workspace_id: from,
      pane: { pane_id: second, workspace_id: to },
    });

    // The last one brings its tab, and its workspace goes.
    await adapter.call("tab.rename", {
      tab_id: a.root_pane.tab_id,
      label: "docs",
    });
    const last = await move(first, into);
    expect(last.move_result.pane.tab_id).toBe(a.root_pane.tab_id);
    expect(await shape(adapter)).toEqual([["b", 3, [rootB, second, first]]]);
    expect(
      (await adapter.call("tab.list", {})).tabs.map((t: any) => t.label)[2],
    ).toBe("docs");
    await until("workspace.closed");
    expect(heard).not.toContain("pane.closed");
    expect(heard.lastIndexOf("pane.moved")).toBeLessThan(
      heard.indexOf("workspace.closed"),
    );
    expect(await shape(other)).toEqual(await shape(adapter));
    expect(await pids()).toEqual(running);

    // Already there on its own, or nowhere to go.
    expect((await move(first, into)).move_result.changed).toBe(false);
    for (const workspace_id of ["gone", "hc-terminals"])
      await expect(
        move(first, { type: "workspace", workspace_id }),
      ).rejects.toThrow();

    // Beside a pane of the same tab, on the side asked for.
    const third: string = (
      await adapter.call("pane.split", { target_pane_id: rootB, argv })
    ).pane.pane_id;
    const beside = await move(third, {
      type: "tab",
      tab_id: b.root_pane.tab_id,
      target_pane_id: rootB,
      split: "down",
      position: "before",
    });
    const { panes } = beside.move_result.target_layout;
    expect(panes.map((p: any) => p.pane_id)).toEqual([third, rootB]);
    expect(panes[1].rect.y).toBeGreaterThan(panes[0].rect.y);
    sub.close();
  }, 20_000);
});
