/**
 * Browser-safe binary terminal frame codec, ThyraDictLZ v1 decoder, and
 * stateful ANSI/binary stream decoder for delta-v2 + adaptive compression.
 * Wire-compatible with `server/src/bridge/terminal-binary.ts` and
 * `server/src/bridge/terminal-dict-lz.ts`.
 */

import { decompress as zstdDecompress } from "fzstd";
import { inflateRaw } from "../../shared/inflateRaw";
import { TERMINAL_DICT_V1_BYTES } from "../../shared/terminalDictV1";
import {
  BINARY_EXT_OUTER_MASK,
  BINARY_EXT_ZSTD,
  COMPRESSED_ENVELOPE_MAGIC,
  ENVELOPE_CODEC_DEFLATE,
  ENVELOPE_CODEC_DICTLZ,
  ENVELOPE_CODEC_ZSTD,
  MAX_COMPRESSED_ENVELOPE_BYTES,
} from "../../shared/wireCodec";
import { TERMINAL_RESYNC_RETRY_MS } from "./terminalResync";

export type TerminalCompression = 0 | 1 | 2 | 3;
export type TerminalOuterCodec = "none" | "deflate" | "zstd";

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
  outer_codec?: TerminalOuterCodec;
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
  if (ext & ~(15 | BINARY_EXT_OUTER_MASK)) {
    throw new Error("Unknown terminal frame extension");
  }
  const outerBits = ext & BINARY_EXT_OUTER_MASK;
  if (outerBits !== 0 && outerBits !== BINARY_EXT_ZSTD) {
    throw new Error("Unsupported terminal outer codec");
  }
  const compression = ((flags >> 2) & 3) as TerminalCompression;
  if (outerBits !== 0 && (compression & 1) !== 0) {
    throw new Error("Conflicting deflate and outer codec flags");
  }
  const outer_codec: TerminalOuterCodec | undefined =
    outerBits === BINARY_EXT_ZSTD ? "zstd" : undefined;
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
    compression,
    ...(outer_codec ? { outer_codec } : {}),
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
  if (!raw.length && history.length <= TERMINAL_HISTORY_BYTES) return history;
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

function zstdDecompressBounded(
  payload: Uint8Array,
  maxOutput: number,
): Uint8Array {
  // Inspect RFC 8878 frame header content size (when declared) before allocating.
  if (
    payload.length >= 6 &&
    payload[0] === 0x28 &&
    payload[1] === 0xb5 &&
    payload[2] === 0x2f &&
    payload[3] === 0xfd
  ) {
    const fhd = payload[4]!;
    const fcsFlag = (fhd >> 6) & 3;
    const singleSegment = (fhd & 0x20) !== 0;
    const dictFlag = fhd & 3;
    const dictBytes = dictFlag === 0 ? 0 : dictFlag === 3 ? 4 : dictFlag;
    const pos = 5 + (singleSegment ? 0 : 1) + dictBytes;
    const view = new DataView(
      payload.buffer,
      payload.byteOffset,
      payload.byteLength,
    );
    let declared: number | null = null;
    if (fcsFlag === 0 && singleSegment && pos + 1 <= payload.length) {
      declared = view.getUint8(pos);
    } else if (fcsFlag === 1 && pos + 2 <= payload.length) {
      declared = view.getUint16(pos, true) + 256;
    } else if (fcsFlag === 2 && pos + 4 <= payload.length) {
      declared = view.getUint32(pos, true);
    } else if (fcsFlag === 3 && pos + 8 <= payload.length) {
      const lo = view.getUint32(pos, true);
      const hi = view.getUint32(pos + 4, true);
      declared = hi > 0 ? Number.MAX_SAFE_INTEGER : lo;
    }
    if (declared !== null && declared > maxOutput) {
      throw new Error("Zstd output exceeds limit");
    }
  }
  const decoded = zstdDecompress(payload);
  if (decoded.length > maxOutput) {
    throw new Error("Zstd output exceeds limit");
  }
  return decoded;
}

