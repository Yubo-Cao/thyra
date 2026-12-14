import { expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import {
  appendHistory,
  compressAdaptivePayload,
  decompressPayload,
  HISTORY_BYTES,
  PRESET_DICT,
  thyraDictLzDecode,
  thyraDictLzEncode,
} from "./terminal-dict-lz";
import { decodeBinaryFrame } from "./terminal-binary";
import { TerminalFrameStream } from "./terminal-frame-stream";

test("preset matches the exact Swift dictionary, including trailing spaces", () => {
  expect(PRESET_DICT.length).toBe(1462);
  expect(new Bun.CryptoHasher("sha256").update(PRESET_DICT).digest("hex")).toBe(
    "06e03b02fd6fefc78619f93b370c2b0fc59dd91e50063eb6014b978d455c3c96",
  );
  expect(thyraDictLzEncode(Buffer.from("─".repeat(80))).length).toBe(4);
});

test("literal and overlapping short, medium and long tokens have exact distances and lengths", () => {
  const bytes = Uint8Array.of(
    2,
    0xe2,
    0x94,
    0x80,
    0x80,
    2,
    0xc2,
    0,
    2,
    0xf0,
    224,
    0,
    2,
  );
  expect(Buffer.from(thyraDictLzDecode(bytes)).toString()).toBe("─".repeat(80));
  const long = thyraDictLzDecode(
    Uint8Array.of(0xff, 255, 0, 0),
    Uint8Array.of(32),
  );
  expect(long.length).toBe(4099);
  expect(long.every((v) => v === 32)).toBe(true);
  for (const truncated of [
    [1, 7],
    [0x80],
    [0xc0, 0],
    [0xf0, 1, 0],
    [0xc0, 255, 255],
  ])
    expect(() => thyraDictLzDecode(Uint8Array.from(truncated))).toThrow();
  expect(() => thyraDictLzDecode(bytes, undefined, 239)).toThrow("too large");
});

test("rolling history amortizes repeated payloads, evicts oldest bytes, and can roll back", () => {
  const raw = Buffer.from(
    "build 07345: rebuilding packages/transport/src/RemotePTYSession.swift",
  );
  const first = appendHistory(undefined, raw);
  const before = thyraDictLzEncode(raw);
  const after = thyraDictLzEncode(raw, first);
  expect(after.length).toBeLessThan(before.length);
  expect(after.length).toBe(4);
  const latest = appendHistory(first, new Uint8Array(HISTORY_BYTES * 2));
  expect(latest.length).toBe(HISTORY_BYTES);
  expect(Buffer.from(thyraDictLzDecode(after, latest)).equals(raw)).toBe(false);
  expect(Buffer.from(thyraDictLzDecode(after, first)).equals(raw)).toBe(true);
});

test("deterministic round-trip fuzzing, including 64K ring wrap and adaptive size selection", () => {
  let state = 888;
  const next = () =>
    (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 24;
  let history = new Uint8Array(0);
  for (let i = 0; i < 140; i++) {
    const n =
      [0, 1, 2, 3, 4, 18, 19, 51, 52, 127, 128, 129, 4099, 65536, 99000][i] ??
      next() * 4;
    const data = Uint8Array.from(
      { length: n },
      () => next() & [255, 15, 3, 1][i % 4],
    );
    const encoded = thyraDictLzEncode(data, history);
    expect(Buffer.from(thyraDictLzDecode(encoded, history)).equals(data)).toBe(
      true,
    );
    const { payload, mode } = compressAdaptivePayload(data, history);
    const sizes = [
      n,
      deflateRawSync(data).length,
      encoded.length,
      deflateRawSync(encoded).length,
    ];
    expect(Number(mode)).toBe(sizes.indexOf(Math.min(...sizes)));
    expect(
      Buffer.from(decompressPayload(payload, mode, history)).equals(data),
    ).toBe(true);
    history = appendHistory(history, data);
  }
});

test("binary resume uses the acknowledged base's immutable history, resync resets it", () => {
  const messages: Uint8Array[] = [];
  const stream = new TerminalFrameStream(
    () => {
      throw Error("unexpected JSON");
    },
    {
      connectionId: "a",
      terminalId: "t",
      sendBinary: (b) => {
        messages.push(b);
      },
    },
  );
  const offer = (value: string) =>
    stream.offer(
      { rows: [value], tail: "\x1b[?7h" },
      { width: 100, height: 1, full: true },
    );
  try {
    stream.configure({ binary: true, encoding: "ansi" });
    offer("initial screen /Users/test/connection/session.json");
    const initial = decodeBinaryFrame(messages[0]);
    expect(initial.dict_reset).toBe(true);
    stream.ack(initial.frame_seq!);
    offer("missed by suspended socket");
    const base = stream.bases().find((b) => b.seq === initial.frame_seq)!;
    stream.discardViewport();
    stream.resume(base);
    offer("changed screen /Users/test/connection/session.json");
    const delta = decodeBinaryFrame(messages[2]);
    expect(delta.base_seq).toBe(initial.frame_seq);
    expect(delta.dict_reset).toBe(false);
    const decoded = decompressPayload(
      delta.payload,
      delta.compression,
      base.history,
    );
    expect(Buffer.from(decoded).toString()).toContain(
      "changed screen /Users/test/connection/session.json",
    );
    expect(stream.bases().at(-1)!.history).toEqual(
      appendHistory(base.history, decoded),
    );
    stream.resync();
    const full = decodeBinaryFrame(messages[3]);
    expect(full.dict_reset).toBe(true);
    expect(full.base_seq).toBeUndefined();
    expect(
      Buffer.from(decompressPayload(full.payload, full.compression)).toString(),
    ).toContain("changed screen");
  } finally {
    stream.dispose();
  }
});
