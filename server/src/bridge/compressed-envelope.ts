import {
  brotliCompressSync,
  brotliDecompressSync,
  constants as zlibConstants,
  deflateRawSync,
  inflateRawSync,
  zstdCompressSync,
  zstdDecompressSync,
} from "node:zlib";
import {
  COMPRESSED_ENVELOPE_MAGIC,
  ENVELOPE_CODEC_BROTLI,
  ENVELOPE_CODEC_DEFLATE,
  ENVELOPE_CODEC_DICTLZ,
  ENVELOPE_CODEC_ZSTD,
  type EnvelopeCodecId,
  MAX_COMPRESSED_ENVELOPE_BYTES,
  type WireEncoding,
} from "../../../shared/wireCodec";
import { thyraDictLzDecode } from "./terminal-dict-lz";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function wrapEnvelope(
  codec: EnvelopeCodecId,
  compressed: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(compressed.byteLength + 2);
  out[0] = COMPRESSED_ENVELOPE_MAGIC;
  out[1] = codec;
  out.set(compressed, 2);
  return out;
}

/**
 * Compress a UTF-8 JSON message into a binary `0x03` envelope using the best
 * standard codec advertised by the peer (`br` > `zstd` > `deflate`).
 * Returns null if compression does not strictly reduce byte count.
 */
export function encodeCompressedEnvelope(
  json: string,
  encodings: ReadonlySet<WireEncoding>,
): Uint8Array | null {
  if (encodings.size === 0) return null;
  const raw = Buffer.from(json, "utf8");
  if (raw.byteLength < 32) return null;

  let codec: EnvelopeCodecId;
  let compressed: Uint8Array;

  if (encodings.has("br")) {
    codec = ENVELOPE_CODEC_BROTLI;
    compressed = brotliCompressSync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: raw.byteLength >= 4096 ? 5 : 4,
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
      },
    });
  } else if (encodings.has("zstd")) {
    codec = ENVELOPE_CODEC_ZSTD;
    compressed = zstdCompressSync(raw, {
      params: {
        [zlibConstants.ZSTD_c_compressionLevel]: 3,
      },
    });
  } else if (encodings.has("deflate")) {
    codec = ENVELOPE_CODEC_DEFLATE;
    compressed = deflateRawSync(raw);
  } else {
    return null;
  }

  if (compressed.byteLength + 2 >= raw.byteLength) return null;
  return wrapEnvelope(codec, compressed);
}

/**
 * Decompress a binary `0x03` envelope received from a client (`deflate`, `br`,
 * `zstd`, or stateless `ThyraDictLZ`) back into its UTF-8 JSON string.
 */
export function decodeCompressedEnvelope(
  bytes: Uint8Array,
  maxBytes = MAX_COMPRESSED_ENVELOPE_BYTES,
): string {
  if (bytes.byteLength < 2 || bytes[0] !== COMPRESSED_ENVELOPE_MAGIC) {
    throw new Error("Not a compressed JSON envelope");
  }
  const codec = bytes[1];
  const payload = bytes.subarray(2);
  let raw: Uint8Array;
  switch (codec) {
    case ENVELOPE_CODEC_DEFLATE:
      raw = inflateRawSync(payload, { maxOutputLength: maxBytes });
      break;
    case ENVELOPE_CODEC_BROTLI:
      raw = brotliDecompressSync(payload, { maxOutputLength: maxBytes });
      break;
    case ENVELOPE_CODEC_ZSTD:
      raw = zstdDecompressSync(payload, { maxOutputLength: maxBytes });
      break;
    case ENVELOPE_CODEC_DICTLZ:
      raw = thyraDictLzDecode(payload, undefined, maxBytes);
      break;
    default:
      throw new Error(`Unsupported compressed envelope codec: ${codec}`);
  }
  return utf8Decoder.decode(raw);
}
