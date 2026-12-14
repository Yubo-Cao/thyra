/**
 * Wire-level compression negotiation shared between bridge server and web client.
 *
 * Binary message magic bytes on `/ws` and WebRTC data channels:
 * - `0x00`: Remote microphone PCM channel
 * - `0x01`: Binary terminal frame (Server -> Client)
 * - `0x02`: Binary terminal ack (Client -> Server)
 * - `0x03`: Compressed UTF-8 JSON envelope (Bidirectional)
 */

export type WireEncoding = "zstd" | "br" | "deflate";

export const COMPRESSED_ENVELOPE_MAGIC = 0x03;

export const ENVELOPE_CODEC_DEFLATE = 1;
export const ENVELOPE_CODEC_BROTLI = 2;
export const ENVELOPE_CODEC_ZSTD = 3;
export const ENVELOPE_CODEC_DICTLZ = 4;

export type EnvelopeCodecId =
  | typeof ENVELOPE_CODEC_DEFLATE
  | typeof ENVELOPE_CODEC_BROTLI
  | typeof ENVELOPE_CODEC_ZSTD
  | typeof ENVELOPE_CODEC_DICTLZ;

/** Largest decompressed JSON envelope accepted (matches WebSocket 16 MiB bound). */
export const MAX_COMPRESSED_ENVELOPE_BYTES = 16 * 1024 * 1024;

/** Binary terminal frame (0x01) extension flags for standard outer codecs. */
export const BINARY_EXT_BROTLI = 0x10;
export const BINARY_EXT_ZSTD = 0x20;
export const BINARY_EXT_OUTER_MASK = BINARY_EXT_BROTLI | BINARY_EXT_ZSTD;

const VALID_WIRE_ENCODINGS = new Set<string>(["zstd", "br", "deflate"]);

/** Parse `/ws?enc=zstd,br,deflate` into a normalized set of supported codecs. */
export function parseWireEncodings(
  param: string | null | undefined,
): ReadonlySet<WireEncoding> {
  const result = new Set<WireEncoding>();
  if (!param) return result;
  for (const part of param.split(",")) {
    const token = part.trim().toLowerCase();
    if (VALID_WIRE_ENCODINGS.has(token)) {
      result.add(token as WireEncoding);
    }
  }
  return result;
}
