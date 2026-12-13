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
