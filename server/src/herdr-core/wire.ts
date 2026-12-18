import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HcSizeControl } from "./types";

/**
 * Framed mode wire protocol from `herdr-core/crates/herdr-core/src/wire.rs`:
 * `[channel u32 LE][kind u8][len u32 LE][payload]`
 */
export const FRAME_HEADER_BYTES = 9;
export const MAX_FRAME_PAYLOAD_BYTES = 16 << 20;

export const FRAME_DATA = 0;
export const FRAME_CREDIT = 1;
export const FRAME_CLOSE = 2;
export const FRAME_RESIZE = 3;
export const FRAME_FOCUS = 4;
export const FRAME_FACTS = 5;
export const FRAME_AUTOMATIC_INPUT = 6;
export const FRAME_SIZE_CONTROL = 7;

/** Initial stream credit window granted by `herdr-core` on attach/subscribe. */
export const STREAM_WINDOW_BYTES = 256 * 1024;

export interface DecodedFrame {
  channel: number;
  kind: number;
  payload: Uint8Array;
}

export function encodeFrame(
  channel: number,
  kind: number,
  payload: Uint8Array = new Uint8Array(0),
): Buffer {
  if (payload.byteLength > MAX_FRAME_PAYLOAD_BYTES) {
    throw new Error(
      `herdr-core frame payload too large (${payload.byteLength} bytes)`,
    );
  }
  const out = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.byteLength);
  out.writeUInt32LE(channel >>> 0, 0);
  out.writeUInt8(kind & 0xff, 4);
  out.writeUInt32LE(payload.byteLength >>> 0, 5);
  if (payload.byteLength > 0) {
    out.set(payload, FRAME_HEADER_BYTES);
  }
  return out;
}

export function encodeCreditPayload(bytes: number): Uint8Array {
  const buf = Buffer.allocUnsafe(4);
  buf.writeUInt32LE(Math.max(0, Math.min(0xffffffff, Math.floor(bytes))), 0);
  return buf;
}

export function encodeResizePayload(cols: number, rows: number): Uint8Array {
  const buf = Buffer.allocUnsafe(4);
  buf.writeUInt16LE(Math.max(1, Math.min(0xffff, Math.floor(cols))), 0);
  buf.writeUInt16LE(Math.max(1, Math.min(0xffff, Math.floor(rows))), 2);
  return buf;
}

export function encodeFocusPayload(focused: boolean): Uint8Array {
  return Uint8Array.of(focused ? 1 : 0);
}

export function decodeSizeControlPayload(
  payload: Uint8Array,
): HcSizeControl | null {
  if (payload.byteLength < 5) return null;
  const view = new DataView(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength,
  );
  const cols = view.getUint16(0, true);
  const rows = view.getUint16(2, true);
  const flags = view.getUint8(4);
  return { cols, rows, leads: (flags & 1) !== 0 };
}

export function decodeResizePayload(
  payload: Uint8Array,
): { cols: number; rows: number } | null {
  if (payload.byteLength < 4) return null;
  const view = new DataView(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength,
  );
  return {
    cols: view.getUint16(0, true),
    rows: view.getUint16(2, true),
  };
}

/**
 * Incremental decoder for the 9-byte framed `herdr-core` protocol.
 */
export class FrameDecoder {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  push(chunk: Uint8Array): DecodedFrame[] {
    if (chunk.byteLength === 0) return [];
    const incoming = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.buffer =
      this.buffer.byteLength === 0
        ? incoming
        : Buffer.concat([this.buffer, incoming]);
    const frames: DecodedFrame[] = [];
    let offset = 0;
    while (this.buffer.byteLength - offset >= FRAME_HEADER_BYTES) {
      const channel = this.buffer.readUInt32LE(offset);
      const kind = this.buffer.readUInt8(offset + 4);
      const len = this.buffer.readUInt32LE(offset + 5);
      if (len > MAX_FRAME_PAYLOAD_BYTES) {
        this.buffer = Buffer.alloc(0);
        throw new Error(
          `herdr-core frame of ${len} bytes exceeds ${MAX_FRAME_PAYLOAD_BYTES}`,
        );
      }
      const end = offset + FRAME_HEADER_BYTES + len;
      if (end > this.buffer.byteLength) break;
      const payload = Buffer.from(
        this.buffer.subarray(offset + FRAME_HEADER_BYTES, end),
      );
      frames.push({ channel, kind, payload });
      offset = end;
    }
    if (offset > 0) {
      this.buffer =
        offset === this.buffer.byteLength
          ? Buffer.alloc(0)
          : Buffer.from(this.buffer.subarray(offset));
    }
    return frames;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}

export function normalizeHcSessionName(raw?: string | null): string {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : "default";
}

export function validateHcSessionName(raw: string): string {
  const name = raw.trim();
  if (!name) return "";
  if (
    name === "." ||
    name === ".." ||
    name.length > 64 ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)
  ) {
    throw new Error("session name is invalid");
  }
  return name;
}

/**
 * Resolve the default `herdr-core` socket/pipe path matching
 * `crates/herdr-core/src/paths.rs` and `platform/{unix,windows}.rs`.
 */
export function defaultHcSocketPath(options?: {
  session?: string;
  platform?: string;
  env?: Record<string, string | undefined>;
  home?: string;
  uid?: number;
}): string {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const session = normalizeHcSessionName(options?.session ?? env.HC_SESSION);

  if (env.HC_SOCKET && env.HC_SOCKET.trim().length > 0) {
    return env.HC_SOCKET.trim();
  }

  if (platform === "win32") {
    const user = (env.USERNAME ?? "").replace(/[^A-Za-z0-9]/g, "");
    return `\\\\.\\pipe\\herdr-core-${user}-${session}.sock`;
  }

  const xdgRuntime = env.XDG_RUNTIME_DIR?.trim();
  if (xdgRuntime) {
    return join(xdgRuntime, "herdr-core", `${session}.sock`);
  }

  const uid =
    options?.uid ??
    (typeof process.getuid === "function" ? process.getuid() : undefined);
  if (uid !== undefined) {
    const runUserDir = `/run/user/${uid}`;
    try {
      if (existsSync(runUserDir) && statSync(runUserDir).isDirectory()) {
        return join(runUserDir, "herdr-core", `${session}.sock`);
      }
    } catch {
      // Fall through to XDG_STATE_HOME.
    }
  }

  const home = options?.home ?? homedir();
  const stateHome = env.XDG_STATE_HOME?.trim() || join(home, ".local", "state");
  return join(stateHome, "herdr-core", session, `${session}.sock`);
}
