import { describe, expect, test } from "bun:test";
import {
  brotliDecompressSync,
  gunzipSync,
  zstdDecompressSync,
} from "node:zlib";
import {
  compressHttpResponse,
  isCompressibleContentType,
  negotiateDynamicEncoding,
} from "./compress-response";

describe("dynamic HTTP response compression", () => {
  test("negotiates zstd > br > gzip and respects RFC 9110 q-values", () => {
    expect(negotiateDynamicEncoding("gzip, deflate, br, zstd")).toBe("zstd");
    expect(negotiateDynamicEncoding("br, gzip, deflate")).toBe("br");
    expect(negotiateDynamicEncoding("gzip, deflate")).toBe("gzip");
    expect(negotiateDynamicEncoding("zstd;q=0, br, gzip")).toBe("br");
    expect(negotiateDynamicEncoding("zstd;q=0.5, br;q=0.9, gzip;q=1")).toBe(
      "gzip",
    );
    expect(negotiateDynamicEncoding("zstd;q=0, br;q=0, gzip;q=0")).toBeNull();
    expect(negotiateDynamicEncoding(null)).toBeNull();
  });

  test("identifies compressible content types and excludes SSE/binary", () => {
    expect(isCompressibleContentType("application/json; charset=utf-8")).toBe(
      true,
    );
    expect(isCompressibleContentType("text/plain; charset=utf-8")).toBe(true);
    expect(isCompressibleContentType("image/svg+xml")).toBe(true);
    expect(isCompressibleContentType("application/problem+json")).toBe(true);
    expect(isCompressibleContentType("text/event-stream")).toBe(false);
    expect(isCompressibleContentType("image/png")).toBe(false);
    expect(isCompressibleContentType("audio/x-thyra-adpcm")).toBe(false);
    expect(isCompressibleContentType("application/octet-stream")).toBe(false);
  });

  test("compresses dynamic JSON responses with zstd, br, and gzip", async () => {
    const payload = JSON.stringify({
      panes: Array.from({ length: 24 }, (_, i) => ({
        pane_id: `w1:p${i}`,
        title: `Claude Code workspace ${i}`,
        status: "running",
      })),
    });

    for (const [accept, expected, decode] of [
      ["gzip, deflate, br, zstd", "zstd", zstdDecompressSync],
      ["br, gzip, deflate", "br", brotliDecompressSync],
      ["gzip", "gzip", gunzipSync],
    ] as const) {
      const req = new Request("https://thyra.example/api/browser", {
        headers: { "accept-encoding": accept },
      });
      const res = new Response(payload, {
        headers: {
          "content-type": "application/json; charset=utf-8",
          etag: '"v1"',
          vary: "Origin",
        },
      });
      const out = await compressHttpResponse(req, res);
      expect(out.headers.get("content-encoding")).toBe(expected);
      expect(out.headers.get("vary")).toBe("Origin, Accept-Encoding");
      expect(out.headers.get("etag")).toBe(`"v1-${expected}"`);
      const wire = new Uint8Array(await out.arrayBuffer());
      expect(wire.byteLength).toBeLessThan(payload.length / 3);
      expect(out.headers.get("content-length")).toBe(String(wire.byteLength));
      expect(decode(wire).toString("utf8")).toBe(payload);
    }
  });

  test("skips auth routes, SSE, HEAD, pre-encoded, tiny, and incompressible bodies", async () => {
    const bigJson = JSON.stringify({ message: "hello ".repeat(200) });

    const authRes = await compressHttpResponse(
      new Request("https://thyra.example/api/auth/session", {
        headers: { "accept-encoding": "zstd, br, gzip" },
      }),
      Response.json({ message: "hello ".repeat(200) }),
    );
    expect(authRes.headers.get("content-encoding")).toBeNull();

    const sseRes = await compressHttpResponse(
      new Request("https://thyra.example/api/events", {
        headers: { "accept-encoding": "zstd, br, gzip" },
      }),
      new Response(bigJson, {
        headers: { "content-type": "text/event-stream" },
      }),
    );
    expect(sseRes.headers.get("content-encoding")).toBeNull();

    const tinyRes = await compressHttpResponse(
      new Request("https://thyra.example/api/browser", {
        headers: { "accept-encoding": "zstd, br, gzip" },
      }),
      Response.json({ ok: true }),
    );
    expect(tinyRes.headers.get("content-encoding")).toBeNull();

    const headRes = await compressHttpResponse(
      new Request("https://thyra.example/api/browser", {
        method: "HEAD",
        headers: { "accept-encoding": "zstd, br, gzip" },
      }),
      new Response(bigJson, {
        headers: { "content-type": "application/json" },
      }),
    );
    expect(headRes.headers.get("content-encoding")).toBeNull();

    const preEncoded = await compressHttpResponse(
      new Request("https://thyra.example/assets/app.js", {
        headers: { "accept-encoding": "zstd, br, gzip" },
      }),
      new Response(bigJson, {
        headers: {
          "content-type": "text/javascript",
          "content-encoding": "br",
        },
      }),
    );
    expect(preEncoded.headers.get("content-encoding")).toBe("br");
  });
});
