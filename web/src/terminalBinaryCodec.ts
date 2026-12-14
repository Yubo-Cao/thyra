/**
 * Browser-safe binary terminal frame codec, ThyraDictLZ v1 decoder, and
 * stateful ANSI/binary stream decoder for delta-v2 + adaptive compression.
 * Wire-compatible with `server/src/bridge/terminal-binary.ts` and
 * `server/src/bridge/terminal-dict-lz.ts`.
 */

import { inflateRaw } from "../../shared/inflateRaw";
import { TERMINAL_DICT_V1_BYTES } from "../../shared/terminalDictV1";
import { TERMINAL_RESYNC_RETRY_MS } from "./terminalFrameDecoder";

export type TerminalCompression = 0 | 1 | 2 | 3;

export const TERMINAL_HISTORY_BYTES = 16384;
export const MAX_BINARY_TERMINAL_OUTPUT = 2 * 1024 * 1024;
const MAX_RESYNC_RETRY_MS = 16000;
const EMPTY = new Uint8Array(0);
const utf8Encode = new TextEncoder();
const utf8Strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const utf8Lossy = new TextDecoder("utf-8");

export interface DecodedBinaryTerminalHistory {
  revision: number;
  top: number;
  total: number;
  cols: number;
  rows: number;
}

export interface DecodedBinaryTerminalFrame {
  connection_id: string;
  terminal_id: string;
  width: number;
  height: number;
  full: boolean;
  follow: boolean;
  mouse_reporting: boolean;
  dict_reset: boolean;
  compression: TerminalCompression;
  frame_seq?: number;
  base_seq?: number;
  chunk_index?: number;
  chunk_total?: number;
  link_frame?: string;
  history?: DecodedBinaryTerminalHistory;
  payload: Uint8Array;
}

export interface BinaryTerminalAck {
  connection_id: string;
  terminal_id: string;
  seq?: number;
  resync?: boolean;
  connection_generation?: number;
}

function fits(n: number, max: number): boolean {
  return Number.isInteger(n) && n >= 0 && n <= max;
}

function validU32(n?: number): boolean {
  return n === undefined || fits(n, 0xffff_ffff);
}

class BinaryReader {
  offset = 0;
  private readonly view: DataView;

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  byte(): number {
    if (this.offset >= this.bytes.length) {
      throw new Error("Truncated binary terminal frame");
    }
    return this.view.getUint8(this.offset++);
  }

  u16(): number {
    if (this.offset + 2 > this.bytes.length) {
      throw new Error("Truncated binary terminal frame");
    }
    const n = this.view.getUint16(this.offset);
    this.offset += 2;
    return n;
  }

  u32(): number {
    if (this.offset + 4 > this.bytes.length) {
      throw new Error("Truncated binary terminal frame");
    }
    const n = this.view.getUint32(this.offset);
    this.offset += 4;
    return n;
  }

  text(): string {
    const length = this.byte();
    const start = this.offset;
    this.offset += length;
    if (this.offset > this.bytes.length) {
      throw new Error("Truncated terminal identifier");
    }
    return utf8Strict.decode(this.bytes.subarray(start, this.offset));
  }
}

/** Parse a Server->Client 0x01 binary terminal frame envelope. */
export function decodeBinaryTerminalFrame(
  bytes: Uint8Array,
): DecodedBinaryTerminalFrame {
  const r = new BinaryReader(bytes);
  if (r.byte() !== 1) throw new Error("Not a binary terminal frame");
  const flags = r.byte();
  const ext = flags & 128 ? r.byte() : 0;
  if (ext & ~15) throw new Error("Unknown terminal frame extension");
  const width = r.u16();
  const height = r.u16();
  const connection_id = r.text();
  const terminal_id = r.text();
  if (!connection_id || !terminal_id) {
    throw new Error("Empty binary terminal identifier");
  }
  const frame_seq = flags & 16 ? r.u32() : undefined;
  const base_seq = flags & 32 ? r.u32() : undefined;
  const chunk_index = flags & 64 ? r.u16() : undefined;
  const chunk_total = flags & 64 ? r.u16() : undefined;
  if (
    chunk_index !== undefined &&
    (chunk_total === undefined || chunk_index >= chunk_total)
  ) {
    throw new Error("Invalid binary terminal chunk header");
  }
  const link_frame = ext & 2 ? r.text() : undefined;
  const history =
    ext & 8
      ? {
          revision: r.u32(),
          top: r.u32(),
          total: r.u32(),
          cols: r.u16(),
          rows: r.u16(),
        }
      : undefined;
  return {
    full: !!(flags & 1),
    follow: !!(flags & 2),
    compression: ((flags >> 2) & 3) as TerminalCompression,
    mouse_reporting: !!(ext & 1),
    dict_reset: !!(ext & 4),
    width,
    height,
    connection_id,
    terminal_id,
    ...(frame_seq !== undefined ? { frame_seq } : {}),
    ...(base_seq !== undefined ? { base_seq } : {}),
    ...(chunk_index !== undefined ? { chunk_index, chunk_total } : {}),
    ...(link_frame !== undefined ? { link_frame } : {}),
    ...(history !== undefined ? { history } : {}),
    payload: bytes.subarray(r.offset),
  };
}

