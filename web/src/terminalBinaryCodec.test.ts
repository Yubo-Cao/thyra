import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import {
  decodeCompressedEnvelope as serverDecodeCompressedEnvelope,
  encodeCompressedEnvelope as serverEncodeCompressedEnvelope,
} from "../../server/src/bridge/compressed-envelope";
import {
  decodeBinaryAck,
  encodeBinaryFrame,
} from "../../server/src/bridge/terminal-binary";
import {
  appendHistory as serverAppendHistory,
  compressAdaptivePayload,
  thyraDictLzEncode,
} from "../../server/src/bridge/terminal-dict-lz";
import { decodeThyraAdpcmToWav } from "../../server/src/voice/adpcm";
import { inflateRaw } from "../../shared/inflateRaw";
import { TERMINAL_DICT_V1_BYTES } from "../../shared/terminalDictV1";
import {
  decodeBinaryTerminalFrame,
  decodeCompressedEnvelope,
  decompressTerminalPayload,
  encodeBinaryTerminalAck,
  encodeCompressedEnvelopeSync,
  TerminalBinaryStreamDecoder,
  TerminalUtf8Stream,
  thyraDictLzDecode,
} from "./terminalBinaryCodec";
import { encodeVoiceAdpcm } from "./voice/adpcm";

describe("TERMINAL_DICT_V1_BYTES canonical parity", () => {
  test("matches shared/terminal-dict-v1.txt bit-for-bit", () => {
    const fileBytes = readFileSync(
      new URL("../../shared/terminal-dict-v1.txt", import.meta.url),
    );
    expect(TERMINAL_DICT_V1_BYTES.length).toBe(fileBytes.length);
    expect(Buffer.from(TERMINAL_DICT_V1_BYTES).equals(fileBytes)).toBe(true);
    const sha256 = createHash("sha256")
      .update(TERMINAL_DICT_V1_BYTES)
      .digest("hex");
    expect(sha256).toBe(
      "06e03b02fd6fefc78619f93b370c2b0fc59dd91e50063eb6014b978d455c3c96",
    );
  });
});

describe("shared/inflateRaw", () => {
  test("inflates empty, stored, fixed, dynamic, and overlapping DEFLATE streams", () => {
    const cases: Array<{ name: string; data: Uint8Array; level?: number }> = [
      { name: "empty", data: new Uint8Array(0) },
      { name: "single byte", data: new Uint8Array([42]) },
      {
        name: "stored uncompressed block",
        data: new TextEncoder().encode(
          "Hello uncompressed stored block! ".repeat(20),
        ),
        level: 0,
      },
      {
        name: "fixed huffman short ANSI",
        data: new TextEncoder().encode("\x1b[1;1H\x1b[32mhello\x1b[0m\x1b[K"),
      },
      {
        name: "dynamic huffman repetitive terminal grid",
        data: new TextEncoder().encode(
          Array.from(
            { length: 80 },
            (_, i) =>
              `\x1b[${i + 1};1H\x1b[38;2;120;200;255m╭── line ${i} ────────────╮\x1b[0m\x1b[K`,
          ).join(""),
        ),
      },
      {
        name: "overlapping run-length repetition",
        data: new Uint8Array(12000).fill(0x41),
      },
      {
        name: "pseudo-random high entropy",
        data: Uint8Array.from(
          { length: 8192 },
          (_, i) => (i * 1103515245 + 12345) >>> 16,
        ),
      },
    ];

    for (const c of cases) {
      const deflated = deflateRawSync(
        c.data,
        c.level !== undefined ? { level: c.level } : undefined,
      );
      const inflated = inflateRaw(deflated);
      expect(Buffer.from(inflated).equals(Buffer.from(c.data))).toBe(true);
    }
  });

  test("enforces maxOutput bound against zip bombs", () => {
    const big = new Uint8Array(4096).fill(0x58);
    const deflated = deflateRawSync(big);
    expect(() => inflateRaw(deflated, 1024)).toThrow(
      "DEFLATE output too large",
    );
  });
});

