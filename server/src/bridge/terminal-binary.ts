import type { ByteFrame, FrameAck } from "../../../shared/protocol/generated";
import {
  BINARY_EXT_BROTLI,
  BINARY_EXT_OUTER_MASK,
  BINARY_EXT_ZSTD,
} from "../../../shared/wireCodec";
import type { Compression, OuterCodec } from "./terminal-dict-lz";

export type BinaryFrame = Omit<ByteFrame, "bytes"> & {
  connection_id: string;
  compression: Compression;
  outer_codec?: OuterCodec;
  dict_reset?: boolean;
  payload: Uint8Array;
};

export type BinaryAck = FrameAck & {
  connection_id: string;
  terminal_id: string;
  connection_generation?: number;
};

function fits(n: number, max: number) {
  return Number.isInteger(n) && n >= 0 && n <= max;
}

function validSeq(seq?: number) {
  return seq === undefined || fits(seq, 0xffff_ffff);
}

function shortString(out: Buffer, offset: number, text: string) {
  const length = out.write(text, offset + 1, "utf8");
  out[offset] = length;
  return offset + 1 + length;
}

/** Null means the metadata requires the normal JSON envelope. */
export function encodeBinaryFrame(frame: BinaryFrame): Uint8Array | null {
  const {
    connection_id: conn,
    terminal_id: term,
    link_frame: link,
    frame_seq: seq,
    base_seq: base,
    chunk_index: chunk,
    chunk_total: total,
    history,
  } = frame;
  if (
    frame.graphics ||
    !fits(frame.width, 65535) ||
    !fits(frame.height, 65535) ||
    !validSeq(seq) ||
    !validSeq(base) ||
    !fits(frame.compression, 3) ||
    ((chunk !== undefined || total !== undefined) &&
      (chunk === undefined ||
        total === undefined ||
        !fits(total, 65535) ||
        !fits(chunk, total - 1))) ||
    (history !== undefined &&
      (!validSeq(history.revision) ||
        !validSeq(history.top) ||
        !validSeq(history.total) ||
        !fits(history.cols, 65535) ||
        !fits(history.rows, 65535)))
  )
    return null;
  const c = Buffer.byteLength(conn),
    t = Buffer.byteLength(term);
  const l = link === undefined ? 0 : Buffer.byteLength(link);
  if (Math.max(c, t, l) > 255) return null;
  const outerExt =
    frame.outer_codec === "br"
      ? BINARY_EXT_BROTLI
      : frame.outer_codec === "zstd"
        ? BINARY_EXT_ZSTD
        : 0;
  // Standard Brotli/Zstd outer codecs replace raw-deflate (bit 0 of compression).
  const compressionBits =
    outerExt !== 0 ? frame.compression & 2 : frame.compression;
  const ext =
    (frame.mouse_reporting ? 1 : 0) |
    (link !== undefined ? 2 : 0) |
    (frame.dict_reset ? 4 : 0) |
    (history !== undefined ? 8 : 0) |
    outerExt;
  const flags =
    (frame.full ? 1 : 0) |
    (frame.follow ? 2 : 0) |
    (compressionBits << 2) |
    (seq !== undefined ? 16 : 0) |
    (base !== undefined ? 32 : 0) |
    (chunk !== undefined ? 64 : 0) |
    (ext ? 128 : 0);
  const out = Buffer.allocUnsafe(
    8 +
      c +
      t +
      (ext ? 1 : 0) +
      (seq !== undefined ? 4 : 0) +
      (base !== undefined ? 4 : 0) +
      (chunk !== undefined ? 4 : 0) +
      (link !== undefined ? 1 + l : 0) +
      (history !== undefined ? 16 : 0) +
      frame.payload.length,
  );
  out[0] = 1;
  out[1] = flags;
  let i = 2;
  if (ext) out[i++] = ext;
  i = out.writeUInt16BE(frame.width, i);
  i = out.writeUInt16BE(frame.height, i);
  i = shortString(out, i, conn);
  i = shortString(out, i, term);
  if (seq !== undefined) i = out.writeUInt32BE(seq, i);
  if (base !== undefined) i = out.writeUInt32BE(base, i);
  if (chunk !== undefined) {
    i = out.writeUInt16BE(chunk, i);
    i = out.writeUInt16BE(total!, i);
  }
  if (link !== undefined) i = shortString(out, i, link);
  if (history !== undefined) {
    i = out.writeUInt32BE(history.revision, i);
    i = out.writeUInt32BE(history.top, i);
    i = out.writeUInt32BE(history.total, i);
    i = out.writeUInt16BE(history.cols, i);
    i = out.writeUInt16BE(history.rows, i);
  }
  out.set(frame.payload, i);
  return out;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
class Reader {
  offset = 0;
  private view: DataView;
  constructor(private bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  byte() {
    return this.view.getUint8(this.offset++);
  }
  u16() {
    const n = this.view.getUint16(this.offset);
    this.offset += 2;
    return n;
  }
  u32() {
    const n = this.view.getUint32(this.offset);
    this.offset += 4;
    return n;
  }
  text() {
    const length = this.byte();
    const start = this.offset;
    this.offset += length;
    if (this.offset > this.bytes.length)
      throw new Error("Truncated terminal identifier");
    return utf8.decode(this.bytes.subarray(start, this.offset));
  }
}

/** Parses the envelope; decompression requires the caller's base_seq history. */
export function decodeBinaryFrame(bytes: Uint8Array): BinaryFrame {
  const r = new Reader(bytes);
  if (r.byte() !== 1) throw new Error("Not a terminal frame");
  const flags = r.byte();
  const ext = flags & 128 ? r.byte() : 0;
  if (ext & ~(15 | BINARY_EXT_OUTER_MASK))
    throw new Error("Unknown terminal frame extension");
  const outerBits = ext & BINARY_EXT_OUTER_MASK;
  if (outerBits === BINARY_EXT_OUTER_MASK)
    throw new Error("Invalid terminal outer codec combination");
  const compression = ((flags >> 2) & 3) as Compression;
  if (outerBits !== 0 && (compression & 1) !== 0)
    throw new Error("Conflicting deflate and outer codec flags");
  const outer_codec: OuterCodec | undefined =
    outerBits === BINARY_EXT_BROTLI
      ? "br"
      : outerBits === BINARY_EXT_ZSTD
        ? "zstd"
        : undefined;
  const frame: BinaryFrame = {
    full: !!(flags & 1),
    follow: !!(flags & 2),
    compression,
    ...(outer_codec ? { outer_codec } : {}),
    mouse_reporting: !!(ext & 1),
    dict_reset: !!(ext & 4),
    width: r.u16(),
    height: r.u16(),
    connection_id: r.text(),
    terminal_id: r.text(),
    ...(flags & 16 ? { frame_seq: r.u32() } : {}),
    ...(flags & 32 ? { base_seq: r.u32() } : {}),
    ...(flags & 64 ? { chunk_index: r.u16(), chunk_total: r.u16() } : {}),
    ...(ext & 2 ? { link_frame: r.text() } : {}),
    ...(ext & 8
      ? {
          history: {
            revision: r.u32(),
            top: r.u32(),
            total: r.u32(),
            cols: r.u16(),
            rows: r.u16(),
          },
        }
      : {}),
    payload: bytes.subarray(r.offset),
  };
  if (
    frame.chunk_index !== undefined &&
    frame.chunk_index >= frame.chunk_total!
  )
    throw new Error("Invalid terminal chunk");
  return frame;
}

export function encodeBinaryAck(ack: BinaryAck): Uint8Array | null {
  const {
    connection_id: conn,
    terminal_id: term,
    seq,
    connection_generation: gen,
  } = ack;
  const c = Buffer.byteLength(conn),
    t = Buffer.byteLength(term);
  if (Math.max(c, t) > 255 || !validSeq(seq) || !validSeq(gen)) return null;
  const out = Buffer.allocUnsafe(
    4 + c + t + (seq !== undefined ? 4 : 0) + (gen !== undefined ? 4 : 0),
  );
  out[0] = 2;
  out[1] =
    (ack.resync ? 1 : 0) |
    (seq !== undefined ? 2 : 0) |
    (gen !== undefined ? 4 : 0);
  let i = 2;
  if (seq !== undefined) i = out.writeUInt32BE(seq, i);
  if (gen !== undefined) i = out.writeUInt32BE(gen, i);
  i = shortString(out, i, conn);
  shortString(out, i, term);
  return out;
}

/** Invalid one-way traffic is discarded without an RPC response. */
export function decodeBinaryAck(bytes: Uint8Array): BinaryAck | null {
  if (bytes.length < 4 || bytes.length > 522 || bytes[0] !== 2 || bytes[1] & ~7)
    return null;
  try {
    const r = new Reader(bytes);
    r.offset = 2;
    const flags = bytes[1];
    const ack: BinaryAck = {
      ...(flags & 1 ? { resync: true } : {}),
      ...(flags & 2 ? { seq: r.u32() } : {}),
      ...(flags & 4 ? { connection_generation: r.u32() } : {}),
      connection_id: r.text(),
      terminal_id: r.text(),
    };
    return r.offset === bytes.length ? ack : null;
  } catch {
    return null;
  }
}
