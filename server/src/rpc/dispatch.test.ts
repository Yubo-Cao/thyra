import { openAccountDatabase } from "../accounts/database";
import { createDraftStore } from "../accounts/drafts";
import { mkdtemp, mkdir, rm, writeFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PRINCIPALS } from "../../test-support/authz/principals";
import type { HerdrCoreAdapter as HerdrClient } from "../herdr-core/rpc-adapter";
import { createFileHandlers } from "../workspace/files";
import { shQuote } from "../utils/process-utils";
import { MIC_OP, micPacket } from "../../../shared/remoteMic";
import { createMicChannels } from "../voice/mic-channels";
import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { LOCAL_PRINCIPAL, type Principal } from "../auth/principal";
import type { RpcServices } from "./context";
import { createRpcDispatcher } from "./dispatch";

type Ws = ServerWebSocket<unknown>;

/** A dispatcher over one ready connection with scripted collaborators. */
function harness(
  principal: Principal = LOCAL_PRINCIPAL,
  role = "owner",
  claimed = false,
) {
  const sent: any[] = [];
  const recipients: Ws[] = [];
  const acks: unknown[][] = [];
  const terminalRpcs: unknown[][] = [];
  const forgotten: string[] = [];
  const leave = { fail: false, calls: 0 };
  let current = true;
  const collaboration = {
    call: async (method: string) => {
      if (method === "collaboration.leave") {
        leave.calls += 1;
        if (leave.fail) throw new Error("herdr unavailable");
      }
      return { ok: true };
    },
  };
  const runtime = {
    collaboration,
    claims: { observeResult: () => undefined, get: () => null },
    presenceContext: {},
    files: { fileRpc: {}, fileManagerRpc: {} },
    status: { invalidateGitStatus: () => undefined },
    terminalBridge: {
      currentTerminalId: () => "t-current",
      acknowledgeFrame: (...args: unknown[]) => {
        acks.push(args.slice(1));
        return true;
      },
      handleTerminalRpc: async (...args: unknown[]) => {
        terminalRpcs.push(args.slice(1, 4));
      },
    },
  };
  const ws = {} as Ws;
  const clients = new Set<Ws>([ws]);
  const socketPresence = new Map<Ws, unknown>();
  const micChannels = createMicChannels();
  const micEvents: unknown[] = [];
  const localConnections = new Set(["local"]);
  const services = {
    micChannels,
    localConnections,
    remoteMic: {
      status: async () => ({ available: true, dictation: true }),
      open: (_peer: unknown, opts: unknown) => {
        micEvents.push(opts);
        return {
          audio: (bytes: Uint8Array) => micEvents.push([...bytes]),
          control: (text: string) => micEvents.push(text),
          close: () => micEvents.push("close"),
        };
      },
    },
    clients,
    socketPrincipals: new WeakMap([[ws, principal]]),
    participantIds: new WeakMap([[ws, "web-1"]]),
    socketPresence,
    safeSend: (_ws: Ws, payload: string) => {
      recipients.push(_ws);
      sent.push(JSON.parse(payload));
      return true;
    },
    markRpcError: () => undefined,
    authzDeps: {
      roleOn: () => role,
      locate: async () => ({ workspace: "w1", pane: "w1:p1" }),
      claimOf: () => (claimed ? { participantId: "other" } : null),
      principalOfParticipant: () => null,
    },
    connectionManager: {
      defaultId: () => "local",
      has: (id: string) => id === "local",
      readyRuntimeLease: (id: string) =>
        id === "local"
          ? {
              connectionId: id,
              generation: 1,
              runtime,
              isCurrent: () => current,
            }
          : null,
    },
    clientIdentity: {
      forgetParticipant: (id: string) => forgotten.push(id),
      annotateResult: (result: unknown) => result,
    },
    viewerRoles: () => null,
    scopedPaneOf: () => null,
    freshScope: async () => null,
  } as unknown as RpcServices;
  const handleRpc = createRpcDispatcher(services);
  return {
    ws,
    runtime,
    services,
    recipients,
    sent,
    micChannels,
    micEvents,
    localConnections,
    acks,
    terminalRpcs,
    forgotten,
    leave,
    clients,
    socketPresence,
    collaboration,
    send: (value: Record<string, unknown>) => handleRpc(ws, { value }),
    retire: () => {
      current = false;
    },
  };
}

