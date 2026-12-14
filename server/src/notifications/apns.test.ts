import { test, expect } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import { createServer, type ServerHttp2Stream } from "node:http2";
import { once } from "node:events";
import { apnsPayload, createApnsClient } from "./apns";
import type { NotificationPush } from "../../../shared/protocol/models";

const push: NotificationPush = {
  profile_id: "s",
  badge: 3,
  notification: {
    id: "challenge",
    kind: "agent_needs_approval",
    title: "Approve?",
    body: "Run tests?",
  },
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
    expect(await client.send("bb", { profile_id: "s", badge: 0 })).toBe(
      "invalid",
    );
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
    expect(JSON.parse(body)).toMatchObject({
      aps: {
        badge: 3,
        category: "agent_needs_approval",
        alert: { body: "Run tests?" },
      },
      thyra: push,
    });
    expect(JSON.parse(requests[1]!.body).aps).toEqual({ badge: 0 });
  } finally {
    client.close();
    server.close();
  }
});
test("oversize previews keep the routing challenge", () => {
  const json = apnsPayload({
    ...push,
    notification: { ...push.notification!, body: "\u{1f680}".repeat(8192) },
  });
  expect(Buffer.byteLength(json)).toBeLessThanOrEqual(4096);
  expect(JSON.parse(json).thyra.notification.id).toBe("challenge");
});