describe("web/src/terminalBinaryCodec server interop", () => {
  test("decodes all 4 compression modes produced by server encoder", () => {
    const samples = [
      "a", // mode 0 raw (tiny)
      "\x1b[38;2;180;190;254m╭──────────────────────────╮\x1b[0m", // dict matches
      Array.from(
        { length: 40 },
        (_, i) =>
          `\x1b[${i + 1};1H\x1b[32m✓\x1b[0m Read(server/src/file${i}.ts) 12ms\x1b[K`,
      ).join(""),
    ];

    for (const text of samples) {
      const raw = new TextEncoder().encode(text);
      const dict = thyraDictLzEncode(raw);
      const byMode: Array<[0 | 1 | 2 | 3, Uint8Array]> = [
        [0, raw],
        [1, deflateRawSync(raw)],
        [2, dict],
        [3, deflateRawSync(dict)],
      ];
      for (const [mode, payload] of byMode) {
        const out = decompressTerminalPayload(payload, mode);
        expect(new TextDecoder().decode(out)).toBe(text);
      }
    }
  });

  test("decodes binary 0x01 frames with synchronized rolling dictionary across chunks and JSON fallback", () => {
    const decoder = new TerminalBinaryStreamDecoder();
    let serverHistory: Uint8Array | undefined;

    const sendBinary = (
      seq: number,
      baseSeq: number | undefined,
      full: boolean,
      text: string,
      opts: {
        chunk_index?: number;
        chunk_total?: number;
        dictReset?: boolean;
      } = {},
    ) => {
      const raw = new TextEncoder().encode(text);
      const dictHistory =
        opts.dictReset || baseSeq === undefined ? undefined : serverHistory;
      const { mode, payload } = compressAdaptivePayload(raw, dictHistory);
      const wire = encodeBinaryFrame({
        connection_id: "local",
        terminal_id: "term_1",
        width: 100,
        height: 40,
        full,
        follow: true,
        mouse_reporting: true,
        frame_seq: seq,
        ...(baseSeq !== undefined ? { base_seq: baseSeq } : {}),
        ...(opts.chunk_index !== undefined
          ? { chunk_index: opts.chunk_index, chunk_total: opts.chunk_total }
          : {}),
        link_frame: "lf1",
        history: { revision: 107732, top: 12, total: 240, cols: 100, rows: 40 },
        compression: mode,
        dict_reset: !dictHistory,
        payload,
      });
      expect(wire).not.toBeNull();
      serverHistory = serverAppendHistory(dictHistory, raw);
      const parsed = decodeBinaryTerminalFrame(wire!);
      expect(parsed.connection_id).toBe("local");
      expect(parsed.terminal_id).toBe("term_1");
      expect(parsed.mouse_reporting).toBe(true);
      expect(parsed.link_frame).toBe("lf1");
      expect(parsed.history).toEqual({
        revision: 107732,
        top: 12,
        total: 240,
        cols: 100,
        rows: 40,
      });
      return decoder.decode({
        full: parsed.full,
        frame_seq: parsed.frame_seq,
        base_seq: parsed.base_seq,
        chunk_index: parsed.chunk_index,
        chunk_total: parsed.chunk_total,
        compression: parsed.compression,
        dict_reset: parsed.dict_reset,
        binary_payload: parsed.payload,
      });
    };

    // Progressive 2-chunk full frame
    const f1 = sendBinary(1, undefined, true, "\x1b[2J\x1b[40;1H❯ prompt", {
      chunk_index: 0,
      chunk_total: 2,
    });
    expect(f1).toEqual({
      kind: "frame",
      seq: 1,
      text: "\x1b[2J\x1b[40;1H❯ prompt",
      incremental: false,
      complete: false,
    });

    const f2 = sendBinary(2, 1, false, "\x1b[1;1Htop banner ──────────────", {
      chunk_index: 1,
      chunk_total: 2,
    });
    expect(f2).toEqual({
      kind: "frame",
      seq: 2,
      text: "\x1b[1;1Htop banner ──────────────",
      incremental: true,
      complete: true,
    });

    // Delta reusing rolling dictionary from frames 1 & 2
    const f3 = sendBinary(
      3,
      2,
      false,
      "\x1b[40;10Hhello top banner ──────────────",
    );
    expect(f3).toEqual({
      kind: "frame",
      seq: 3,
      text: "\x1b[40;10Hhello top banner ──────────────",
      incremental: true,
      complete: true,
    });

    // JSON fallback frame (e.g. history/graphics) clears dictionary; next binary sets dict_reset
    const jsonBytes = Buffer.from("\x1b[2;1Hhistory overlay", "utf8").toString(
      "base64",
    );
    const f4 = decoder.decode({
      full: false,
      frame_seq: 4,
      base_seq: 3,
      bytes: jsonBytes,
    });
    expect(f4).toEqual({
      kind: "frame",
      seq: 4,
      text: "\x1b[2;1Hhistory overlay",
      incremental: true,
      complete: true,
    });
    serverHistory = undefined;

    // Next binary frame after JSON fallback carries dict_reset: true
    const f5 = sendBinary(5, 4, false, "\x1b[40;15Hresumed after json", {
      dictReset: true,
    });
    expect(f5).toEqual({
      kind: "frame",
      seq: 5,
      text: "\x1b[40;15Hresumed after json",
      incremental: true,
      complete: true,
    });

    // Gap triggers resync, suppresses duplicate resync during backoff, recovers on full frame
    const gap = decoder.decode(
      {
        full: false,
        frame_seq: 8,
        base_seq: 7,
        compression: 0,
        binary_payload: new Uint8Array([65]),
      },
      1000,
    );
    expect(gap).toEqual({ kind: "resync" });
    expect(decoder.awaitingResync).toBe(true);

    const suppressed = decoder.decode(
      {
        full: false,
        frame_seq: 9,
        base_seq: 8,
        compression: 0,
        binary_payload: new Uint8Array([66]),
      },
      1500,
    );
    expect(suppressed).toEqual({ kind: "none" });

    const recovered = sendBinary(
      10,
      undefined,
      true,
      "\x1b[2J\x1b[Hfresh full",
    );
    expect(recovered).toEqual({
      kind: "frame",
      seq: 10,
      text: "\x1b[2J\x1b[Hfresh full",
      incremental: false,
      complete: true,
    });
    expect(decoder.awaitingResync).toBe(false);
  });

  test("an undecodable full repaint switches to JSON without a resync loop", () => {
    const decoder = new TerminalBinaryStreamDecoder();
    const bad = {
      full: true,
      frame_seq: 20,
      compression: 2 as const,
      binary_payload: Uint8Array.of(128),
    };
    expect(decoder.decode(bad, 0)).toEqual({ kind: "resync" });
    expect(decoder.needsJsonResync).toBe(true);
    expect(decoder.decode(bad, 5)).toEqual({ kind: "none" });
    expect(
      decoder.decode({ full: true, frame_seq: 22, bytes: btoa("fresh") }, 10),
    ).toMatchObject({ kind: "frame", text: "fresh", incremental: false });
    expect(decoder.awaitingResync).toBe(false);
    expect(decoder.needsJsonResync).toBe(false);
  });

  test("encodes compact binary 0x02 ack decoded identically by server", () => {
    const wire = encodeBinaryTerminalAck({
      connection_id: "local",
      terminal_id: "term_42",
      seq: 12345,
      connection_generation: 7,
    });
    expect(wire).not.toBeNull();
    expect(wire!.byteLength).toBeLessThan(32);
    const decoded = decodeBinaryAck(wire!);
    expect(decoded).toEqual({
      connection_id: "local",
      terminal_id: "term_42",
      seq: 12345,
      connection_generation: 7,
    });
  });

  test("rejects malformed DictLZ payloads cleanly", () => {
    expect(() => thyraDictLzDecode(new Uint8Array([0x80]))).toThrow();
    expect(() => thyraDictLzDecode(new Uint8Array([0x05, 1, 2]))).toThrow();
  });

  test("decodes server-encoded Zstandard 0x01 binary terminal frames end-to-end", () => {
    const screen =
      "\x1b[?7l\x1b[H\x1b[2J" +
      Array.from(
        { length: 28 },
        (_, i) =>
          `\x1b[${i + 1};1H\x1b[32m✓\x1b[0m Read(web/src/terminalBinaryCodec.ts) line ${i * 12} — 中文测试 ${i}\x1b[K`,
      ).join("");
    const raw = new TextEncoder().encode(screen);
    const { mode, outerCodec, payload } = compressAdaptivePayload(
      raw,
      undefined,
      new Set(["zstd", "deflate"]),
    );
    expect(outerCodec).toBe("zstd");
    const wire = encodeBinaryFrame({
      connection_id: "local",
      terminal_id: "term_z",
      width: 100,
      height: 28,
      full: true,
      follow: true,
      frame_seq: 1,
      compression: mode,
      outer_codec: outerCodec,
      dict_reset: true,
      payload,
    })!;
    const parsed = decodeBinaryTerminalFrame(wire);
    expect(parsed.outer_codec).toBe("zstd");
    const streamDecoder = new TerminalBinaryStreamDecoder();
    const res = streamDecoder.decode({
      full: parsed.full,
      frame_seq: parsed.frame_seq,
      compression: parsed.compression,
      outer_codec: parsed.outer_codec,
      dict_reset: parsed.dict_reset,
      binary_payload: parsed.payload,
    });
    expect(res).toEqual({
      kind: "frame",
      seq: 1,
      text: screen,
      incremental: false,
      complete: true,
    });
  });

  test("round-trips bidirectional 0x03 compressed JSON envelopes between server and web", () => {
    const json = JSON.stringify({
      id: "rpc-42",
      result: {
        messages: Array.from({ length: 40 }, (_, i) => ({
          role: i % 2 === 0 ? "user" : "assistant",
          text: `Message ${i}: Zstandard and Deflate envelope compression over WebRTC P2P — 日本語/中文`,
        })),
      },
    });
    const zstdWire = serverEncodeCompressedEnvelope(
      json,
      new Set(["zstd", "deflate"]),
    )!;
    expect(zstdWire[0]).toBe(3);
    expect(zstdWire.byteLength).toBeLessThan(json.length / 4);
    expect(decodeCompressedEnvelope(zstdWire)).toBe(json);

    const deflateWire = serverEncodeCompressedEnvelope(
      json,
      new Set(["deflate"]),
    )!;
    expect(decodeCompressedEnvelope(deflateWire)).toBe(json);

    // Client -> Server WebRTC synchronous outgoing compression.
    const outbound = encodeCompressedEnvelopeSync(json)!;
    expect(outbound[0]).toBe(3);
    expect(outbound.byteLength).toBeLessThan(json.length / 2);
    expect(serverDecodeCompressedEnvelope(outbound)).toBe(json);
  });
});

