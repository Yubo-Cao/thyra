import { expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import {
  decodeBinaryAck,
  decodeBinaryFrame,
  encodeBinaryAck,
  encodeBinaryFrame,
  type BinaryFrame,
} from "./terminal-binary";
import { decompressPayload, thyraDictLzEncode } from "./terminal-dict-lz";
import { TerminalFrameStream } from "./terminal-frame-stream";
import {
  sendWebSocketMessage,
  WS_COALESCE_LIMIT_BYTES,
} from "./websocket-send";

const frame: BinaryFrame = {
  connection_id: "c",
  terminal_id: "t",
  width: 257,
  height: 48,
  full: true,
  follow: true,
  frame_seq: 0x01020304,
  base_seq: 0xffffffff,
  mouse_reporting: true,
  link_frame: "a",
  dict_reset: true,
  chunk_index: 0,
  chunk_total: 2,
  compression: 0,
  payload: Uint8Array.of(10),
};

test("binary envelope is big-endian, with ext before dimensions and link after chunks", () => {
  const wire = encodeBinaryFrame(frame)!;
  expect([...wire]).toEqual([
    1, 0xf3, 7, 1, 1, 0, 48, 1, 99, 1, 116, 1, 2, 3, 4, 255, 255, 255, 255, 0,
    0, 0, 2, 1, 97, 10,
  ]);
  for (let n = 0; n < wire.length - 1; n++)
    expect(() => decodeBinaryFrame(wire.subarray(0, n))).toThrow();
  const plain = encodeBinaryFrame({
    connection_id: "",
    terminal_id: "id",
    full: false,
    width: 4,
    height: 5,
    compression: 0,
    payload: new Uint8Array(0),
  })!;
  expect([...plain]).toEqual([1, 0, 0, 4, 0, 5, 0, 2, 105, 100]);
});

test("all four compression modes round-trip with UTF-8 ids, link, cursor and chunks", () => {
  const raw = Buffer.from("\x1b[?7l╭" + "─".repeat(76) + "╮\x1b[?7h\x1b[?25l");
  const dict = thyraDictLzEncode(raw);
  const modes = [raw, deflateRawSync(raw), dict, deflateRawSync(dict)];
  for (const compression of [0, 1, 2, 3] as const) {
    const input = {
      ...frame,
      connection_id: "西",
      terminal_id: "🙂",
      link_frame: "π:1",
      compression,
      payload: modes[compression],
    };
    const wire = encodeBinaryFrame(input)!;
    const decoded = decodeBinaryFrame(wire);
    expect({ ...decoded, payload: undefined }).toEqual({
      ...input,
      payload: undefined,
    });
    expect(
      Buffer.from(
        decompressPayload(decoded.payload, decoded.compression),
      ).equals(raw),
    ).toBe(true);
  }
});

test("sequenced binary sends bypass repaint coalescing and per-message compression", () => {
  const bytes = encodeBinaryFrame({ ...frame, payload: new Uint8Array(512) })!;
  const sent: unknown[] = [];
  const ws = {
    close() {},
    getBufferedAmount: () => WS_COALESCE_LIMIT_BYTES + 1,
    send(payload: string | Uint8Array, compress?: boolean) {
      sent.push([payload, compress]);
      return -1;
    },
  };
  expect(
    sendWebSocketMessage(ws, bytes, { cleanup: () => {}, coalesceKey: "old" }),
  ).toBe(true);
  expect(sent).toEqual([[bytes, false]]);
});

test("compact acks have strict lengths and optional u32 fields", () => {
  const ack = {
    connection_id: "c",
    terminal_id: "t",
    seq: 0x01020304,
    connection_generation: 0xffffffff,
    resync: true,
  };
  const wire = encodeBinaryAck(ack)!;
  expect([...wire]).toEqual([
    2, 7, 1, 2, 3, 4, 255, 255, 255, 255, 1, 99, 1, 116,
  ]);
  expect(decodeBinaryAck(wire)).toEqual(ack);
  for (let n = 0; n < wire.length; n++)
    expect(decodeBinaryAck(wire.subarray(0, n))).toBeNull();
  const reset = { connection_id: "local", terminal_id: "term-1", resync: true };
  expect(decodeBinaryAck(encodeBinaryAck(reset)!)).toEqual(reset);
  expect(decodeBinaryAck(Uint8Array.of(2, 8, 0, 0))).toBeNull();
  expect(decodeBinaryAck(Uint8Array.of(2, 1, 0, 1, 0xff))).toBeNull();
  expect(decodeBinaryAck(Uint8Array.of(2, 1, 0, 0, 1))).toBeNull();
  expect(encodeBinaryAck({ ...ack, seq: 2 ** 32 })).toBeNull();
});

test("oversize IDs, graphics and history keep JSON and the next binary frame resets its dictionary", () => {
  for (const key of ["connection_id", "terminal_id", "link_frame"])
    expect(encodeBinaryFrame({ ...frame, [key]: "🙂".repeat(64) })).toBeNull();
  const json: Record<string, unknown>[] = [];
  const binary: Uint8Array[] = [];
  const stream = new TerminalFrameStream((f) => json.push(f), {
    connectionId: "c",
    terminalId: "t",
    sendBinary: (b) => {
      binary.push(b);
    },
  });
  try {
    stream.configure({ binary: true });
    const meta = { width: 80, height: 1, full: true };
    const parts = { rows: ["ok"], tail: "\x1b[?7h" };
    const history = { revision: 1, top: 0, total: 1, cols: 80, rows: 1 };
    const graphics = { assets: [], placements: [] };
    stream.offer(parts, meta);
    stream.offer(parts, { ...meta, history });
    stream.offer(parts, { ...meta, graphics });
    stream.offer(parts, meta);
    expect(json).toHaveLength(2);
    expect(json[0]).toMatchObject({ history, bytes: "" });
    expect(json[1]).toMatchObject({ graphics, bytes: "" });
    expect(binary).toHaveLength(2);
    expect(decodeBinaryFrame(binary[1])).toMatchObject({
      base_seq: json[1].frame_seq,
      dict_reset: true,
    });
  } finally {
    stream.dispose();
  }
});
