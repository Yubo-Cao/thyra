import { expect, test } from "bun:test";
import {
  shouldTakeControl,
  controlInteraction,
  listenForPaneActivity,
  paneControlClient,
  paneControlState,
  type PaneControlState,
} from "./paneControl";
import type { ConnectionClient } from "./api";
import { acknowledgeTerminalFrame } from "./terminalFrameAck";
import type { CollaborationSnapshot } from "./collaboration";

const snapshot: CollaborationSnapshot = {
  participants: [
    {
      participant_id: "alice",
      display_name: "Alice",
      color: "#0969da",
      role: "editor",
      activity: "active",
      surface: "web",
      updated_at_unix_ms: 100,
      expires_at_unix_ms: 500,
    },
  ],
  pane_claims: [
    {
      participant_id: "alice",
      pane_id: "p1",
      acquired_at_unix_ms: 100,
      updated_at_unix_ms: 100,
      expires_at_unix_ms: 500,
      protected_until_unix_ms: 250,
    },
  ],
  lease_ttl_ms: 400,
};
test("control is pane-specific, exclusive and expires", () => {
  // One controller: another person's claim blocks input and sizing here.
  expect(paneControlState(snapshot, "p1", "bob", 200)).toMatchObject({
    viewOnly: true,
    ownsInput: false,
    canResize: false,
    ownerName: "Alice",
    protectedUntil: 250,
  });
  expect(paneControlState(snapshot, "p2", "bob", 200).viewOnly).toBe(false);
  expect(paneControlState(snapshot, "p1", "alice", 200)).toMatchObject({
    ownsInput: true,
    viewOnly: false,
  });
  expect(paneControlState(snapshot, "p1", "bob", 501)).toMatchObject({
    viewOnly: false,
    ownerName: null,
    canResize: false,
  });
});
test("claims expire by the server's clock, not a browser clock that is off", () => {
  // This browser runs 10 s ahead of the server: locally it is 10_300 when the
  // server says 300. Alice's claim (until 500) is still live.
  const ahead = {
    ...snapshot,
    server_now_unix_ms: 300,
    clock_offset_ms: -10_000,
  };
  const live = paneControlState(ahead, "p1", "bob", 10_300);
  expect(live.viewOnly).toBe(true);
  expect(live.ownerName).toBe("Alice");
  // Protection ended at 250 on the server: 10_250 here, already past.
  expect(live.protectedUntil).toBe(10_250);
  expect(paneControlState(ahead, "p1", "bob", 10_501).ownerName).toBeNull();
  // A browser 10 s behind must not keep an expired claim alive.
  const behind = {
    ...snapshot,
    server_now_unix_ms: 600,
    clock_offset_ms: 10_000,
  };
  expect(paneControlState(behind, "p1", "bob", -9_400).ownerName).toBeNull();
  // An older server sends no time: the browser's clock is all there is.
  expect(paneControlState(snapshot, "p1", "bob", 499).viewOnly).toBe(true);
});
test("the same person's other page may type; viewers never write", () => {
  const annotated: CollaborationSnapshot = {
    ...snapshot,
    participants: [{ ...snapshot.participants[0], person_id: "person-a" }],
  };
  expect(
    paneControlState(annotated, "p1", "alice-phone", 200, {
      personId: "person-a",
    }),
  ).toMatchObject({
    viewOnly: false,
    canResize: false,
    readOnly: false,
    // Its protection is against other people: this window may take over.
    protectedUntil: 0,
  });
  expect(
    paneControlState(snapshot, "p2", "bob", 200, { readOnly: true }),
  ).toMatchObject({ viewOnly: true, canResize: false, readOnly: true });
  // Workspace owners may take control during another's protection.
  expect(
    paneControlState(snapshot, "p1", "bob", 200, {
      overridesProtection: true,
    }).protectedUntil,
  ).toBe(0);
});
test("names the owner's device so another device of the same person is clear", () => {
  const annotated: CollaborationSnapshot = {
    ...snapshot,
    participants: [
      { ...snapshot.participants[0], person_id: "p-a", device_id: "d-phone" },
    ],
    devices: { "d-phone": { name: "iPhone" } },
  };
  expect(paneControlState(annotated, "p1", "bob", 200).ownerName).toBe(
    "Alice (iPhone)",
  );
});
test("the pane gate forwards compact frame acks even in view mode", () => {
  const sent: Uint8Array[] = [];
  const client = paneControlClient(
    {
      connectionId: "local",
      generation: 1,
      serverRuntimeGeneration: 1,
      isCurrent: () => true,
      acceptsServerGeneration: () => true,
      supports: () => true,
      sendBinary(bytes) {
        sent.push(bytes);
        return true;
      },
      call: () => {
        throw new Error("unexpected RPC");
      },
    },
    () => paneControlState(snapshot, "p1", "bob", 200),
  );
  acknowledgeTerminalFrame(client, "terminal", 45);
  expect(sent[0]?.[0]).toBe(2);
});
test("one live gate blocks keys, IME, paste/composer and resizing while preserving history", async () => {
  const calls: [string, Record<string, unknown> | undefined][] = [];
  const base: ConnectionClient = {
    connectionId: "local",
    generation: 1,
    serverRuntimeGeneration: 1,
    isCurrent: () => true,
    acceptsServerGeneration: () => true,
    call: async (method, params) => {
      calls.push([method, params]);
      return { ok: true };
    },
  };
  let access: PaneControlState = {
    viewOnly: true,
    readOnly: false,
    ownsInput: false,
    canResize: false,
    ownerName: "Alice",
    protectedUntil: 0,
    display: null,
  };
  const client = paneControlClient(base, () => access);
  for (const method of [
    "terminal.input",
    "terminal.key",
    "terminal.remote_mic",
    "shell.submit",
    "shell.complete",
    "shell.history",
    "shell.subscribe",
    "pane.send_input",
    "pane.send_key",
    "pane.paste",
  ])
    await expect(client.call(method, { data: "eA==" })).rejects.toThrow(
      "view only",
    );
  await client.call("terminal.focus");
  await client.call("terminal.resize", { cols: 160, rows: 50 });
  expect(calls).toEqual([]);
  await client.call("terminal.scroll", { direction: "up", source: "wheel" });
  expect(calls[calls.length - 1]).toEqual([
    "terminal.scroll",
    { direction: "up", source: "history" },
  ]);
  await client.call("terminal.attach", {
    terminal_id: "t1",
    cols: 80,
    rows: 24,
  });
  expect(calls[calls.length - 1]?.[1]?.preserve_size).toBe(true);
  access = { ...access, viewOnly: false, canResize: true, ownsInput: true };
  await client.call("terminal.input", { data: "eA==" });
  expect(calls[calls.length - 1]?.[0]).toBe("terminal.input");
  access = { ...access, viewOnly: true, canResize: false };
  await expect(
    client.call("pane.send_input", { text: "late paste" }),
  ).rejects.toThrow("view only");
});

