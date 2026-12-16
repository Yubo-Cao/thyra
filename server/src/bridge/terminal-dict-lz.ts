import {
  brotliCompressSync,
  brotliDecompressSync,
  constants as zlibConstants,
  deflateRawSync,
  inflateRawSync,
  zstdCompressSync,
  zstdDecompressSync,
} from "node:zlib";
import preset from "../../../shared/terminal-dict-v1.txt" with { type: "text" };
import type { WireEncoding } from "../../../shared/wireCodec";

export const PRESET_DICT = new TextEncoder().encode(preset);
export const HISTORY_BYTES = 16384;
const EMPTY = new Uint8Array();
// Match the iOS inflater and dictionary decoder's per-message output bound.
export const MAX_BINARY_OUTPUT = 2 * 1024 * 1024;
export type Compression = 0 | 1 | 2 | 3;
export type OuterCodec = "none" | "deflate" | "br" | "zstd";
/** Below this size, Brotli/Zstd framing overhead cannot beat raw or ThyraDictLZ. */
const STANDARD_OUTER_MIN_BYTES = 140;

/** Immutable, so an unacknowledged frame never mutates an older resume base. */
export function appendHistory(history: Uint8Array = EMPTY, raw: Uint8Array) {
  const suffix = raw.subarray(-HISTORY_BYTES);
  const keep = Math.min(HISTORY_BYTES - suffix.length, history.length);
  const next = new Uint8Array(keep + suffix.length);
  next.set(history.subarray(history.length - keep));
  next.set(suffix, keep);
  return next;
}

export function thyraDictLzEncode(
  raw: Uint8Array,
  history: Uint8Array = EMPTY,
) {
  history = history.subarray(-HISTORY_BYTES);
  const base = PRESET_DICT.length + history.length;
  // The same lookahead works for dictionary matches and overlapping runs.
  const input = new Uint8Array(base + raw.length);
  input.set(PRESET_DICT);
  input.set(history, PRESET_DICT.length);
  input.set(raw, base);
  const end = input.length;
  const out = new Uint8Array(raw.length + Math.ceil(raw.length / 128));
  const heads = new Int32Array(8192);
  const previous = new Int32Array(Math.min(end, 65536));
  // Pointers are index+1; zero is the empty chain. Only the last 64K of
  // pointers are addressable, regardless of how large the frame is.
  function insert(i: number) {
    const key = ((input[i] * 251 + input[i + 1]) * 251 + input[i + 2]) & 8191;
    const head = heads[key];
    previous[i & 65535] = head;
    heads[key] = i + 1;
    return head - 1;
  }
  let written = 0;
  let literal = base;
  function flush(pos: number) {
    while (literal < pos) {
      const len = Math.min(pos - literal, 128);
      out[written++] = len - 1;
      out.set(input.subarray(literal, literal + len), written);
      literal += len;
      written += len;
    }
  }
  for (let i = 0; i < base && i + 2 < end; i++) insert(i);
  for (let pos = base; pos + 2 < end; ) {
    let candidate = insert(pos);
    let best = 0;
    let distance = 0;
    const limit = Math.min(4099, end - pos);
    // At the beginning of a long run the oldest hit in the preset may be
    // the best one (e.g. its entire horizontal border, not just its suffix).
    const depth = limit >= 192 ? 96 : 32;
    for (
      let probes = 0;
      probes < depth && candidate >= 0 && pos - candidate <= 65536;
      probes++
    ) {
      if (input[candidate + best] === input[pos + best]) {
        let len = 0;
        while (len < limit && input[candidate + len] === input[pos + len])
          len++;
        if (len > best && len >= (pos - candidate <= 1024 ? 3 : 4)) {
          best = len;
          distance = pos - candidate;
          if (best === limit) break;
        }
      }
      if (pos - candidate === 65536) break;
      candidate = previous[candidate & 65535] - 1;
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
        out[written++] = best - 4;
      }
      out[written++] = d >> 8;
    }
    out[written++] = d;
    for (let i = pos + 1; i < pos + best && i + 2 < end; i++) insert(i);
    pos += best;
    literal = pos;
  }
  flush(end);
  return out.subarray(0, written);
}

