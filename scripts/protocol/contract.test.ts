import { expect, test } from "bun:test";
import document from "../../protocol/thyra.openrpc.json";
import preview from "../../clients/apple/Packages/ThyraKit/Tests/ThyraKitTests/Fixtures/terminal-preview.json";
import {
  terminalFrameText,
  terminalFrameRowUpdate,
} from "../../shared/terminalFrame";
import fixtures from "../../clients/apple/Packages/ThyraKit/Tests/ThyraKitTests/Fixtures/protocol.json";
import { componentValidator } from "./validate";

test("every published component compiles and the native fixtures validate", () => {
  for (const name of Object.keys(
    document.components.schemas,
  ) as (keyof typeof document.components.schemas)[])
    expect(componentValidator(name)).toBeFunction();
  for (const [name, payload] of [
    ["BridgeHello", fixtures.hello],
    ["RpcSuccess", fixtures.response],
    ["RpcFailure", fixtures.error],
    ["FrameAckNotification", fixtures.ack],
    ["ServerPush", fixtures.event],
    ["ServerPush", fixtures.full],
    ["ServerPush", fixtures.delta],
    ["ServerPush", fixtures.ansiFull],
    ["ServerPush", fixtures.ansiDelta],
  ] as const) {
    const validate = componentValidator(name);
    expect(validate(payload), JSON.stringify(validate.errors)).toBe(true);
  }
});
test("wire constraints reject invalid input, keys, row tuples and stream settings", () => {
  const key = componentValidator("TerminalKeyParams");
  expect(
    key({
      keys: [
        { key: "Char", char: "猫" },
        { key: "F", fn: 24 },
      ],
    }),
  ).toBe(true);
  for (const input of [
    [],
    [{ key: "Char" }],
    [{ key: "F", fn: 25 }],
    [{ key: "Enter", mods: 16 }],
  ])
    expect(key({ keys: input })).toBe(false);
  expect(componentValidator("ChangedRow")([1, "x", 2])).toBe(false);
  expect(componentValidator("ChangedRow")(["1", "x"])).toBe(false);
  expect(componentValidator("TerminalInputParams")({ data: "!" })).toBe(false);
  expect(
    componentValidator("TerminalStreamParams")({ encoding: "brotli" }),
  ).toBe(false);
  expect(
    componentValidator("TerminalStreamParams")({
      min_frame_interval_ms: 10001,
    }),
  ).toBe(false);
  expect(
    componentValidator("TerminalStreamParams")({
      encoding: "ansi",
      paused: true,
    }),
  ).toBe(true);
});

test("native preview frames validate and ANSI fixtures reproduce the row stream", () => {
  const frame = componentValidator("FrameMessage");
  for (const message of preview) expect(frame(message)).toBe(true);
  const full = fixtures.full.terminal;
  const rows = [...full.rows];
  rows[1] = "B";
  const text = (bytes: string) => Buffer.from(bytes, "base64").toString("utf8");
  expect(text(fixtures.ansiFull.terminal.bytes)).toBe(terminalFrameText(full));
  expect(terminalFrameRowUpdate(full, { rows, tail: full.tail })).toBe(
    text(fixtures.ansiDelta.terminal.bytes),
  );
});

test("display actions include passive reconnect and pin-safe activation", () => {
  const valid = componentValidator("TerminalDisplayParams");
  for (const action of ["pin", "take", "join", "release"])
    expect(valid({ pane_id: "p1", action, automatic: true })).toBe(true);
  expect(valid({ pane_id: "p1", action: "resize" })).toBe(false);
  expect(valid({ pane_id: "p1", action: "take", automatic: 1 })).toBe(false);
});

test("the microphone grant, control pushes and status share one contract", () => {
  const grant = componentValidator("TerminalRemoteMicParams");
  expect(grant({ terminal_id: "t" })).toBe(true);
  expect(grant({ terminal_id: "t", mode: "dictate", start: true })).toBe(true);
  expect(grant({ terminal_id: "t", mode: "other" })).toBe(false);
  const push = componentValidator("ServerPush");
  expect(push({ control: { type: "pause_connection" } })).toBe(true);
  expect(
    push({ control: { type: "remote_mic", channel: 4, code: 4100 } }),
  ).toBe(true);
  expect(push({ control: { type: "remote_mic" } })).toBe(false);
  expect(
    componentValidator("RemoteMicServerMessage")({
      type: "ready",
      source: "host",
    }),
  ).toBe(true);
  expect(
    componentValidator("RemoteMicStatus")({
      available: true,
      connections: ["local"],
      prepare: true,
    }),
  ).toBe(true);
});

