import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Workspace } from "../../../shared/protocol/generated";
import { HerdrCoreAdapter } from "./rpc-adapter";
import { findHcBinary, type IsolatedHc, startIsolatedHc } from "./test-hc";
import {
  type HcDocGetResult,
  HERDR_APP_DOC_NAME,
  type HerdrAppDocument,
} from "./types";

const hcBin = findHcBinary();

describe.skipIf(!hcBin)("workspace folders in the shared document", () => {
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
    hc = startIsolatedHc(hcBin!, "thyra-arrange");
  });
  afterAll(() => {
    for (const adapter of open) adapter.close();
    hc?.dispose();
  });

  test("files, reorders, tells other clients, and keeps the rest", async () => {
    const adapter = connect();
    const create = async (label: string, group?: string): Promise<string> =>
      (
        await adapter.call("workspace.create", {
          cwd: hc.root,
          label,
          group,
          argv: ["/bin/sh", "-c", "sleep 600"],
        })
      ).workspace.workspace_id;
    const a = await create("a");
    const b = await create("b", " Research / Flows ");
    const c = await create("c");
    const listed = async (from: HerdrCoreAdapter) =>
      ((await from.call("workspace.list", {})).workspaces as Workspace[]).map(
        (w) => [w.label, w.group],
      );
    expect(await listed(adapter)).toEqual([
      ["a", undefined],
      ["b", "Research/Flows"],
      ["c", undefined],
    ]);

    const other = connect();
    const sub = await other.subscribe();
    await listed(other);
    const heard = new Promise<Workspace[]>((resolve) =>
      other.on("event", (event) => {
        if (event.event === "workspace.reordered")
          resolve(event.data.workspaces);
      }),
    );
    await adapter.call("workspace.arrange", {
      workspaces: [
        { workspace_id: c, group: "Personal" },
        { workspace_id: b, group: "" },
      ],
      before_workspace_id: a,
    });
    const expected = [
      ["c", "Personal"],
      ["b", undefined],
      ["a", undefined],
    ];
    expect(await listed(adapter)).toEqual(expected);
    expect((await heard).map((w) => [w.label, w.group])).toEqual(expected);
    sub.close();

    // Without an anchor nothing moves; null is the end.
    await adapter.call("workspace.arrange", {
      workspaces: [{ workspace_id: b, group: "Personal/Config" }],
    });
    await adapter.call("workspace.arrange", {
      workspaces: [{ workspace_id: c, group: "Personal" }],
      before_workspace_id: null,
    });
    expect(await listed(adapter)).toEqual([
      ["b", "Personal/Config"],
      ["a", undefined],
      ["c", "Personal"],
    ]);

    // Renaming keeps the folder, and an unknown workspace changes nothing.
    await adapter.call("workspace.rename", { workspace_id: b, label: "B" });
    await expect(
      adapter.call("workspace.arrange", {
        workspaces: [
          { workspace_id: a, group: "Lost" },
          { workspace_id: "gone", group: "Lost" },
        ],
      }),
    ).rejects.toThrow("workspace not found: gone");
    const doc = (await adapter.client.call("doc.get", {
      name: HERDR_APP_DOC_NAME,
    })) as HcDocGetResult;
    expect(
      (doc.value as HerdrAppDocument).spaces.map((s) => [s.name, s.group]),
    ).toEqual([
      ["B", "Personal/Config"],
      ["a", undefined],
      ["c", "Personal"],
    ]);
  }, 20_000);

  test("nests workspaces, keeps them together, and moves them up on close", async () => {
    const adapter = connect();
    const create = async (label: string): Promise<string> =>
      (
        await adapter.call("workspace.create", {
          cwd: hc.root,
          label,
          argv: ["/bin/sh", "-c", "sleep 600"],
        })
      ).workspace.workspace_id;
    const [top, mid, low] = [
      await create("top"),
      await create("mid"),
      await create("low"),
    ];
    const names = new Map([
      [top, "top"],
      [mid, "mid"],
      [low, "low"],
    ]);
    const listed = async () =>
      ((await adapter.call("workspace.list", {})).workspaces as Workspace[])
        .filter((w) => names.has(w.workspace_id))
        .map((w) => [w.label, w.group, w.parent && names.get(w.parent)]);
    const arrange = (
      workspace_id: string,
      group: string,
      parent?: string,
    ): Promise<unknown> =>
      adapter.call("workspace.arrange", {
        workspaces: [{ workspace_id, group, parent }],
      });
    await arrange(mid, "", top);
    await arrange(low, "ignored", mid);
    await arrange(top, "Research");
    const nested = [
      ["top", "Research", undefined],
      ["mid", "Research", "top"],
      ["low", "Research", "mid"],
    ];
    expect(await listed()).toEqual(nested);
    await expect(arrange(top, "", low)).rejects.toThrow("inside itself");
    await expect(arrange(top, "", "gone")).rejects.toThrow("not found: gone");
    expect(await listed()).toEqual(nested);

    // An older client renames the folder, then files one workspace elsewhere.
    await adapter.call("workspace.arrange", {
      workspaces: [top, mid, low].map((workspace_id) => ({
        workspace_id,
        group: "R",
      })),
    });
    expect((await listed()).map(([, , parent]) => parent)).toEqual([
      undefined,
      "top",
      "mid",
    ]);
    await arrange(low, "Other");
    expect((await listed())[2]).toEqual(["low", "Other", undefined]);

    await arrange(low, "", mid);
    await adapter.call("workspace.close", { workspace_id: mid });
    expect(await listed()).toEqual([
      ["top", "R", undefined],
      ["low", "R", "top"],
    ]);
    await arrange(low, "", "");
    expect((await listed())[1]).toEqual(["low", undefined, undefined]);
  }, 20_000);
});