/**
 * Stateless synchronous ThyraDictLZ encoder for Client->Server compressed
 * JSON envelopes over WebRTC (preserves strict FIFO send ordering).
 */
export function thyraDictLzEncodeStateless(raw: Uint8Array): Uint8Array {
  const base = TERMINAL_DICT_V1_BYTES.length;
  const input = new Uint8Array(base + raw.length);
  input.set(TERMINAL_DICT_V1_BYTES);
  input.set(raw, base);
  const end = input.length;
  const out = new Uint8Array(raw.length + Math.ceil(raw.length / 128));
  const heads = new Int32Array(8192);
  const previous = new Int32Array(Math.min(end, 65536));
  const insert = (i: number) => {
    const key =
      ((input[i]! * 251 + input[i + 1]!) * 251 + input[i + 2]!) & 8191;
    const head = heads[key]!;
    previous[i & 65535] = head;
    heads[key] = i + 1;
    return head - 1;
  };
  let written = 0;
  let literal = base;
  const flush = (pos: number) => {
    while (literal < pos) {
      const len = Math.min(pos - literal, 128);
      out[written++] = len - 1;
      out.set(input.subarray(literal, literal + len), written);
      literal += len;
      written += len;
    }
  };
  for (let i = 0; i < base && i + 2 < end; i++) insert(i);
  for (let pos = base; pos + 2 < end; ) {
    let candidate = insert(pos);
    let best = 0;
    let distance = 0;
    const limit = Math.min(4099, end - pos);
    const depth = limit >= 192 ? 48 : 24;
    for (
      let probes = 0;
      probes < depth && candidate >= 0 && pos - candidate <= 65536;
      probes++
    ) {
      if (input[candidate + best] === input[pos + best]) {
        let len = 0;
        while (len < limit && input[candidate + len] === input[pos + len]) {
          len++;
        }
        if (len > best && len >= (pos - candidate <= 1024 ? 3 : 4)) {
          best = len;
          distance = pos - candidate;
          if (best === limit) break;
        }
      }
      if (pos - candidate === 65536) break;
      candidate = previous[candidate & 65535]! - 1;
    }
    if (!best) {
      pos++;
      continue;
    }
    flush(pos);
    const d = distance - 1;
    if (best <= 18 && distance <= 1024) {
      out[written++] = 0x80 | ((best - 3) << 2) | (d >> 8);
    } else {
      if (best <= 51) out[written++] = 0xc0 + best - 4;
      else {
        out[written++] = 0xf0 | ((best - 4) >> 8);
        out[written++] = (best - 4) & 0xff;
      }
      out[written++] = (d >> 8) & 0xff;
    }
    out[written++] = d & 0xff;
    for (let i = pos + 1; i < pos + best && i + 2 < end; i++) insert(i);
    pos += best;
    literal = pos;
  }
  flush(end);
  return out.subarray(0, written);
}

/** Decode a Server->Client 0x03 compressed JSON envelope (deflate, zstd, or dictlz). */
export function decodeCompressedEnvelope(
  bytes: Uint8Array,
  maxOutput = MAX_COMPRESSED_ENVELOPE_BYTES,
): string {
  if (bytes.length < 2 || bytes[0] !== COMPRESSED_ENVELOPE_MAGIC) {
    throw new Error("Not a compressed JSON envelope");
  }
  const codec = bytes[1];
  const payload = bytes.subarray(2);
  let raw: Uint8Array;
  if (codec === ENVELOPE_CODEC_DEFLATE) {
    raw = inflateRaw(payload, maxOutput);
  } else if (codec === ENVELOPE_CODEC_ZSTD) {
    raw = zstdDecompressBounded(payload, maxOutput);
  } else if (codec === ENVELOPE_CODEC_DICTLZ) {
    raw = thyraDictLzDecode(payload, EMPTY, maxOutput);
  } else {
    throw new Error(`Unsupported compressed envelope codec: ${codec}`);
  }
  return utf8Strict.decode(raw);
}

/**
 * Synchronously wrap a large outgoing JSON RPC (>= 256 B) in a 0x03 envelope
 * for WebRTC channels (which have no permessage-deflate), returning null when
 * compression does not strictly save bytes.
 */