test("a frame acknowledgement without an id is applied and never answered", async () => {
  const h = harness();
  await h.send({
    method: "terminal.frame_ack",
    params: { terminal_id: "t1", seq: 7 },
    connection_id: "local",
    connection_generation: 1,
  });
  expect(h.acks).toEqual([["t1", { terminal_id: "t1", seq: 7 }]]);
  // Without a terminal id it is the socket's current terminal, as for requests.
  await h.send({ method: "terminal.frame_ack", params: { seq: 8 } });
  expect(h.acks[1]).toEqual([
    "t-current",
    { seq: 8, terminal_id: "t-current" },
  ]);
  expect(h.sent).toEqual([]);
  expect(h.terminalRpcs).toEqual([]);
});

test("a one-way message that cannot be routed is dropped without a reply", async () => {
  const h = harness();
  await h.send({
    method: "terminal.frame_ack",
    params: { terminal_id: "t1", seq: 7 },
    connection_id: "missing",
  });
  await h.send({
    method: "terminal.frame_ack",
    params: { terminal_id: "t1", seq: 7 },
    connection_id: "local",
    connection_generation: 2,
  });
  h.retire();
  await h.send({
    method: "terminal.frame_ack",
    params: { terminal_id: "t1", seq: 7 },
    connection_id: "local",
  });
  expect(h.acks).toEqual([]);
  expect(h.sent).toEqual([]);
});

test("only acknowledgements may omit the id", async () => {
  const h = harness();
  await h.send({
    method: "terminal.input",
    params: { terminal_id: "t1", data: "YQ==" },
    connection_id: "local",
  });
  expect(h.terminalRpcs).toEqual([]);
  expect(h.sent).toEqual([
    { connection_id: "local", error: { message: "missing id/method" } },
  ]);
});

test("the request forms of older pages still reach the terminal bridge", async () => {
  const h = harness();
  await h.send({
    id: "ack-1",
    method: "terminal.frame_ack",
    params: { terminal_id: "t1", seq: 7 },
    connection_id: "local",
  });
  await h.send({
    id: "key-1",
    method: "terminal.input",
    params: { terminal_id: "t1", data: "YQ==" },
    connection_id: "local",
  });
  expect(h.acks).toEqual([]);
  expect(h.terminalRpcs).toEqual([
    ["ack-1", "terminal.frame_ack", { terminal_id: "t1", seq: 7 }],
    ["key-1", "terminal.input", { terminal_id: "t1", data: "YQ==" }],
  ]);
});

test("a failed collaboration.leave keeps the socket's presence for a retry", async () => {
  const h = harness();
  h.socketPresence.set(h.ws, h.collaboration);
  h.leave.fail = true;
  await h.send({
    id: "leave-1",
    method: "collaboration.leave",
    connection_id: "local",
  });
  expect(h.sent).toEqual([
    {
      connection_id: "local",
      connection_generation: 1,
      id: "leave-1",
      error: { message: "herdr unavailable" },
    },
  ]);
  // Still present upstream: closing the socket or a retry can leave for it.
  expect(h.socketPresence.get(h.ws)).toBe(h.collaboration);
  expect(h.forgotten).toEqual([]);

  h.leave.fail = false;
  await h.send({
    id: "leave-2",
    method: "collaboration.leave",
    connection_id: "local",
  });
  expect(h.sent[1]).toMatchObject({ id: "leave-2", result: { ok: true } });
  expect(h.socketPresence.has(h.ws)).toBe(false);
  expect(h.forgotten).toEqual(["web-1"]);
});