describe("web/src/voice/adpcm server interop", () => {
  test("encodes 16 kHz audio ~4:1 smaller than WAV and decodes cleanly on server", () => {
    const sampleCount = 16000; // 1 second
    const samples = new Float32Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      samples[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / 16000);
    }
    const adpcm = encodeVoiceAdpcm(samples);
    const wavBytes = 44 + sampleCount * 2;
    expect(adpcm.byteLength).toBe(16 + (sampleCount >> 1));
    expect(wavBytes / adpcm.byteLength).toBeGreaterThan(3.9);

    const decodedWav = decodeThyraAdpcmToWav(adpcm);
    expect(decodedWav.byteLength).toBe(wavBytes);
    expect(new TextDecoder().decode(decodedWav.subarray(0, 4))).toBe("RIFF");
    expect(new TextDecoder().decode(decodedWav.subarray(8, 12))).toBe("WAVE");
  });
});

describe("returning to a cached terminal", () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  const first = {
    full: true,
    frame_seq: 1,
    binary_payload: encode("original screen"),
  };
  const delta = {
    full: false,
    frame_seq: 2,
    base_seq: 1,
    binary_payload: encode(" patch"),
  };

  test("resume restores the rolling dictionary and replays exactly once on a matching delta", () => {
    const decoder = new TerminalBinaryStreamDecoder();
    decoder.decode(first);
    decoder.decode(delta);
    const base = decoder.checkpoint()!;
    decoder.reset();
    const reopened = new TerminalBinaryStreamDecoder();
    reopened.resume(base);
    const change = encode("original screen patch");
    expect(
      reopened.decode({
        full: false,
        frame_seq: 3,
        base_seq: 2,
        compression: 2,
        binary_payload: thyraDictLzEncode(change, change),
      }),
    ).toMatchObject({
      kind: "frame",
      incremental: false,
      text: "original screen patchoriginal screen patch",
    });
    expect(
      reopened.decode({ ...delta, frame_seq: 4, base_seq: 3 }),
    ).toMatchObject({
      kind: "frame",
      incremental: true,
      text: " patch",
    });
    expect(reopened.checkpoint()?.seq).toBe(4);
  });

  test("an unchanged grid needs only its confirmation, and a cache miss supersedes replay", () => {
    const decoder = new TerminalBinaryStreamDecoder();
    decoder.decode(first);
    const base = decoder.checkpoint()!;
    decoder.resume(base);
    expect(
      decoder.decode({ ...delta, binary_payload: encode("") }),
    ).toMatchObject({
      incremental: false,
      text: "original screen",
    });
    decoder.resume(base);
    expect(
      decoder.decode({
        ...first,
        frame_seq: 5,
        binary_payload: encode("replacement"),
      }),
    ).toMatchObject({
      incremental: false,
      text: "replacement",
    });
    decoder.resume(base);
    expect(decoder.decode({ ...delta, base_seq: 0 }).kind).toBe("resync");
    expect(decoder.checkpoint()).toBeNull();
  });

  test("partial, lost and over-budget repaints have no reusable base", () => {
    const decoder = new TerminalBinaryStreamDecoder();
    decoder.decode({ ...first, chunk_index: 0, chunk_total: 2 });
    expect(decoder.checkpoint()).toBeNull();
    decoder.decode(first);
    decoder.markLost();
    expect(decoder.checkpoint()).toBeNull();
    decoder.decode(first);
    const big = decoder.decode({
      ...delta,
      binary_payload: encode("a".repeat(128 * 1024)),
    });
    expect(big.kind).toBe("frame");
    expect(decoder.checkpoint()).toBeNull();
    decoder.decode(first);
    expect(decoder.checkpoint()?.seq).toBe(1);
  });
});