test("read-only viewers browse history locally instead of moving Herdr's shared position", async () => {
  const calls: string[] = [];
  const local: Record<string, unknown>[] = [];
  const base: ConnectionClient = {
    connectionId: "local",
    generation: 1,
    serverRuntimeGeneration: 1,
    isCurrent: () => true,
    acceptsServerGeneration: () => true,
    call: async (method) => {
      calls.push(method);
      return { ok: true };
    },
  };
  const client = paneControlClient(
    base,
    () => ({
      viewOnly: true,
      readOnly: true,
      ownsInput: false,
      canResize: false,
      ownerName: null,
      protectedUntil: 0,
      display: null,
    }),
    () => (params) => local.push(params),
  );
  expect(
    await client.call("terminal.scroll", {
      terminal_id: "t1",
      direction: "up",
      lines: 3,
    }),
  ).toEqual({ ok: true, local: true });
  expect(local).toEqual([{ terminal_id: "t1", direction: "up", lines: 3 }]);
  expect(calls).toEqual([]);
});

const participant = (
  id: string,
  device: string,
  activity: "active" | "away" = "active",
) => ({
  ...snapshot.participants[0],
  participant_id: id,
  display_name: id,
  // One person with two devices.
  person_id: "person-a",
  device_id: device,
  activity,
});
const displayed = (
  claimHolder: string,
  owner: { participant_id: string },
  ipadActivity: "active" | "away" = "active",
): CollaborationSnapshot => ({
  ...snapshot,
  participants: [
    participant("ipad", "d-ipad", ipadActivity),
    participant("ipad-reloaded", "d-ipad"),
    participant("phone", "d-phone"),
  ],
  devices: { "d-ipad": { name: "iPad" }, "d-phone": { name: "iPhone" } },
  pane_claims: [
    {
      ...snapshot.pane_claims[0],
      participant_id: claimHolder,
      protected_until_unix_ms: undefined,
    },
  ],
  display_owners: [
    { pane_id: "p1", since_unix_ms: 1, pinned: false, ...owner },
  ],
});

