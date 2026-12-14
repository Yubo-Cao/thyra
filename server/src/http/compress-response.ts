import {
  brotliCompressSync,
  constants as zlibConstants,
  gzipSync,
  zstdCompressSync,
} from "node:zlib";

export type DynamicHttpEncoding = "zstd" | "br" | "gzip";

/** Minimum body size (bytes) before spending CPU on HTTP compression. */
export const HTTP_COMPRESS_MIN_BYTES = 256;
/** Largest response buffered for on-the-fly compression; bigger bodies stream raw. */
export const HTTP_COMPRESS_MAX_BYTES = 4 * 1024 * 1024;

const COMPRESSIBLE_CONTENT_TYPE =
  /^(?:text\/|application\/(?:json|javascript|ecmascript|xml|xhtml\+xml|x-ndjson|problem\+json)|image\/svg\+xml)|\+(?:json|xml)(?:\s*;|$)/i;

/**
 * Auth and session endpoints carry tokens or credentials where reflecting
 * untrusted inputs alongside secrets should never share a compressed body.
 */
const SKIP_COMPRESSION_PATH =
  /^\/(?:login|logout|sso(?:\/|$)|share(?:\/|$)|api\/(?:auth|public-auth|login|logout|sso)(?:\/|$))/;

/**
 * Pick the fastest high-ratio content coding from `Accept-Encoding` for live
 * dynamic responses, honoring RFC 9110 `q`-values and `q=0` refusals.
 * Prefers `zstd` > `br` > `gzip`: zstd level 3 is faster than gzip while
 * beating gzip ratio, and Brotli q4 gives Apple/Safari clients native high ratio.
 */
export function negotiateDynamicEncoding(
  header: string | null,
): DynamicHttpEncoding | null {
  if (!header) return null;
  const quality = new Map<string, number>();
  for (const part of header.split(",")) {
    const [rawName, ...params] = part.trim().split(";");
    const name = rawName?.trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const [key, value] = param.trim().split("=");
      if (key?.trim().toLowerCase() === "q") q = Number(value);
    }
    quality.set(name, Number.isFinite(q) && q >= 0 ? q : 0);
  }
  const weight = (name: DynamicHttpEncoding) =>
    quality.get(name) ?? quality.get("*") ?? 0;

  let best: DynamicHttpEncoding | null = null;
  let bestQ = 0;
  for (const candidate of ["zstd", "br", "gzip"] as const) {
    const q = weight(candidate);
    if (q > bestQ) {
      bestQ = q;
      best = candidate;
    }
  }
  return bestQ > 0 ? best : null;
}

export function isCompressibleContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const media = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!media || media === "text/event-stream") return false;
  return COMPRESSIBLE_CONTENT_TYPE.test(media);
}

function appendVary(headers: Headers, token: string): void {
  const existing = headers.get("vary");
  if (!existing) {
    headers.set("vary", token);
    return;
  }
  const parts = existing
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (
    parts.some(
      (part) => part === "*" || part.toLowerCase() === token.toLowerCase(),
    )
  ) {
    return;
  }
  headers.set("vary", [...parts, token].join(", "));
}

function tagEtag(etag: string, encoding: DynamicHttpEncoding): string {
  const trimmed = etag.trim();
  if (trimmed.endsWith('"') && trimmed.length >= 2) {
    return `${trimmed.slice(0, -1)}-${encoding}"`;
  }
  return trimmed;
}

function encodeBody(
  raw: Uint8Array,
  encoding: DynamicHttpEncoding,
): Uint8Array {
  if (encoding === "zstd") {
    return new Uint8Array(
      zstdCompressSync(raw, {
        params: {
          [zlibConstants.ZSTD_c_compressionLevel]: 3,
        },
      }),
    );
  }
  if (encoding === "br") {
    return new Uint8Array(
      brotliCompressSync(raw, {
        params: {
          [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
          [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
          [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
        },
      }),
    );
  }
  return new Uint8Array(gzipSync(raw, { level: 6 }));
}

/**
 * Transparently compress eligible dynamic HTTP responses (`zstd` > `br` > `gzip`)
 * whenever the client accepts a standard encoding and compression actually shrinks
 * the payload. Pre-compressed responses (e.g. `static-files.ts`), streams, auth
 * routes, HEAD requests, and small/incompressible payloads pass through untouched.
 */
export async function compressHttpResponse(
  req: Request,
  response: Response,
): Promise<Response> {
  if (
    req.method === "HEAD" ||
    response.status < 200 ||
    response.status === 204 ||
    response.status === 304 ||
    !response.body ||
    response.headers.has("content-encoding") ||
    response.headers.has("content-range")
  ) {
    return response;
  }

  let pathname: string;
  try {
    pathname = new URL(req.url).pathname;
  } catch {
    return response;
  }
  if (SKIP_COMPRESSION_PATH.test(pathname)) return response;

  if (!isCompressibleContentType(response.headers.get("content-type"))) {
    return response;
  }

  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    const size = Number(declaredLength);
    if (
      Number.isFinite(size) &&
      (size < HTTP_COMPRESS_MIN_BYTES || size > HTTP_COMPRESS_MAX_BYTES)
    ) {
      return response;
    }
  }

  const encoding = negotiateDynamicEncoding(req.headers.get("accept-encoding"));
  if (!encoding) return response;

  const raw = new Uint8Array(await response.arrayBuffer());
  if (
    raw.byteLength < HTTP_COMPRESS_MIN_BYTES ||
    raw.byteLength > HTTP_COMPRESS_MAX_BYTES
  ) {
    return new Response(raw as BodyInit, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  const compressed = encodeBody(raw, encoding);
  const headers = new Headers(response.headers);
  appendVary(headers, "Accept-Encoding");

  if (compressed.byteLength >= raw.byteLength) {
    headers.set("content-length", String(raw.byteLength));
    return new Response(raw as BodyInit, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  headers.set("content-encoding", encoding);
  headers.set("content-length", String(compressed.byteLength));
  const etag = headers.get("etag");
  if (etag) headers.set("etag", tagEtag(etag, encoding));

  return new Response(compressed as BodyInit, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