/** Encode a Client->Server 0x02 compact binary frame acknowledgement. */
export function encodeBinaryTerminalAck(
  ack: BinaryTerminalAck,
): Uint8Array<ArrayBuffer> | null {
  const { connection_id, terminal_id, seq, connection_generation } = ack;
  if (!connection_id || !terminal_id) return null;
  if (!validU32(seq) || !validU32(connection_generation)) return null;
  const connBytes = utf8Encode.encode(connection_id);
  const termBytes = utf8Encode.encode(terminal_id);
  if (connBytes.length > 255 || termBytes.length > 255) return null;
  const totalLen =
    4 +
    connBytes.length +
    termBytes.length +
    (seq !== undefined ? 4 : 0) +
    (connection_generation !== undefined ? 4 : 0);
  const buffer = new ArrayBuffer(totalLen);
  const out = new Uint8Array(buffer);
  const view = new DataView(buffer);
  out[0] = 2;
  out[1] =
    (ack.resync ? 1 : 0) |
    (seq !== undefined ? 2 : 0) |
    (connection_generation !== undefined ? 4 : 0);
  let i = 2;
  if (seq !== undefined) {
    view.setUint32(i, seq);
    i += 4;
  }
  if (connection_generation !== undefined) {
    view.setUint32(i, connection_generation);
    i += 4;
  }
  out[i++] = connBytes.length;
  out.set(connBytes, i);
  i += connBytes.length;
  out[i++] = termBytes.length;
  out.set(termBytes, i);
  return out;
}

/** Append decoded frame bytes onto the immutable 16 KB rolling dictionary. */
export function appendTerminalHistory(
  history: Uint8Array = EMPTY,
  raw: Uint8Array,
): Uint8Array {
  const suffix =
    raw.length > TERMINAL_HISTORY_BYTES
      ? raw.subarray(raw.length - TERMINAL_HISTORY_BYTES)
      : raw;
  const keep = Math.min(TERMINAL_HISTORY_BYTES - suffix.length, history.length);
  const next = new Uint8Array(keep + suffix.length);
  if (keep > 0) {
    next.set(history.subarray(history.length - keep));
  }
  next.set(suffix, keep);
  return next;
}

/** Decode a ThyraDictLZ v1 payload against the preset + rolling history. */
export function thyraDictLzDecode(
  encoded: Uint8Array,
  history: Uint8Array = EMPTY,
  maxOutput = MAX_BINARY_TERMINAL_OUTPUT,
): Uint8Array {
  const hist =
    history.length > TERMINAL_HISTORY_BYTES
      ? history.subarray(history.length - TERMINAL_HISTORY_BYTES)
      : history;
  const presetLen = TERMINAL_DICT_V1_BYTES.length;
  const base = presetLen + hist.length;
  let out = new Uint8Array(
    Math.min(maxOutput, Math.max(64, 2 * encoded.length)),
  );
  let pos = 0;
  let i = 0;

  function read(): number {
    if (i >= encoded.length) throw new Error("Truncated DictLZ token");
    return encoded[i++]!;
  }

  function reserve(len: number) {
    if (pos + len > maxOutput) throw new Error("DictLZ output too large");
    if (pos + len <= out.length) return;
    const next = new Uint8Array(
      Math.min(maxOutput, Math.max(pos + len, out.length * 2)),
    );
    next.set(out.subarray(0, pos));
    out = next;
  }

  while (i < encoded.length) {
    const tag = read();
    if (tag < 0x80) {
      const len = tag + 1;
      if (i + len > encoded.length) throw new Error("Truncated DictLZ literal");
      reserve(len);
      out.set(encoded.subarray(i, i + len), pos);
      pos += len;
      i += len;
      continue;
    }
    let len: number;
    let distance: number;
    if (tag < 0xc0) {
      len = ((tag >> 2) & 15) + 3;
      distance = (((tag & 3) << 8) | read()) + 1;
    } else {
      len = tag < 0xf0 ? tag - 0xc0 + 4 : (((tag & 15) << 8) | read()) + 4;
      distance = ((read() << 8) | read()) + 1;
    }
    let src = base + pos - distance;
    if (src < 0) throw new Error("Invalid DictLZ distance");
    reserve(len);
    while (len-- > 0) {
      out[pos++] =
        src < presetLen
          ? TERMINAL_DICT_V1_BYTES[src]!
          : src < base
            ? hist[src - presetLen]!
            : out[src - base]!;
      src++;
    }
  }
  return out.subarray(0, pos);
}