test("one page controls a pane; the person's other pages follow", () => {
  const same = { personId: "person-a" };
  const taken = displayed("phone", { participant_id: "phone" });
  expect(paneControlState(taken, "p1", "phone", 200)).toMatchObject({
    ownsInput: true,
    canResize: true,
    display: { mine: true },
  });
  // The iPad follows, and its input would take control.
  const ipad = paneControlState(taken, "p1", "ipad", 200, same);
  expect(ipad).toMatchObject({
    viewOnly: false,
    canResize: false,
    display: { mine: false, name: "phone (iPhone)" },
  });
  expect(shouldTakeControl(ipad)).toBe(true);
  // Another person's claim leaves a stale display owner nothing to size.
  const stale = displayed("phone", { participant_id: "ipad" });
  expect(
    paneControlState(stale, "p1", "ipad", 200, { personId: "person-b" })
      .canResize,
  ).toBe(false);
});

test("reports whether the displaying device is active", () => {
  const away = displayed("phone", { participant_id: "ipad" }, "away");
  expect(paneControlState(away, "p1", "phone", 200).display).toEqual({
    participantId: "ipad",
    mine: false,
    name: "ipad (iPad)",
    active: false,
  });
});

/** A gated client for one page, and what it sent and took. */
function gated(access: () => PaneControlState, scrolls = () => true) {
  const calls: [string, Record<string, unknown> | undefined][] = [];
  let takes = 0;
  const client = paneControlClient(
    {
      connectionId: "local",
      generation: 1,
      serverRuntimeGeneration: 1,
      isCurrent: () => true,
      acceptsServerGeneration: () => true,
      call: async (method, params) => {
        calls.push([method, params]);
        return { ok: true };
      },
    },
    access,
    undefined,
    () => takes++,
    scrolls,
  );
  return { client, calls, takes: () => takes };
}

test("a follower never resizes or focuses the pane", async () => {
  const state = paneControlState(
    displayed("ipad", { participant_id: "ipad" }),
    "p1",
    "phone",
    200,
    { personId: "person-a" },
  );
  const { client, calls, takes } = gated(() => state);
  await client.call("terminal.resize", { cols: 45, rows: 30 });
  await client.call("terminal.focus", { terminal_id: "t1" });
  await client.call("terminal.attach");
  await client.call("shell.subscribe");
  await client.call("shell.history");
  expect(calls.map(([method]) => method)).toEqual([
    "terminal.attach",
    "shell.subscribe",
    "shell.history",
  ]);
  expect(takes()).toBe(0);
});

test("everything the user sends to the program takes control", async () => {
  const state = paneControlState(null, "p1", "phone", 200);
  const { client, takes } = gated(() => state);
  const input = [
    "terminal.key",
    "terminal.remote_mic",
    "shell.submit",
    "pane.paste",
    "pane.send_text",
  ];
  for (const method of input) await client.call(method);
  expect(takes()).toBe(input.length);
  // It also carries the terminal's automatic replies: the view decides.
  await client.call("terminal.input", { data: "eA==" });
  expect(takes()).toBe(input.length);
});

test("scrolling takes control only when the program receives it", async () => {
  const state = paneControlState(null, "p1", "phone", 200);
  let fullScreen = false;
  const { client, takes } = gated(
    () => state,
    () => fullScreen,
  );
  const scroll = (source: string) =>
    client.call("terminal.scroll", { direction: "up", source });
  // The main screen's scrollback is this viewer's own.
  await scroll("wheel");
  expect(takes()).toBe(0);
  fullScreen = true;
  await scroll("history");
  expect(takes()).toBe(0);
  await scroll("wheel");
  await scroll("page-key");
  expect(takes()).toBe(2);
  // Another person controls the pane: scrolling never takes it from them.
  const held = gated(() => paneControlState(snapshot, "p1", "bob", 200));
  await held.client.call("terminal.scroll", { source: "wheel" });
  expect(held.takes()).toBe(0);
  expect(held.calls).toEqual([["terminal.scroll", { source: "history" }]]);
});