export function encodeCompressedEnvelopeSync(
  json: string,
): Uint8Array<ArrayBuffer> | null {
  if (json.length < 256) return null;
  const raw = utf8Encode.encode(json);
  const compressed = thyraDictLzEncodeStateless(raw);
  if (compressed.length + 2 >= raw.length) return null;
  const buffer = new ArrayBuffer(compressed.length + 2);
  const out = new Uint8Array(buffer);
  out[0] = COMPRESSED_ENVELOPE_MAGIC;
  out[1] = ENVELOPE_CODEC_DICTLZ;
  out.set(compressed, 2);
  return out;
}

/** Decompress a binary terminal frame payload according to outer codec and mode 0..3. */
export function decompressTerminalPayload(
  payload: Uint8Array,
  mode: TerminalCompression,
  history: Uint8Array = EMPTY,
  maxOutput = MAX_BINARY_TERMINAL_OUTPUT,
  outerCodec?: TerminalOuterCodec,
): Uint8Array {
  let stage1: Uint8Array;
  if (outerCodec === "zstd") {
    stage1 = zstdDecompressBounded(payload, maxOutput);
  } else if (outerCodec === "deflate" || (!outerCodec && (mode & 1) !== 0)) {
    stage1 = inflateRaw(payload, maxOutput);
  } else {
    stage1 = payload;
  }
  return mode & 2 ? thyraDictLzDecode(stage1, history, maxOutput) : stage1;
}

/** How many bytes at the end of `bytes` start a character still incomplete. */
function incompleteUtf8Tail(bytes: Uint8Array): number {
  for (let back = 1; back <= Math.min(3, bytes.length); back++) {
    const byte = bytes[bytes.length - back]!;
    if ((byte & 0xc0) === 0x80) continue;
    // Only a valid lead byte waits; anything else decodes as U+FFFD now.
    const length =
      byte >= 0xc2 && byte <= 0xdf
        ? 2
        : byte >= 0xe0 && byte <= 0xef
          ? 3
          : byte >= 0xf0 && byte <= 0xf4
            ? 4
            : 1;
    return length > back ? back : 0;
  }
  return 0;
}

/**
 * Decodes one terminal's byte stream as UTF-8. herdr-core cuts its stream
 * anywhere, so a character can begin in one frame and end in the next: the
 * incomplete tail waits for the following bytes instead of becoming U+FFFD.
 */
export class TerminalUtf8Stream {
  private tail: Uint8Array = EMPTY;

  /** Bytes of a character the next frame completes. */
  get pending(): Uint8Array {
    return this.tail;
  }

  decode(bytes: Uint8Array): string {
    let input = bytes;
    if (this.tail.length) {
      input = new Uint8Array(this.tail.length + bytes.length);
      input.set(this.tail);
      input.set(bytes, this.tail.length);
    }
    const end = input.length - incompleteUtf8Tail(input);
    this.tail = end < input.length ? input.slice(end) : EMPTY;
    return utf8Lossy.decode(input.subarray(0, end));
  }

  /** Starts over, or from a checkpoint's pending bytes. */
  reset(pending: Uint8Array = EMPTY): void {
    this.tail = pending;
  }
}

/** Decodes base64 bytes; null when it is not valid base64. */
export function decodeBase64Bytes(b64: string): Uint8Array | null {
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
  outer_codec?: TerminalOuterCodec;
  dict_reset?: boolean;
  binary_payload?: Uint8Array;
  bytes?: string;
}

// An exact repaint and its subsequent deltas. Never derive a protocol base
// from pixels or scraped pane text. A busy stream can outgrow this budget
// and still use a visual preview while it waits for an ordinary full frame.
const MAX_REPLAY_CHARS = 128 * 1024;
export type TerminalCheckpoint = {
  seq: number;
  history: Uint8Array;
  repaint: string;
  /** The start of a character the repaint has not decoded yet. */
  pending: Uint8Array;
};