test("a failed collaboration.leave does not revive a closed socket's presence", async () => {
  const h = harness();
  h.socketPresence.set(h.ws, h.collaboration);
  h.leave.fail = true;
  h.clients.delete(h.ws);
  await h.send({
    id: "leave-1",
    method: "collaboration.leave",
    connection_id: "local",
  });
  expect(h.socketPresence.has(h.ws)).toBe(false);
});

const micRequest = {
  method: "terminal.remote_mic",
  id: "mic",
  connection_id: "local",
  connection_generation: 1,
  params: { terminal_id: "t1" },
};

test("a mic grant starts once, on its own bridge, and disconnect releases it", async () => {
  const h = harness();
  await h.send(micRequest);
  const { channel } = h.sent[0].result;
  const start = micPacket(channel, MIC_OP.start);
  const audio = micPacket(channel, MIC_OP.audio, new Uint8Array([0, 255]));
  h.micChannels.receive({}, start);
  h.micChannels.receive(h.ws, audio);
  expect(h.micEvents).toEqual([]);
  h.micChannels.receive(h.ws, start);
  h.micChannels.receive(h.ws, start);
  h.micChannels.receive({}, audio);
  h.micChannels.receive(h.ws, micPacket(channel + 1, MIC_OP.close));
  h.micChannels.receive(h.ws, audio);
  h.micChannels.receive(h.ws, micPacket(channel, MIC_OP.stop));
  h.micChannels.disconnect(h.ws);
  h.micChannels.receive(h.ws, audio);
  expect(h.micEvents).toEqual([
    { dictate: false },
    [0, 255],
    '{"type":"stop"}',
    "close",
  ]);
  expect(h.terminalRpcs).toEqual([]);
});

test("mic grants enforce locality and expire with their connection generation", async () => {
  const h = harness();
  h.localConnections.clear();
  await h.send(micRequest);
  expect(h.sent[0].error.message).toContain("Thyra host");
  await h.send({
    ...micRequest,
    params: { ...micRequest.params, mode: "dictate" },
  });
  h.retire();
  h.micChannels.receive(
    h.ws,
    micPacket(h.sent[1].result.channel, MIC_OP.start),
  );
  expect(h.micEvents).toEqual([]);
  expect(h.sent[2].control.code).toBe(4101);
});

test("a confirmed mic request consumes its own authorized grant without a second round trip", async () => {
  const h = harness();
  await h.send({
    ...micRequest,
    params: { ...micRequest.params, start: true },
  });
  const { channel } = h.sent[0].result;
  expect(h.micEvents).toEqual([{ dictate: false }]);
  h.micChannels.receive(h.ws, micPacket(channel, MIC_OP.start));
  h.micChannels.receive(h.ws, micPacket(channel, MIC_OP.close));
  expect(h.micEvents).toEqual([{ dictate: false }, "close"]);
});