test("attach supports retained rows and microphone preparation", () => {
  const attach = componentValidator("TerminalAttachParams");
  expect(
    attach({
      terminal_id: "t",
      preserve_size: true,
      frame_delta: true,
      resume_seq: 42,
      prepare_mic: true,
      delta_v2: true,
      chunk_bytes: 2048,
      binary: true,
      adaptive: true,
    }),
  ).toBe(true);
  expect(attach({ terminal_id: "t", resume_seq: "42" })).toBe(false);
  expect(attach({ terminal_id: "t", chunk_bytes: -1 })).toBe(false);
  expect(attach({ terminal_id: "t", chunk_bytes: 100000 })).toBe(false);
  expect(
    componentValidator("ByteFrame")({
      terminal_id: "t",
      width: 80,
      height: 24,
      full: true,
      bytes: "aGk=",
      frame_seq: 1,
      chunk_index: 0,
      chunk_total: 4,
    }),
  ).toBe(true);
});

test("native layout and link responses accept fractional cells and a null OSC 8 target", () => {
  expect(
    componentValidator("Rect")({ x: 0, y: 1, width: 80.5, height: 23 }),
  ).toBe(true);
  expect(
    componentValidator("TerminalLinkResolveResult")({
      uri: null,
      url: null,
      regions: [],
    }),
  ).toBe(true);
});

test("notification alerts, badge updates and typed actions share the wire contract", () => {
  const valid = componentValidator("ServerPush");
  const envelope = { profile_id: "profile", badge: 1 };
  expect(valid(envelope)).toBe(true);
  const notice = { id: "id", title: "Agent", body: "Proceed?" };
  for (const kind of [
    "agent_finished",
    "agent_needs_approval",
    "agent_needs_input",
    "message",
  ])
    expect(valid({ ...envelope, notification: { ...notice, kind } })).toBe(
      true,
    );
  expect(
    valid({ ...envelope, notification: { ...notice, kind: "other" } }),
  ).toBe(false);
  const params = componentValidator("PaneNotificationActionParams");
  expect(
    params({ pane_id: "p", notification_id: "id", action: "approve" }),
  ).toBe(true);
  expect(
    params({ pane_id: "p", notification_id: "id", action: "always" }),
  ).toBe(false);
});

test("native callers launch configured hosts and follow their transcripts", () => {
  const launch = componentValidator("LauncherLaunchParams");
  expect(
    launch({ agent: "claude", view: "gui", path: "~", workspace_id: "w" }),
  ).toBe(true);
  expect(launch({ agent: "other", path: "~" })).toBe(false);
  expect(
    componentValidator("AgentSessionSubscribeResult")({
      info: { pane_id: "p", status: "idle", kind: "codex" },
      items: [{ id: "1", type: "assistant", text: "Ready" }],
      approvals: [],
      seq: 1,
    }),
  ).toBe(true);
});

test("draft targets, writes, and cross-device updates", () => {
  const target = {
    pane_id: "p",
    terminal_id: "t",
    terminal_created_ms: 123,
    kind: "agent",
  };
  const write = {
    ...target,
    client_id: "phone",
    text: "hello",
    images: [{ ref: 1, path: "/tmp/image" }],
  };
  const result = {
    ...target,
    text: "",
    images: [],
    revision: 2,
    updated_at: 235,
  };
  expect(componentValidator("DraftGetParams")(target)).toBe(true);
  expect(componentValidator("DraftSetParams")(write)).toBe(true);
  expect(componentValidator("DraftGetResult")(result)).toBe(true);
  expect(
    componentValidator("DraftChangedEvent")({ ...result, client_id: "phone" }),
  ).toBe(true);
  expect(
    componentValidator("DraftSetParams")({ ...write, kind: "shell" }),
  ).toBe(false);
  expect(componentValidator("DraftChangedEvent")(result)).toBe(false);
});
