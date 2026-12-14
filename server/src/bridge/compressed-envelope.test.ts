import { describe, expect, test } from "bun:test";
import {
  brotliCompressSync,
  deflateRawSync,
  zstdCompressSync,
} from "node:zlib";
import {
  COMPRESSED_ENVELOPE_MAGIC,
  ENVELOPE_CODEC_BROTLI,
  ENVELOPE_CODEC_DEFLATE,
  ENVELOPE_CODEC_DICTLZ,
  ENVELOPE_CODEC_ZSTD,
  parseWireEncodings,
} from "../../../shared/wireCodec";
import {
  decodeCompressedEnvelope,
  encodeCompressedEnvelope,
} from "./compressed-envelope";
import { decodeBinaryFrame, encodeBinaryFrame } from "./terminal-binary";
import {
  compressAdaptivePayload,
  decompressPayload,
  thyraDictLzEncode,
} from "./terminal-dict-lz";
import { sendWebSocketMessage } from "./websocket-send";

describe("universal 0x03 compressed JSON envelope", () => {
  const sampleJson = JSON.stringify({
    id: "req-1",
    result: {
      panes: Array.from({ length: 30 }, (_, i) => ({
        pane_id: `w1:p${i}`,
        terminal_id: `term_${i}`,
        title: `Agent session ${i} — server/src/bridge/terminal-frame-stream.ts`,
        agent_status: i % 2 === 0 ? "running" : "idle",
      })),
    },
  });

  test("parses ?enc= query parameter cleanly", () => {
    expect([...parseWireEncodings("br, deflate, zstd, unknown")]).toEqual([
      "br",
      "deflate",
      "zstd",
    ]);
    expect(parseWireEncodings(null).size).toBe(0);
  });

  test("encodes and decodes brotli, zstd, deflate, and dictlz envelopes", () => {
    const brEnv = encodeCompressedEnvelope(
      sampleJson,
      new Set(["br", "deflate"]),
    )!;
    expect(brEnv[0]).toBe(COMPRESSED_ENVELOPE_MAGIC);
    expect(brEnv[1]).toBe(ENVELOPE_CODEC_BROTLI);
    expect(brEnv.byteLength).toBeLessThan(sampleJson.length / 4);
    expect(decodeCompressedEnvelope(brEnv)).toBe(sampleJson);

    const zstdEnv = encodeCompressedEnvelope(
      sampleJson,
      new Set(["zstd", "deflate"]),
    )!;
    expect(zstdEnv[0]).toBe(COMPRESSED_ENVELOPE_MAGIC);
    expect(zstdEnv[1]).toBe(ENVELOPE_CODEC_ZSTD);
    expect(zstdEnv.byteLength).toBeLessThan(sampleJson.length / 4);
    expect(decodeCompressedEnvelope(zstdEnv)).toBe(sampleJson);

    const defEnv = encodeCompressedEnvelope(sampleJson, new Set(["deflate"]))!;
    expect(defEnv[0]).toBe(COMPRESSED_ENVELOPE_MAGIC);
    expect(defEnv[1]).toBe(ENVELOPE_CODEC_DEFLATE);
    expect(decodeCompressedEnvelope(defEnv)).toBe(sampleJson);

    const dictBody = thyraDictLzEncode(Buffer.from(sampleJson, "utf8"));
    const dictEnv = new Uint8Array(dictBody.length + 2);
    dictEnv[0] = COMPRESSED_ENVELOPE_MAGIC;
    dictEnv[1] = ENVELOPE_CODEC_DICTLZ;
    dictEnv.set(dictBody, 2);
    expect(decodeCompressedEnvelope(dictEnv)).toBe(sampleJson);

    // Rejects unknown codec and truncated frames.
    expect(() =>
      decodeCompressedEnvelope(new Uint8Array([3, 99, 1, 2])),
    ).toThrow();
    expect(() => decodeCompressedEnvelope(new Uint8Array([3]))).toThrow();
  });

  test("sendWebSocketMessage selects 0x03 for iOS, WebRTC, and non-PMD sockets, while respecting clipboard hygiene", () => {
    const capture = (opts: {
      transport?: string;
      wireEncodings?: ReadonlySet<"zstd" | "br" | "deflate">;
      wsPerMessageDeflate?: boolean;
    }) => {
      const sent: Array<{ payload: string | Uint8Array; compress?: boolean }> =
        [];
      const ws = {
        transport: opts.transport,
        data: {
          wireEncodings: opts.wireEncodings,
          wsPerMessageDeflate: opts.wsPerMessageDeflate,
        },
        close() {},
        getBufferedAmount: () => 0,
        send(payload: string | Uint8Array, compress?: boolean) {
          sent.push({ payload, compress });
          return typeof payload === "string"
            ? payload.length
            : payload.byteLength;
        },
      };
      return { ws, sent };
    };

    // iOS (br,deflate): always uses 0x03 Brotli with ws compress=false.
    const ios = capture({
      wireEncodings: new Set(["br", "deflate"]),
      wsPerMessageDeflate: false,
    });
    sendWebSocketMessage(ios.ws, sampleJson, { cleanup() {}, context: "rpc" });
    expect(ios.sent[0]!.payload).toBeInstanceOf(Uint8Array);
    expect((ios.sent[0]!.payload as Uint8Array)[0]).toBe(
      COMPRESSED_ENVELOPE_MAGIC,
    );
    expect((ios.sent[0]!.payload as Uint8Array)[1]).toBe(ENVELOPE_CODEC_BROTLI);
    expect(ios.sent[0]!.compress).toBe(false);
    expect(decodeCompressedEnvelope(ios.sent[0]!.payload as Uint8Array)).toBe(
      sampleJson,
    );

    // WebRTC P2P (zstd,deflate): always uses 0x03 Zstd.
    const rtc = capture({
      transport: "rtc",
      wireEncodings: new Set(["zstd", "deflate"]),
      wsPerMessageDeflate: false,
    });
    sendWebSocketMessage(rtc.ws, sampleJson, { cleanup() {}, context: "rpc" });
    expect((rtc.sent[0]!.payload as Uint8Array)[0]).toBe(
      COMPRESSED_ENVELOPE_MAGIC,
    );
    expect((rtc.sent[0]!.payload as Uint8Array)[1]).toBe(ENVELOPE_CODEC_ZSTD);
    expect(decodeCompressedEnvelope(rtc.sent[0]!.payload as Uint8Array)).toBe(
      sampleJson,
    );

    // Browser WS with permessage-deflate: lets Bun's stateful PMD compress text.
    const webWs = capture({
      wireEncodings: new Set(["zstd", "deflate"]),
      wsPerMessageDeflate: true,
    });
    sendWebSocketMessage(webWs.ws, sampleJson, {
      cleanup() {},
      context: "rpc",
    });
    expect(typeof webWs.sent[0]!.payload).toBe("string");
    expect(webWs.sent[0]!.compress).toBe(true);

    // Clipboard payloads are NEVER compressed (neither 0x03 nor PMD).
    sendWebSocketMessage(ios.ws, sampleJson, {
      cleanup() {},
      context: "terminal-clipboard",
    });
    expect(typeof ios.sent[1]!.payload).toBe("string");
    expect(ios.sent[1]!.compress).toBe(false);
  });

  test("binary terminal 0x01 frames negotiate Brotli and Zstd outer codecs adaptively", () => {
    const screen = Buffer.from(
      "\x1b[?7l\x1b[H\x1b[2J" +
        Array.from(
          { length: 30 },
          (_, i) =>
            `\x1b[${i + 1};1H\x1b[32m✓\x1b[0m Read(server/src/bridge/terminal-frame-stream.ts) line ${i * 10} — Completed in ${i + 5}ms\x1b[K`,
        ).join(""),
      "utf8",
    );

    const brChoice = compressAdaptivePayload(
      screen,
      undefined,
      new Set(["br", "deflate"]),
    );
    expect(brChoice.outerCodec).toBe("br");
    const brWire = encodeBinaryFrame({
      connection_id: "local",
      terminal_id: "term_1",
      width: 100,
      height: 30,
      full: true,
      follow: true,
      frame_seq: 1,
      compression: brChoice.mode,
      outer_codec: brChoice.outerCodec,
      dict_reset: true,
      payload: brChoice.payload,
    })!;
    const brDecoded = decodeBinaryFrame(brWire);
    expect(brDecoded.outer_codec).toBe("br");
    expect(
      decompressPayload(
        brDecoded.payload,
        brDecoded.compression,
        undefined,
        brDecoded.outer_codec,
      ),
    ).toEqual(screen);

    const zstdChoice = compressAdaptivePayload(
      screen,
      undefined,
      new Set(["zstd", "deflate"]),
    );
    expect(zstdChoice.outerCodec).toBe("zstd");
    const zstdWire = encodeBinaryFrame({
      connection_id: "local",
      terminal_id: "term_1",
      width: 100,
      height: 30,
      full: true,
      follow: true,
      frame_seq: 2,
      compression: zstdChoice.mode,
      outer_codec: zstdChoice.outerCodec,
      dict_reset: true,
      payload: zstdChoice.payload,
    })!;
    const zstdDecoded = decodeBinaryFrame(zstdWire);
    expect(zstdDecoded.outer_codec).toBe("zstd");
    expect(
      decompressPayload(
        zstdDecoded.payload,
        zstdDecoded.compression,
        undefined,
        zstdDecoded.outer_codec,
      ),
    ).toEqual(screen);

    // Explicit sanity checks on raw codec helpers.
    expect(brotliCompressSync(screen).length).toBeLessThan(
      deflateRawSync(screen).length,
    );
    expect(zstdCompressSync(screen).length).toBeLessThan(
      deflateRawSync(screen).length,
    );
  });
});
