import { randomUUID } from "node:crypto";
import type { Delivery, Sink } from "./apns";
import { authorized, publicKey } from "./vapid";
import { digest, type Limit, type openStore } from "./store";

export const defaults = {
  subscription: { burst: 10, perMinute: 10, daily: 500 },
  sender: { burst: 100, perMinute: 100, daily: 10000 },
};
const response = (status: number) => new Response(null, { status });
const opaque = (s: unknown): s is string =>
  typeof s === "string" &&
  /^[\w-]{43}$/.test(s) &&
  Buffer.from(s, "base64url").toString("base64url") === s;
type Store = ReturnType<typeof openStore>;

function manage(
  store: Store,
  origin: string,
  req: Request,
  path: string,
  body: Buffer,
) {
  const route = /^\/devices\/([\w-]+)(?:\/subscriptions\/([\w-]+))?$/.exec(
    path,
  );
  if (!route) return response(404);
  const [, device, id] = route;
  const key = req.headers.get("authorization")?.match(/^Bearer (.+)$/i)?.[1];
  if (!opaque(device) || !opaque(key)) return response(401);
  const auth = store.authenticate(device, key);
  if (
    auth !== "valid" &&
    !(
      auth === "unknown" &&
      !id &&
      req.method === "PUT" &&
      digest(key) === device
    )
  )
    return response(401);
  if (id && !opaque(id)) return response(400);
  if (!id && req.method === "GET")
    return Response.json(store.list(device), {
      headers: { "cache-control": "no-store" },
    });
  if (id && req.method === "DELETE") {
    store.revoke(device, id);
    return response(204);
  }
  if (req.method !== "PUT") return response(405);
  let data;
  try {
    data = JSON.parse(body.toString());
  } catch {
    return response(400);
  }
  if (!data || typeof data !== "object") return response(400);
  if (!id) {
    const { token, nextSecret } = data;
    if (
      typeof token !== "string" ||
      !/^(?:[a-f0-9]{2}){16,128}$/.test(token) ||
      (nextSecret !== undefined && !opaque(nextSecret))
    )
      return response(400);
    return response(
      store.register(device, nextSecret ?? key, token) ? 204 : 409,
    );
  }
  const { applicationServerKey: sender, replaces } = data;
  if (
    typeof sender !== "string" ||
    (replaces !== undefined && !opaque(replaces))
  )
    return response(400);
  try {
    publicKey(sender);
  } catch {
    return response(400);
  }
  if (!store.grant(device, id, sender, replaces)) return response(409);
  return Response.json({ endpoint: origin + "/push/" + id }, { status: 201 });
}

export function createRelay(options: {
  origin: string;
  store: Store;
  send: Sink;
  now?: () => number;
  maxBytes?: number;
  limits?: { subscription: Limit; sender: Limit };
}) {
  const {
    origin,
    store,
    send,
    limits = defaults,
    now = Date.now,
    maxBytes = 4096,
  } = options;
  const url = new URL(origin);
  if (
    url.origin !== origin ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && url.hostname === "127.0.0.1"))
  )
    throw new Error("Expected a public HTTPS origin");
  return async (req: Request) => {
    const path = new URL(req.url).pathname;
    const record = Buffer.from(await req.arrayBuffer());
    if (record.length > 4096) return response(413);
    if (!path.startsWith("/push/"))
      return manage(store, origin, req, path, record);
    if (req.method !== "POST") return response(405);
    const id = path.slice(6);
    if (!opaque(id)) return response(404);
    const sub = store.lookup(id);
    if (!sub) return response(store.retired(id) ? 410 : 404);
    if (!sub.token) return response(410);
    const headers = req.headers;
    const seconds = Math.floor(now() / 1000);
    if (!authorized(headers.get("authorization"), sub.sender, origin, seconds))
      return response(403);
    const ttl = headers.get("ttl") ?? "",
      urgency = headers.get("urgency") ?? "normal",
      topic = headers.get("topic");
    if (
      !/^\d+$/.test(ttl) ||
      !["very-low", "low", "normal", "high"].includes(urgency) ||
      (topic !== null && !/^[\w-]{1,32}$/.test(topic))
    )
      return response(400);
    if (record.length > maxBytes) return response(413);
    const background = headers.get("x-thyra-badge") === "1";
    const aps = background
      ? { "content-available": 1 }
      : {
          "mutable-content": 1,
          alert: { title: "New notification", body: "New notification" },
        };
    const body = JSON.stringify({
      aps,
      subscription: id,
      ciphertext: record.toString("base64url"),
    });
    if (Buffer.byteLength(body) > 4096) return response(413);
    if (
      headers.get("content-encoding") !== "aes128gcm" ||
      record.length < 103 ||
      record[20] !== 65 ||
      record[21] !== 4 ||
      record.readUInt32BE(16) <= record.length - 86
    )
      return response(400);
    try {
      publicKey(record.subarray(21, 86).toString("base64url"));
    } catch {
      return response(400);
    }
    const delivery: Delivery = {
      body,
      background,
      expiration:
        Number(ttl) === 0 ? 0 : seconds + Math.min(Number(ttl), 2419200),
      priority:
        background || urgency === "low" || urgency === "very-low" ? "5" : "10",
      collapse: topic ? digest(id + ":" + topic) : undefined,
    };
    if (!store.reserve(sub, limits, now())) return response(429);
    try {
      if ((await send(sub.token, delivery)) === "invalid") {
        store.unregistered(sub.device, sub.token);
        return response(410);
      }
    } catch {
      return response(503);
    }
    store.accepted(id, now());
    return new Response(null, {
      status: 201,
      headers: { Location: origin + "/messages/" + randomUUID() },
    });
  };
}