test("dispatch resolves viewer links inside checkout and returns typed conflicts even on claimed panes", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "files-dispatch-")));
  try {
    const checkout = join(root, "repo"),
      cwd = join(checkout, "module");
    await mkdir(cwd, { recursive: true });
    const file = join(cwd, "App.swift");
    await writeFile(file, "original");
    const outside = join(root, "outside.txt");
    await writeFile(outside, "outside");
    const location = { workspace_id: "w1", pane_id: "w1:p1" };
    let foreground_cwd = cwd;
    const files = createFileHandlers({
      herdr: {
        call: async (method: string) =>
          method === "pane.list"
            ? { panes: [{ ...location, foreground_cwd, focused: true }] }
            : { workspace: { worktree: { checkout_path: checkout } } },
      } as unknown as HerdrClient,
      sshHost: () => undefined,
      shQuote,
      runProcessWithCodeTimeout: async () => {
        throw Error("unexpected remote call");
      },
    });
    for (const role of ["viewer", "editor", "owner", "admin"] as const) {
      const h = harness(
        PRINCIPALS[role],
        role === "admin" ? "owner" : role,
        true,
      );
      Object.assign(h.runtime.files, files);
      async function call(method: string, params: Record<string, unknown>) {
        await h.send({
          id: "file",
          connection_id: "local",
          connection_generation: 1,
          method,
          params: { ...location, ...params },
        });
        return h.sent.pop();
      }
      foreground_cwd = cwd;
      const resolved = await call("file.resolve", {
        paths: ["App.swift:12:5"],
      });
      expect(resolved.error).toBeUndefined();
      expect(resolved.result.files).toMatchObject([
        { absolute_path: file, line: 12, col: 5 },
      ]);
      foreground_cwd = root;
      expect(
        (await call("file.resolve", { paths: ["outside.txt"] })).result.files,
      ).toEqual([]);
      const preview = await call("file.read", { path: file, inspector: true });
      expect(preview.result.editable).toBe(role !== "viewer");
      const save = {
        path: file,
        expected_etag: preview.result.etag,
        content: role,
      };
      if (role === "viewer") {
        expect((await call("file.write", save)).error).toBeDefined();
        continue;
      }
      const saved = await call("file.write", save);
      expect(saved.result.etag).toBeString();
      expect((await call("file.write", save)).error).toMatchObject({
        code: "file_conflict",
        current_etag: saved.result.etag,
      });
      expect(
        (await call("file.write", { ...save, path: outside, force: true }))
          .error,
      ).toBeDefined();
      if (role === "admin")
        expect(
          (
            await call("file.write", {
              ...save,
              path: outside,
              scope: "filesystem",
              force: true,
            })
          ).result.writable,
        ).toBe(true);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("taking a pane's display moves this person's protected claim to the page", async () => {
  const h = harness();
  const calls: unknown[][] = [];
  h.collaboration.call = (async (method: string, params: unknown) => {
    calls.push([method, params]);
    return { ok: true, granted: true };
  }) as unknown as typeof h.collaboration.call;
  h.runtime.claims.get = (() => ({
    participantId: "web-phone",
    protectedUntil: Date.now() + 10_000,
  })) as unknown as typeof h.runtime.claims.get;
  const display = (action: string) =>
    h.send({
      id: action,
      method: "terminal.display",
      params: { pane_id: "w1:p1", action },
      connection_id: "local",
      connection_generation: 1,
    });
  await display("join");
  expect(calls).toEqual([]);
  await display("take");
  expect(calls).toEqual([
    [
      "collaboration.release",
      { participant_id: "web-phone", pane_id: "w1:p1" },
    ],
    [
      "collaboration.claim",
      {
        participant_id: "web-1",
        pane_id: "w1:p1",
        protect_ms: 15_000,
        takeover: true,
      },
    ],
  ]);
  expect(h.terminalRpcs.map(([, method]) => method)).toEqual([
    "terminal.display",
    "terminal.display",
  ]);
});

test("draft RPCs scope content and pushes to the authenticated writer and live terminal", async () => {
  const db = openAccountDatabase(":memory:");
  const target = {
    pane_id: "w1:p1",
    terminal_id: "t",
    terminal_created_ms: 1,
    kind: "terminal",
  };
  const write = {
    id: "a",
    method: "draft.set",
    connection_id: "local",
    connection_generation: 1,
    params: { ...target, text: "test", images: [], client_id: "a" },
  };
  const read = { ...write, method: "draft.get", params: target };
  const h = harness(PRINCIPALS.editor, "editor");
  h.services.drafts = createDraftStore(db);
  Object.assign(h.runtime, {
    herdr: { call: async () => ({ pane: { ...target, workspace_id: "w1" } }) },
  });
  const add = (principal: Principal) => {
    const peer = {} as Ws;
    h.clients.add(peer);
    h.services.socketPrincipals.set(peer, principal);
    return peer;
  };
  const otherTab = add(PRINCIPALS.editor);
  add(PRINCIPALS.owner);
  add(PRINCIPALS.guest);
  await h.send(write);
  expect(h.recipients).toHaveLength(2);
  expect(h.recipients[0]).toBe(h.ws);
  expect(h.recipients[1]).toBe(otherTab);
  expect(h.sent[0].result).toMatchObject({ text: "test", revision: 1 });
  expect(h.sent[1]).toMatchObject({
    connection_id: "local",
    connection_generation: 1,
    event: "draft.changed",
    data: { ...write.params, revision: 1 },
  });
  h.services.socketPrincipals.set(h.ws, PRINCIPALS.owner);
  await h.send({
    ...read,
    params: { ...target, owner: PRINCIPALS.editor.key },
  });
  expect(h.sent.at(-1).result.text).toBe("");
  h.services.socketPrincipals.set(h.ws, LOCAL_PRINCIPAL);
  await h.send(write);
  expect(h.sent.at(-1).result.text).toBe("test");
  await h.send({ ...read, params: { ...target, terminal_created_ms: 2 } });
  expect(h.sent.at(-1).error).toBeDefined();
  db.close();
});
test("viewers, guests and writers blocked by another claim cannot read or write drafts", async () => {
  for (const h of [
    harness(PRINCIPALS.viewer, "viewer"),
    harness(PRINCIPALS.guest, "viewer"),
    harness(PRINCIPALS.editor, "editor", true),
  ]) {
    for (const method of ["draft.get", "draft.set"]) {
      await h.send({
        id: "x",
        method,
        connection_id: "local",
        params: {
          pane_id: "w1:p1",
          terminal_id: "t",
          terminal_created_ms: 1,
          kind: "terminal",
        },
      });
      expect(h.sent.at(-1).error.message).toMatch(/role|control/);
    }
  }
});

test("Round 5 F1 & F3: dispatcher reserves terminalOp before authorize and skips terminal RPC if socket closes during authorize", async () => {
  const h = harness(PRINCIPALS.owner, "owner");
  const reserved: Array<{ kind: string; seq: number; released: boolean }> = [];
  let seq = 0;
  let releaseLocate!: () => void;
  let blockNextLocate = false;
  (
    h.services.authzDeps as unknown as { locate: () => Promise<unknown> }
  ).locate = async () => {
    if (blockNextLocate) {
      blockNextLocate = false;
      await new Promise<void>((r) => {
        releaseLocate = r;
      });
    }
    return { workspace: "w1", pane: "w1:p1" };
  };
  Object.assign(h.runtime.terminalBridge, {
    reserveTerminalOp: (_ws: Ws, kind: "attach" | "detach") => {
      const entry = { kind, seq: ++seq, released: false };
      reserved.push(entry);
      return {
        seq: entry.seq,
        release: () => {
          entry.released = true;
        },
      };
    },
  });

  // 1. Delayed attach authorizes after fast detach, but gets the earlier seq!
  blockNextLocate = true;
  const attachP = h.send({
    id: "att",
    method: "terminal.attach",
    connection_id: "local",
    params: { terminal_id: "t1", cols: 80, rows: 24 },
  });
  await Promise.resolve();
  await h.send({
    id: "det",
    method: "terminal.detach",
    connection_id: "local",
    params: { terminal_id: "t1" },
  });
  releaseLocate();
  await attachP;

  expect(reserved.map((r) => [r.kind, r.seq, r.released])).toEqual([
    ["attach", 1, true],
    ["detach", 2, true],
  ]);

  // 2. Socket closes while authorize is awaiting -> handleTerminalRpc is NOT called.
  const callsBefore = h.terminalRpcs.length;
  blockNextLocate = true;
  const closedAttachP = h.send({
    id: "att-closed",
    method: "terminal.attach",
    connection_id: "local",
    params: { terminal_id: "t2", cols: 80, rows: 24 },
  });
  await Promise.resolve();
  h.clients.delete(h.ws);
  releaseLocate();
  await closedAttachP;
  expect(h.terminalRpcs.length).toBe(callsBefore);
  expect(reserved.at(-1)?.released).toBe(true);
});
