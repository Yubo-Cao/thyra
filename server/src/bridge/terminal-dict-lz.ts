import { deflateRawSync, inflateRawSync } from "node:zlib";
import preset from "../../../shared/terminal-dict-v1.txt" with { type: "text" };

export const PRESET_DICT = new TextEncoder().encode(preset);
export const HISTORY_BYTES = 16384;
const EMPTY = new Uint8Array();
// Match the iOS inflater and dictionary decoder's per-message output bound.
export const MAX_BINARY_OUTPUT = 2 * 1024 * 1024;
export type Compression = 0 | 1 | 2 | 3;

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

export function compressAdaptivePayload(raw: Uint8Array, history?: Uint8Array) {
  const dict = thyraDictLzEncode(raw, history);
  const choices = [raw, deflateRawSync(raw), dict, deflateRawSync(dict)];
  let mode: Compression = 0;
  for (const i of [1, 2, 3] as const)
    if (choices[i].length < choices[mode].length) mode = i;
  return { mode, payload: choices[mode] };
}

export function decompressPayload(
  payload: Uint8Array,
  mode: Compression,
  history?: Uint8Array,
) {
  const data =
    mode & 1
      ? inflateRawSync(payload, { maxOutputLength: MAX_BINARY_OUTPUT })
      : payload;
  return mode & 2 ? thyraDictLzDecode(data, history) : data;
}