describe("characters split across frames", () => {
  // CJK (3 bytes), accented Latin (2), emoji (4) and a ZWJ sequence.
  const text = "终端输出 café 🎉 👩\u200d💻 done";
  const bytes = new TextEncoder().encode(text);
  const base64 = (part: Uint8Array) => btoa(String.fromCharCode(...part));

  test("decodes the same text at every split point", () => {
    for (let cut = 0; cut <= bytes.length; cut++) {
      const stream = new TerminalUtf8Stream();
      const decoded =
        stream.decode(bytes.subarray(0, cut)) +
        stream.decode(bytes.subarray(cut));
      expect(decoded).toBe(text);
      expect(stream.pending.length).toBe(0);
    }
  });

  test("decodes the same text split into three frames anywhere", () => {
    for (let a = 0; a <= bytes.length; a++)
      for (let b = a; b <= bytes.length; b++) {
        const stream = new TerminalUtf8Stream();
        const decoded =
          stream.decode(bytes.subarray(0, a)) +
          stream.decode(bytes.subarray(a, b)) +
          stream.decode(bytes.subarray(b));
        if (decoded !== text) throw new Error(`split at ${a}, ${b}`);
      }
  });

  test("holds back only the incomplete character", () => {
    const stream = new TerminalUtf8Stream();
    // "终" is e7 bb 88; "🎉" is f0 9f 8e 89.
    expect(stream.decode(new Uint8Array([0x61, 0xe7, 0xbb]))).toBe("a");
    expect([...stream.pending]).toEqual([0xe7, 0xbb]);
    expect(stream.decode(new Uint8Array([0x88, 0xf0, 0x9f, 0x8e]))).toBe("终");
    expect(stream.decode(new Uint8Array([0x89]))).toBe("🎉");
    // Bytes no character starts with decode as U+FFFD at once.
    expect(stream.decode(new Uint8Array([0x62, 0xff]))).toBe("b\ufffd");
    expect(stream.decode(new Uint8Array([0x80, 0x63]))).toBe("\ufffdc");
    expect(stream.pending.length).toBe(0);
  });

  test("a sequenced stream joins binary and JSON frames; a repaint drops the tail", () => {
    for (let cut = 1; cut < bytes.length; cut++) {
      const decoder = new TerminalBinaryStreamDecoder();
      const first = decoder.decode({
        full: true,
        frame_seq: 1,
        binary_payload: bytes.subarray(0, cut),
      });
      const second = decoder.decode({
        full: false,
        frame_seq: 2,
        base_seq: 1,
        bytes: base64(bytes.subarray(cut)),
      });
      if (first.kind !== "frame" || second.kind !== "frame")
        throw new Error("expected frames");
      if (first.text + second.text !== text) throw new Error(`cut ${cut}`);
    }
    const decoder = new TerminalBinaryStreamDecoder();
    decoder.decode({
      full: true,
      frame_seq: 1,
      binary_payload: new Uint8Array([0x61, 0xe7, 0xbb]),
    });
    expect(
      decoder.decode({
        full: true,
        frame_seq: 2,
        binary_payload: new Uint8Array([0x88, 0x62]),
      }),
    ).toMatchObject({ kind: "frame", text: "\ufffdb" });
  });

  test("a checkpoint resumes with the pending bytes", () => {
    const decoder = new TerminalBinaryStreamDecoder();
    decoder.decode({
      full: true,
      frame_seq: 1,
      binary_payload: new Uint8Array([0x24, 0x20, 0xe7]),
    });
    const base = decoder.checkpoint()!;
    expect(base.repaint).toBe("$ ");
    expect([...base.pending]).toEqual([0xe7]);
    const reopened = new TerminalBinaryStreamDecoder();
    reopened.resume(base);
    expect(
      reopened.decode({
        full: false,
        frame_seq: 2,
        base_seq: 1,
        binary_payload: new Uint8Array([0xbb, 0x88]),
      }),
    ).toMatchObject({ kind: "frame", incremental: false, text: "$ 终" });
    reopened.markLost();
    expect(
      reopened.decode({
        full: true,
        frame_seq: 3,
        binary_payload: new Uint8Array([0x88]),
      }),
    ).toMatchObject({ kind: "frame", text: "\ufffd" });
  });
});
