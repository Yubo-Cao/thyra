import { expect, test } from "bun:test";
import {
  shouldTakeDisplay,
  displayInteraction,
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
test("control is pane-specific, exclusive, expires, and does not grant input in view-only mode", () => {
  // One writer: another person's claim blocks input and resizing here.
  expect(paneControlState(snapshot, "p1", "bob", false, 200)).toMatchObject({
    viewOnly: true,
    ownsInput: false,
    canResize: false,
    ownerName: "Alice",
    protectedUntil: 250,
  });
  expect(
    paneControlState(snapshot, "p2", "bob", false, 200).canSetDisplay,
  ).toBe(true);
  expect(paneControlState(snapshot, "p1", "alice", true, 200)).toMatchObject({
    ownsInput: true,
    canResize: false,
    viewOnly: true,
  });
  expect(paneControlState(snapshot, "p1", "bob", false, 501)).toMatchObject({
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
  const live = paneControlState(ahead, "p1", "bob", false, 10_300);
  expect(live.viewOnly).toBe(true);
  expect(live.ownerName).toBe("Alice");
  // Protection ended at 250 on the server: 10_250 here, already past.
  expect(live.protectedUntil).toBe(10_250);
  expect(
    paneControlState(ahead, "p1", "bob", false, 10_501).ownerName,
  ).toBeNull();
  // A browser 10 s behind must not keep an expired claim alive.
  const behind = {
    ...snapshot,
    server_now_unix_ms: 600,
    clock_offset_ms: 10_000,
  };
  expect(
    paneControlState(behind, "p1", "bob", false, -9_400).ownerName,
  ).toBeNull();
  // An older server sends no time: the browser's clock is all there is.
  expect(paneControlState(snapshot, "p1", "bob", false, 499).viewOnly).toBe(
    true,
  );
});
test("the same person's other page may type and the bridge decides the unpinned size; viewers never write", () => {
  const annotated: CollaborationSnapshot = {
    ...snapshot,
    participants: [{ ...snapshot.participants[0], person_id: "person-a" }],
  };
  expect(
    paneControlState(annotated, "p1", "alice-phone", false, 200, {
      personId: "person-a",
    }),
  ).toMatchObject({
    viewOnly: false,
    canSetDisplay: true,
    canResize: false,
    readOnly: false,
    // Its protection is against other people: this window may take over.
    protectedUntil: 0,
  });
  expect(
    paneControlState(snapshot, "p2", "bob", false, 200, { readOnly: true }),
  ).toMatchObject({ viewOnly: true, canResize: false, readOnly: true });
  // Workspace owners may take control during another's protection.
  expect(
    paneControlState(snapshot, "p1", "bob", false, 200, {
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
  expect(paneControlState(annotated, "p1", "bob", false, 200).ownerName).toBe(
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
    () => paneControlState(snapshot, "p1", "bob", true, 200),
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
    viewing: false,
    viewOnly: true,
    readOnly: false,
    ownsInput: false,
    canResize: false,
    ownerName: "Alice",
    protectedUntil: 0,
    canSetDisplay: false,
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
      viewing: false,
      viewOnly: true,
      readOnly: true,
      ownsInput: false,
      canResize: false,
      ownerName: null,
      protectedUntil: 0,
      canSetDisplay: false,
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
  owner: { participant_id: string; pinned: boolean },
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
  display_owners: [{ pane_id: "p1", since_unix_ms: 1, ...owner }],
});

test("a device typing into a pane another device displays is input-only", () => {
  // The iPad pinned the pane and the phone took input control.
  const state = displayed("phone", { participant_id: "ipad", pinned: true });
  expect(paneControlState(state, "p1", "phone", false, 200)).toMatchObject({
    ownsInput: true,
    canResize: false,
    display: { mine: false, pinned: true, name: "ipad (iPad)", active: true },
  });
  // The iPad keeps sizing the pane without holding the claim, because the
  // claim holder is the same person.
  const same = { personId: "person-a" };
  expect(paneControlState(state, "p1", "ipad", false, 200, same)).toMatchObject(
    {
      ownsInput: false,
      canResize: true,
      display: { mine: true },
    },
  );
  // Another tab on the same device follows until the bridge moves the pin.
  expect(
    paneControlState(state, "p1", "ipad-reloaded", false, 200, same),
  ).toMatchObject({
    canResize: false,
    canSetDisplay: true,
    display: { mine: false },
  });
  const moved = displayed("phone", {
    participant_id: "ipad-reloaded",
    pinned: true,
  });
  expect(
    paneControlState(moved, "p1", "ipad-reloaded", false, 200, same).canResize,
  ).toBe(true);
  // Another person's claim leaves a display owner nothing to size.
  expect(
    paneControlState(state, "p1", "ipad", false, 200, { personId: "person-b" })
      .canResize,
  ).toBe(false);
  // Turning input off locally does not surrender display ownership.
  expect(paneControlState(state, "p1", "ipad", true, 200, same)).toMatchObject({
    viewOnly: true,
    canResize: true,
  });
});

test("a page with both input and display can type and resize", () => {
  const taken = displayed("phone", { participant_id: "phone", pinned: false });
  expect(paneControlState(taken, "p1", "phone", false, 200)).toMatchObject({
    canResize: true,
  });
  expect(paneControlState(taken, "p1", "ipad", false, 200)).toMatchObject({
    canResize: false,
    display: { mine: false, pinned: false },
  });
  // An unpinned display is this page's alone, not its device's.
  expect(
    paneControlState(taken, "p1", "ipad-reloaded", false, 200).display?.mine,
  ).toBe(false);
});

test("reports whether the displaying device is active", () => {
  const away = displayed(
    "phone",
    { participant_id: "ipad", pinned: true },
    "away",
  );
  expect(paneControlState(away, "p1", "phone", false, 200).display).toEqual({
    participantId: "ipad",
    mine: false,
    pinned: true,
    name: "ipad (iPad)",
    active: false,
  });
});

test("a device that does not display the pane never resizes or focuses it", async () => {
  const calls: string[] = [];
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
  const state = paneControlState(
    displayed("phone", { participant_id: "ipad", pinned: true }),
    "p1",
    "phone",
    false,
    200,
  );
  const client = paneControlClient(base, () => state);
  await client.call("terminal.resize", { cols: 45, rows: 30 });
  await client.call("terminal.focus", { terminal_id: "t1" });
  await client.call("terminal.input", { data: "eA==" });
  await client.call("pane.send_input", { text: "hi" });
  expect(calls).toEqual(["terminal.input", "pane.send_input"]);
});
test("all user input follows one claim path without moving the display", async () => {
  const calls: string[] = [];
  let claims = 0;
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
  const snapshot = displayed("ipad", { participant_id: "ipad", pinned: true });
  const state = (id: string, pane = "p1") =>
    paneControlState(snapshot, pane, id, false, 200, { personId: "person-a" });
  let access = state("phone");
  const client = paneControlClient(
    base,
    () => access,
    undefined,
    () => claims++,
  );
  for (const method of [
    "terminal.focus",
    "terminal.resize",
    "terminal.attach",
    "terminal.scroll",
    "shell.subscribe",
    "shell.history",
  ]) {
    await client.call(method);
  }
  expect(calls).toEqual([
    "terminal.attach",
    "terminal.scroll",
    "shell.subscribe",
    "shell.history",
  ]);
  expect(claims).toBe(0);
  const input = [
    "terminal.input",
    "terminal.key",
    "terminal.remote_mic",
    "shell.submit",
    "pane.paste",
    "pane.send_text",
  ];
  for (const method of input) await client.call(method);
  expect(claims).toBe(input.length);
  expect(calls.slice(-input.length)).toEqual(input);
  access = state("ipad");
  await client.call("terminal.input");
  access = state("phone", "idle");
  await client.call("terminal.input");
  expect(claims).toBe(input.length);
  expect(calls).not.toContain("terminal.display");
});

test("muting input keeps the independent display pin live", async () => {
  const calls: string[] = [];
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
  const access = paneControlState(
    displayed("phone", { participant_id: "ipad", pinned: true }),
    "p1",
    "ipad",
    true,
    200,
    { personId: "person-a" },
  );
  const client = paneControlClient(base, () => access);
  await expect(client.call("terminal.key")).rejects.toThrow("view only");
  await client.call("terminal.resize");
  expect(calls).toEqual(["terminal.resize"]);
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

test("VIEW keeps input while suppressing geometry, even before release is acknowledged", async () => {
  const snapshot = displayed("phone", {
    participant_id: "phone",
    pinned: false,
  });
  const view = paneControlState(snapshot, "p1", "phone", false, 200, {
    viewing: true,
  });
  expect(view).toMatchObject({
    canResize: false,
    viewOnly: false,
    ownsInput: true,
  });
  expect(shouldTakeDisplay(view)).toBe(false);
  const calls: unknown[] = [];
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
    () => view,
  );
  await client.call("terminal.attach");
  await client.call("terminal.focus");
  await client.call("terminal.resize");
  await client.call("terminal.input", { data: "eA==" });
  expect(calls).toEqual([
    ["terminal.attach", { preserve_size: true }],
    ["terminal.input", { data: "eA==" }],
  ]);
});

test("CONTROL waits for the display event and can take on activity without an input claim", () => {
  const state = paneControlState(null, "p1", "phone", false);
  expect(state.canResize).toBe(false);
  expect(shouldTakeDisplay(state)).toBe(true);
  const other = displayed("phone", { participant_id: "ipad", pinned: false });
  expect(
    shouldTakeDisplay(paneControlState(other, "p1", "phone", false, 200)),
  ).toBe(true);
  expect(
    shouldTakeDisplay(paneControlState(other, "p1", "stranger", false, 200)),
  ).toBe(false);
});

test("pane activity takes once per gesture and ignores automatic focus, layout and modifiers", async () => {
  const pane = new EventTarget();
  let automatic = true;
  let takes = 0;
  const take = displayInteraction(async () => {
    takes++;
  });
  const stop = listenForPaneActivity(
    pane,
    take,
    () => automatic,
    (e) => e.key === "Shift",
  );
  const focus = () =>
    Object.assign(new Event("focusin"), { relatedTarget: pane });
  pane.dispatchEvent(focus());
  pane.dispatchEvent(new Event("resize"));
  pane.dispatchEvent(Object.assign(new Event("keydown"), { key: "Shift" }));
  expect(takes).toBe(0);
  automatic = false;
  pane.dispatchEvent(new Event("focusin"));
  expect(takes).toBe(0);
  for (const name of [
    "focusin",
    "pointerdown",
    "click",
    "keydown",
    "paste",
    "beforeinput",
    "compositionstart",
  ]) {
    const before = takes;
    pane.dispatchEvent(name === "focusin" ? focus() : new Event(name));
    pane.dispatchEvent(focus());
    expect(takes).toBe(before + 1);
    await Bun.sleep(0);
  }
  stop();
  pane.dispatchEvent(new Event("click"));
  expect(takes).toBe(7);
});

test("Control attaches at its measured grid and only joins on return, View never opts in", async () => {
  const calls: unknown[] = [];
  const base: ConnectionClient = {
    connectionId: "local",
    generation: 1,
    serverRuntimeGeneration: 1,
    isCurrent: () => true,
    acceptsServerGeneration: () => true,
    call: async (_, params) => {
      calls.push(params);
      return { ok: true };
    },
  };
  let view = false;
  let opened = false;
  const client = paneControlClient(
    base,
    () => paneControlState(null, "p1", "phone", false, 0, { viewing: view }),
    undefined,
    undefined,
    () => {
      if (opened) return "join";
      opened = true;
      return "take";
    },
  );
  const grid = { terminal_id: "t1", cols: 82, rows: 67 };
  await client.call("terminal.attach", grid);
  await client.call("terminal.attach", grid);
  view = true;
  await client.call("terminal.attach", grid);
  expect(calls).toEqual([
    { ...grid, display: "take", preserve_size: false },
    { ...grid, display: "join", preserve_size: false },
    { ...grid, preserve_size: true },
  ]);
});