/** Decompress a binary terminal frame payload according to mode 0..3. */
export function decompressTerminalPayload(
  payload: Uint8Array,
  mode: TerminalCompression,
  history: Uint8Array = EMPTY,
  maxOutput = MAX_BINARY_TERMINAL_OUTPUT,
): Uint8Array {
  const stage1 = mode & 1 ? inflateRaw(payload, maxOutput) : payload;
  return mode & 2 ? thyraDictLzDecode(stage1, history, maxOutput) : stage1;
}

function decodeBase64Bytes(b64: string): Uint8Array | null {
  try {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export type TerminalBinaryDecodeResult =
  | {
      kind: "frame";
      seq: number;
      text: string;
      /** True for delta patches and chunk_index > 0 continuations. */
      incremental: boolean;
      /** True when this frame leaves a complete screen (safe as resume_seq). */
      complete: boolean;
    }
  | { kind: "resync" }
  | { kind: "none" };

export interface BinaryStreamFrameInput {
  full: boolean;
  frame_seq?: number;
  base_seq?: number;
  chunk_index?: number;
  chunk_total?: number;
  compression?: TerminalCompression;
  dict_reset?: boolean;
  binary_payload?: Uint8Array;
  bytes?: string;
}

/**
 * Stateful decoder for one terminal's compressed binary/ANSI delta-v2 stream.
 * Maintains the 16 KB rolling dictionary synchronized with `frame_seq`/`base_seq`
 * and triggers backed-off resync requests on any sequence or codec discontinuity.
 */
export class TerminalBinaryStreamDecoder {
  private lastSeq: number | null = null;
  private history: Uint8Array = EMPTY;
  private awaitingFull = false;
  private requestedAt = 0;
  private resyncAttempts = 0;

  decode(
    frame: BinaryStreamFrameInput,
    now = performance.now(),
  ): TerminalBinaryDecodeResult {
    const seq = frame.frame_seq;
    if (typeof seq !== "number") return { kind: "none" };

    const isFullStart = frame.full && frame.base_seq === undefined;
    if (!isFullStart) {
      if (this.awaitingFull) {
        if (now - this.requestedAt < this.retryDelayMs()) {
          return { kind: "none" };
        }
        return this.lost(now);
      }
      if (this.lastSeq === null || frame.base_seq !== this.lastSeq) {
        return this.lost(now);
      }
    }

    let raw: Uint8Array;
    let nextHistory: Uint8Array;
    if (frame.binary_payload !== undefined) {
      const mode = frame.compression ?? 0;
      const dictBase = isFullStart || frame.dict_reset ? EMPTY : this.history;
      try {
        raw = decompressTerminalPayload(frame.binary_payload, mode, dictBase);
      } catch {
        return this.lost(now);
      }
      nextHistory = appendTerminalHistory(dictBase, raw);
    } else if (typeof frame.bytes === "string") {
      const decoded = decodeBase64Bytes(frame.bytes);
      if (decoded === null) return this.lost(now);
      raw = decoded;
      // JSON fallback frames carry no dictionary flag; server resets its
      // dictionary (`dict_reset: true`) on the next binary frame.
      nextHistory = EMPTY;
    } else {
      return { kind: "none" };
    }

    this.lastSeq = seq;
    this.history = nextHistory;
    this.awaitingFull = false;
    this.resyncAttempts = 0;

    const complete =
      frame.chunk_index === undefined ||
      (frame.chunk_total !== undefined &&
        frame.chunk_index + 1 >= frame.chunk_total);
    return {
      kind: "frame",
      seq,
      text: utf8Lossy.decode(raw),
      incremental: !isFullStart,
      complete,
    };
  }

  get awaitingResync(): boolean {
    return this.awaitingFull;
  }

  resyncRequested(now = performance.now()): void {
    if (this.awaitingFull) {
      this.requestedAt = now;
      this.resyncAttempts = Math.min(this.resyncAttempts + 1, 4);
    }
  }

  /** Called when the local screen lost alignment (selection overflow, resize race). */
  markLost(now = performance.now()): void {
    this.lastSeq = null;
    this.history = EMPTY;
    this.awaitingFull = true;
    this.requestedAt = now;
  }

  reset(): void {
    this.lastSeq = null;
    this.history = EMPTY;
    this.awaitingFull = false;
    this.resyncAttempts = 0;
  }

  private retryDelayMs(): number {
    return Math.min(
      MAX_RESYNC_RETRY_MS,
      TERMINAL_RESYNC_RETRY_MS * 2 ** Math.min(this.resyncAttempts, 3),
    );
  }

  private lost(now: number): TerminalBinaryDecodeResult {
    this.lastSeq = null;
    this.history = EMPTY;
    this.awaitingFull = true;
    this.requestedAt = now;
    this.resyncAttempts = Math.min(this.resyncAttempts + 1, 4);
    return { kind: "resync" };
  }
}
