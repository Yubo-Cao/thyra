import { MIC_OP, micPacket } from "../../../shared/remoteMic";
import { createMicChannels } from "../voice/mic-channels";
import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { LOCAL_PRINCIPAL } from "../auth/principal";
import type { RpcServices } from "./context";
import { createRpcDispatcher } from "./dispatch";

type Ws = ServerWebSocket<unknown>;

/** A dispatcher over one ready connection with scripted collaborators. */
function harness() {
  const sent: any[] = [];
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
    socketPrincipals: new WeakMap([[ws, LOCAL_PRINCIPAL]]),
    participantIds: new WeakMap([[ws, "web-1"]]),
    socketPresence,
    safeSend: (_ws: Ws, payload: string) => {
      sent.push(JSON.parse(payload));
      return true;
    },
    markRpcError: () => undefined,
    authzDeps: {
      roleOn: () => "owner",
      locate: async () => ({ workspace: "w1", pane: "w1:p1" }),
      claimOf: () => null,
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
