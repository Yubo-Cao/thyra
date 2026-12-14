import { test, expect, afterEach } from "bun:test";
import { randomBytes } from "node:crypto";
import webpush from "web-push";
import { authorized } from "./vapid";
import { digest, openStore } from "./store";
import { createRelay, defaults } from "./relay";
import type { Delivery } from "./apns";

const origin = "https://relay.example",
  subject = "mailto:admin@example.com";
const sender = { ...webpush.generateVAPIDKeys(), subject };
const random = () => randomBytes(32).toString("base64url");
const secret = random(),
  device = digest(secret),
  token = "01".repeat(32);
const path = "/devices/" + device,
  subs = path + "/subscriptions/";
const key = { applicationServerKey: sender.publicKey };
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

test("VAPID requires the bound signer, audience, signature and a current 24h window", () => {
  const now = Math.floor(Date.now() / 1000);
  const header = (aud = origin, pair = sender) =>
    webpush.getVapidHeaders(
      aud,
      subject,
      pair.publicKey,
      pair.privateKey,
      "aes128gcm",
    ).Authorization;
  const good = header();
  expect(authorized(good, sender.publicKey, origin, now)).toBe(true);
  expect(
    authorized(header("https://other.example"), sender.publicKey, origin, now),
  ).toBe(false);
  const other = { ...webpush.generateVAPIDKeys(), subject };
  expect(authorized(header(origin, other), sender.publicKey, origin, now)).toBe(
    false,
  );
  expect(
    authorized(
      header(origin, other).replace(other.publicKey, sender.publicKey),
      sender.publicKey,
      origin,
      now,
    ),
  ).toBe(false);
  expect(authorized(good, sender.publicKey, origin, now + 86400)).toBe(false);
  expect(authorized(good, sender.publicKey, origin, now - 86400)).toBe(false);
});

async function fixture(limits = defaults) {
  const store = openStore(":memory:");
  cleanup.push(() => store.db.close());
  const deliveries: Delivery[] = [];
  let now = Date.now(),
    invalid = false;
  const relay = createRelay({
    store,
    origin,
    limits,
    now: () => now,
    send: async (t, d) => {
      expect(t).toBe(token);
      deliveries.push(d);
      return invalid ? "invalid" : "ok";
    },
  });
  const manage = (url: string, body?: unknown, auth = secret, method = "PUT") =>
    relay(
      new Request(origin + url, {
        method,
        headers: { authorization: "Bearer " + auth },
        body: JSON.stringify(body),
      }),
    );
  const id = random();
  expect((await manage(path, { token }, random())).status).toBe(401);
  expect((await manage(path, { token })).status).toBe(204);
  expect((await manage(subs + id, key)).status).toBe(201);
  const details = webpush.generateRequestDetails(
    {
      endpoint: origin + "/push/" + id,
      keys: {
        p256dh: webpush.generateVAPIDKeys().publicKey,
        auth: randomBytes(16).toString("base64url"),
      },
    },
    "secret",
    { vapidDetails: sender, TTL: 75, topic: "one", urgency: "low" },
  );
  const post = async (
    which = id,
    headers: Record<string, string> = {},
    body = details.body,
  ) =>
    (
      await relay(
        new Request(origin + "/push/" + which, {
          method: "POST",
          headers: { ...details.headers, ...headers } as HeadersInit,
          body: Uint8Array.from(body),
        }),
      )
    ).status;
  return {
    manage,
    post,
    id,
    deliveries,
    details,
    invalidate: () => {
      invalid = true;
    },
    advance: (s: number) => {
      now += 1000 * s;
    },
    now,
  };
}

test("web-push records pass through unchanged, size and header limits apply", async () => {
  const f = await fixture();
  expect(await f.post(random())).toBe(404);
  expect(await f.post(f.id, { Authorization: "" })).toBe(403);
  expect(await f.post(f.id, { TTL: "-1" })).toBe(400);
  expect(await f.post(f.id, { Topic: "a/b" })).toBe(400);
  expect(await f.post(f.id, { Urgency: "urgent" })).toBe(400);
  expect(await f.post(f.id, {}, Buffer.alloc(3000))).toBe(413);
  expect(await f.post()).toBe(201);
  const [delivery] = f.deliveries;
  expect(delivery).toMatchObject({
    priority: "5",
    expiration: Math.floor(f.now / 1000) + 75,
    collapse: digest(f.id + ":one"),
  });
  expect(JSON.parse(delivery.body)).toMatchObject({
    subscription: f.id,
    ciphertext: f.details.body.toString("base64url"),
    aps: { "mutable-content": 1, alert: { title: "New notification" } },
  });
  expect(await (await f.manage(path, undefined, secret, "GET")).json()).toEqual(
    [{ id: f.id, last: f.now, pushes: 1 }],
  );
});
test("device proof, credential rotation, replacement and revocation", async () => {
  const f = await fixture();
  const next = random(),
    id = random();
  expect((await f.manage(path, { token, nextSecret: next })).status).toBe(204);
  expect((await f.manage(subs + id, key)).status).toBe(401);
  expect(
    (await f.manage(subs + id, { ...key, replaces: f.id }, next)).status,
  ).toBe(201);
  expect(await f.post()).toBe(410);
  expect(await f.post(id)).toBe(201);
  expect((await f.manage(subs + id, undefined, secret, "DELETE")).status).toBe(
    401,
  );
  expect((await f.manage(subs + id, undefined, next, "DELETE")).status).toBe(
    204,
  );
  expect(await f.post(id)).toBe(410);
});
test("APNs unregistration retires all grants for the token", async () => {
  const f = await fixture(),
    id = random();
  await f.manage(subs + id, key);
  f.invalidate();
  expect(await f.post()).toBe(410);
  expect(await f.post(id)).toBe(410);
  expect(f.deliveries).toHaveLength(1);
});
test("late APNs failure cannot retire a new token", () => {
  const store = openStore(":memory:");
  try {
    store.register(device, secret, token);
    const id = random();
    store.grant(device, id, sender.publicKey);
    store.register(device, secret, "02".repeat(32));
    store.unregistered(device, token);
    expect(store.list(device)).toHaveLength(1);
  } finally {
    store.db.close();
  }
});
test("per-subscription bucket refills, sender quota spans endpoints", async () => {
  const f = await fixture({
      subscription: { burst: 1, perMinute: 1, daily: 2 },
      sender: { burst: 2, perMinute: 1, daily: 3 },
    }),
    id = random();
  await f.manage(subs + id, key);
  expect(await f.post()).toBe(201);
  expect(await f.post()).toBe(429);
  expect(await f.post(id)).toBe(201);
  const third = random();
  await f.manage(subs + third, key);
  expect(await f.post(third)).toBe(429);
  f.advance(60);
  expect(await f.post()).toBe(201);
  f.advance(60);
  expect(await f.post()).toBe(429);
  expect(await f.post(third)).toBe(429);
});