export function thyraDictLzDecode(
  encoded: Uint8Array,
  history: Uint8Array = EMPTY,
  maxOutput = MAX_BINARY_OUTPUT,
) {
  history = history.subarray(-HISTORY_BYTES);
  const base = PRESET_DICT.length + history.length;
  let out = new Uint8Array(Math.min(maxOutput, 2 * encoded.length));
  let pos = 0;
  let i = 0;
  function read() {
    if (i >= encoded.length) throw new Error("Truncated DictLZ token");
    return encoded[i++];
  }
  function reserve(len: number) {
    if (pos + len > maxOutput) throw new Error("DictLZ output too large");
    if (pos + len <= out.length) return;
    const next = new Uint8Array(
      Math.min(maxOutput, Math.max(pos + len, out.length * 2)),
    );
    next.set(out);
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
        src < PRESET_DICT.length
          ? PRESET_DICT[src]
          : src < base
            ? history[src - PRESET_DICT.length]
            : out[src - base];
      src++;
    }
  }
  return out.subarray(0, pos);
}

export function compressAdaptivePayload(
  raw: Uint8Array,
  history?: Uint8Array,
  encodings?: ReadonlySet<WireEncoding>,
): { mode: Compression; outerCodec: OuterCodec; payload: Uint8Array } {
  // A match costs at least two bytes, and even empty deflate costs two.
  // Most individual inline keystrokes never need the history index or zlib.
  if (raw.length <= 2) return { mode: 0, outerCodec: "none", payload: raw };
  const dict = thyraDictLzEncode(raw, history);
  const choices: Array<{
    mode: Compression;
    outerCodec: OuterCodec;
    payload: Uint8Array;
  }> = [
    { mode: 0, outerCodec: "none", payload: raw },
    { mode: 1, outerCodec: "deflate", payload: deflateRawSync(raw) },
    { mode: 2, outerCodec: "none", payload: dict },
    { mode: 3, outerCodec: "deflate", payload: deflateRawSync(dict) },
  ];

  if (encodings && raw.length >= STANDARD_OUTER_MIN_BYTES) {
    const dictWorthPrestage = dict.length < raw.length * 0.92;
    if (encodings.has("br")) {
      const quality = raw.length >= 2048 ? 5 : 4;
      const brParams = {
        params: {
          [zlibConstants.BROTLI_PARAM_QUALITY]: quality,
          [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
          [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
        },
      };
      choices.push({
        mode: 0,
        outerCodec: "br",
        payload: brotliCompressSync(raw, brParams),
      });
      if (dictWorthPrestage) {
        choices.push({
          mode: 2,
          outerCodec: "br",
          payload: brotliCompressSync(dict, {
            params: {
              [zlibConstants.BROTLI_PARAM_QUALITY]: quality,
              [zlibConstants.BROTLI_PARAM_SIZE_HINT]: dict.length,
            },
          }),
        });
      }
    }
    if (encodings.has("zstd")) {
      const zstdParams = {
        params: {
          [zlibConstants.ZSTD_c_compressionLevel]: 3,
        },
      };
      choices.push({
        mode: 0,
        outerCodec: "zstd",
        payload: zstdCompressSync(raw, zstdParams),
      });
      if (dictWorthPrestage) {
        choices.push({
          mode: 2,
          outerCodec: "zstd",
          payload: zstdCompressSync(dict, zstdParams),
        });
      }
    }
  }

  let best = choices[0]!;
  for (let i = 1; i < choices.length; i++) {
    const candidate = choices[i]!;
    if (candidate.payload.length < best.payload.length) best = candidate;
  }
  return best;
}

export function decompressPayload(
  payload: Uint8Array,
  mode: Compression,
  history?: Uint8Array,
  outerCodec?: OuterCodec,
) {
  let data: Uint8Array;
  if (outerCodec === "br") {
    data = brotliDecompressSync(payload, {
      maxOutputLength: MAX_BINARY_OUTPUT,
    });
  } else if (outerCodec === "zstd") {
    data = zstdDecompressSync(payload, { maxOutputLength: MAX_BINARY_OUTPUT });
  } else if (outerCodec === "deflate" || (!outerCodec && (mode & 1) !== 0)) {
    data = inflateRawSync(payload, { maxOutputLength: MAX_BINARY_OUTPUT });
  } else {
    data = payload;
  }
  return mode & 2 ? thyraDictLzDecode(data, history) : data;
}