/**
 * Stateful decoder for one terminal's compressed binary/ANSI delta-v2 stream.
 * Maintains the 16 KB rolling dictionary synchronized with `frame_seq`/`base_seq`
 * and triggers backed-off resync requests on any sequence or codec discontinuity.
 */
export class TerminalBinaryStreamDecoder {
  constructor(private readonly retryFloor = () => TERMINAL_RESYNC_RETRY_MS) {}
  private lastSeq: number | null = null;
  private history: Uint8Array = EMPTY;
  private awaitingFull = false;
  private requestedAt = 0;
  private resyncAttempts = 0;
  private codecFailed = false;

  private repaint: string | null = null;
  private restoring = false;
  private readonly utf8 = new TerminalUtf8Stream();

  checkpoint(): TerminalCheckpoint | null {
    return this.lastSeq === null || !this.repaint || this.awaitingFull
      ? null
      : {
          seq: this.lastSeq,
          history: this.history,
          repaint: this.repaint,
          pending: this.utf8.pending,
        };
  }

  /** Only a matching first delta confirms that the bridge retained this base. */
  resume(base: TerminalCheckpoint) {
    this.reset();
    this.lastSeq = base.seq;
    this.history = base.history;
    this.repaint = base.repaint;
    this.utf8.reset(base.pending);
    this.restoring = true;
  }

  get needsJsonResync(): boolean {
    return this.codecFailed;
  }

  decode(
    frame: BinaryStreamFrameInput,
    now = performance.now(),
  ): TerminalBinaryDecodeResult {
    const seq = frame.frame_seq;
    if (typeof seq !== "number") return { kind: "none" };

    const isFullStart = frame.full && frame.base_seq === undefined;
    if (!isFullStart) {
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
        raw = decompressTerminalPayload(
          frame.binary_payload,
          mode,
          dictBase,
          MAX_BINARY_TERMINAL_OUTPUT,
          frame.outer_codec,
        );
      } catch {
        // Repeating a full repaint with the same codec can fail forever.
        // Keep the sequenced ANSI stream but ask for its JSON transport.
        this.codecFailed = true;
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
    this.codecFailed = false;

    const complete =
      frame.chunk_index === undefined ||
      (frame.chunk_total !== undefined &&
        frame.chunk_index + 1 >= frame.chunk_total);
    // A repaint starts the byte stream over.
    if (isFullStart) this.utf8.reset();
    const text = this.utf8.decode(raw);
    const previous = isFullStart ? "" : this.repaint;
    const restore = this.restoring && !isFullStart && previous !== null;
    this.restoring = false;
    this.repaint =
      complete &&
      previous !== null &&
      previous.length + text.length <= MAX_REPLAY_CHARS
        ? previous + text
        : null;
    return {
      kind: "frame",
      seq,
      text: restore ? previous + text : text,
      incremental: !isFullStart && !restore,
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
    this.repaint = null;
    this.restoring = false;
    this.history = EMPTY;
    this.utf8.reset();
    this.awaitingFull = true;
    this.requestedAt = now;
  }

  reset(): void {
    this.lastSeq = null;
    this.repaint = null;
    this.restoring = false;
    this.history = EMPTY;
    this.utf8.reset();
    this.awaitingFull = false;
    this.resyncAttempts = 0;
    this.codecFailed = false;
  }

  private retryDelayMs(): number {
    return Math.min(
      MAX_RESYNC_RETRY_MS,
      Math.max(
        this.retryFloor(),
        TERMINAL_RESYNC_RETRY_MS * 2 ** Math.min(this.resyncAttempts, 3),
      ),
    );
  }

  private lost(now: number): TerminalBinaryDecodeResult {
    if (this.awaitingFull && now - this.requestedAt < this.retryDelayMs())
      return { kind: "none" };
    this.lastSeq = null;
    this.repaint = null;
    this.restoring = false;
    this.history = EMPTY;
    this.utf8.reset();
    this.awaitingFull = true;
    this.requestedAt = now;
    this.resyncAttempts = Math.min(this.resyncAttempts + 1, 4);
    return { kind: "resync" };
  }
}