test("the gated client keeps the bridge's capabilities and one-way messages", () => {
  const notes: unknown[][] = [];
  const base: ConnectionClient = {
    connectionId: "local",
    generation: 1,
    serverRuntimeGeneration: 1,
    isCurrent: () => true,
    acceptsServerGeneration: () => true,
    call: async () => ({ ok: true }),
    supports: (capability) => capability === "terminal_input_pipeline",
    notify: (method, params) => {
      notes.push([method, params]);
      return true;
    },
    transportEpoch: () => 4,
  };
  const viewOnly = { viewOnly: true } as PaneControlState;
  const client = paneControlClient(base, () => viewOnly);
  expect(client.supports?.("terminal_input_pipeline")).toBe(true);
  expect(client.supports?.("terminal_frame_ack_notify")).toBe(false);
  expect(client.transportEpoch?.()).toBe(4);
  // A viewer still acknowledges the frames it is shown.
  expect(client.notify?.("terminal.frame_ack", { seq: 1 })).toBe(true);
  expect(notes).toEqual([["terminal.frame_ack", { seq: 1 }]]);

  // A client from before these members offers none of them.
  const older: ConnectionClient = {
    ...base,
    supports: undefined,
    notify: undefined,
    transportEpoch: undefined,
  };
  const wrapped = paneControlClient(older, () => viewOnly);
  expect(wrapped.supports?.("terminal_input_pipeline")).toBe(false);
  expect(wrapped.notify?.("terminal.frame_ack", { seq: 1 })).toBe(false);
  expect(wrapped.transportEpoch?.()).toBe(0);
});

test("a page waits for the display event before it sizes, and input may take a free pane", () => {
  const state = paneControlState(null, "p1", "phone");
  expect(state.canResize).toBe(false);
  expect(shouldTakeControl(state)).toBe(true);
  const other = displayed("phone", { participant_id: "ipad" });
  expect(shouldTakeControl(paneControlState(other, "p1", "phone", 200))).toBe(
    true,
  );
  expect(
    shouldTakeControl(paneControlState(other, "p1", "stranger", 200)),
  ).toBe(false);
});

test("only input takes a pane: viewing, clicking, focusing and layout never do", async () => {
  const pane = new EventTarget();
  let takes = 0;
  const take = controlInteraction(async () => {
    takes++;
  });
  const stop = listenForPaneActivity(pane, take, (e) => e.key === "Shift");
  for (const name of ["focusin", "pointerdown", "click", "resize", "scroll"])
    pane.dispatchEvent(Object.assign(new Event(name), { relatedTarget: pane }));
  pane.dispatchEvent(Object.assign(new Event("keydown"), { key: "Shift" }));
  expect(takes).toBe(0);
  for (const name of ["keydown", "paste", "beforeinput", "compositionstart"]) {
    const before = takes;
    pane.dispatchEvent(new Event(name));
    // One gesture's keydown and beforeinput take once.
    pane.dispatchEvent(new Event("beforeinput"));
    expect(takes).toBe(before + 1);
    await Bun.sleep(0);
  }
  stop();
  pane.dispatchEvent(new Event("keydown"));
  expect(takes).toBe(4);
});

test("opening a pane only joins this device's own claim", async () => {
  let held = false;
  const { client, calls, takes } = gated(() =>
    paneControlState(held ? snapshot : null, "p1", "phone", 200),
  );
  const grid = { terminal_id: "t1", cols: 82, rows: 67 };
  await client.call("terminal.attach", grid);
  held = true;
  await client.call("terminal.attach", grid);
  expect(calls.map(([, params]) => params)).toEqual([
    { ...grid, display: "join", preserve_size: false },
    { ...grid, preserve_size: true },
  ]);
  expect(takes()).toBe(0);
});
