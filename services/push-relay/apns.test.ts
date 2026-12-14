import { test, expect } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import { createServer, type ServerHttp2Stream } from "node:http2";
import { once } from "node:events";
import { createApnsClient } from "./apns";

const push = {
  body: JSON.stringify({
    aps: { "mutable-content": 1, alert: { body: "New notification" } },
    ciphertext: "opaque",
  }),
  priority: "10" as const,
  expiration: 123,
  background: false,
  collapse: "topic",
};
test("signs ES256 and delivers alert and badge over HTTP/2, distinguishes invalid tokens", async () => {
  const before = Math.floor(Date.now() / 1000);
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const server = createServer();
  const requests: { headers: Record<string, unknown>; body: string }[] = [];
  server.on("stream", (stream, headers) => {
    let body = "";
    stream.on("data", (chunk) => {
      body += chunk;
    });
    stream.on("end", () => {
      requests.push({ headers, body });
      (stream as ServerHttp2Stream).respond({
        ":status": [200, 410, 403][requests.length - 1],
      });
      stream.end(
        ["", '{"reason":"Unregistered"}', '{"reason":"InvalidProviderToken"}'][
          requests.length - 1
        ],
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const client = createApnsClient({
    key: privateKey,
    keyId: "KEY",
    team: "TEAM",
    topic: "fun.yubo.thyra",
    environment: "sandbox",
    origin: "http://127.0.0.1:" + port,
  });
  try {
    expect(await client.send("aa", push)).toBe("ok");
    expect(
      await client.send("bb", {
        ...push,
        background: true,
        priority: "5",
        expiration: 0,
      }),
    ).toBe("invalid");
    expect(await client.send("cc", push).catch(() => "failed")).toBe("failed");
    expect(requests.length).toBe(3);
    const { headers, body } = requests[0]!;
    expect(headers).toMatchObject({
      ":path": "/3/device/aa",
      ":method": "POST",
      "apns-topic": "fun.yubo.thyra",
      "apns-push-type": "alert",
    });
    const [h, p, s] = String(headers.authorization).slice(7).split(".");
    expect(
      verify(
        "sha256",
        Buffer.from(h + "." + p),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(s!, "base64url"),
      ),
    ).toBe(true);
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({
      alg: "ES256",
      kid: "KEY",
    });
    const claims = JSON.parse(Buffer.from(p!, "base64url").toString());
    expect(claims.iss).toBe("TEAM");
    expect(claims.iat).toBeGreaterThanOrEqual(before);
    expect(claims.iat).toBeLessThanOrEqual(Date.now() / 1000);
    expect(headers.authorization).toBe(requests[1]!.headers.authorization);

    expect(body).toBe(push.body);
    expect(headers).toMatchObject({
      "apns-priority": "10",
      "apns-expiration": "123",
      "apns-collapse-id": "topic",
    });
    expect(requests[1]!.headers).toMatchObject({
      "apns-push-type": "background",
      "apns-priority": "5",
      "apns-expiration": "0",
    });
  } finally {
    client.close();
    server.close();
  }
});
