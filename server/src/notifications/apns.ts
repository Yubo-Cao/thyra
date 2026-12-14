import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect, type ClientHttp2Session } from "node:http2";
import type { NotificationPush } from "../../../shared/protocol/models";
import { thyraEnv } from "../config/environment";

export function providerToken(
  key: KeyObject,
  keyId: string,
  team: string,
  iat: number,
) {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const data =
    encode({ alg: "ES256", kid: keyId }) + "." + encode({ iss: team, iat });
  return (
    data +
    "." +
    sign("sha256", Buffer.from(data), {
      key,
      dsaEncoding: "ieee-p1363",
    }).toString("base64url")
  );
}

export function apnsPayload(push: NotificationPush) {
  const event = push.notification;
  const aps = {
    badge: push.badge,
    ...(event && {
      category: event.kind,
      alert: { title: event.title, body: event.body },
      ...(event.priority === "low"
        ? { "interruption-level": "passive" }
        : { sound: "default" }),
    }),
  };
  // Keep the challenge and destination intact. Trim previews, never a UTF-8 byte stream.
  const payload = {
    aps,
    thyra: { ...push, notification: event && { ...event } },
  };
  let json = JSON.stringify(payload);
  for (const length of [240, 120, 48, 0]) {
    if (Buffer.byteLength(json) <= 4096) return json;
    const item = payload.thyra.notification;
    if (!item || !("alert" in aps)) break;
    item.body = aps.alert.body = Array.from(item.body)
      .slice(0, length)
      .join("");
    item.title = aps.alert.title = Array.from(item.title).slice(0, 80).join("");
    item.choices = undefined;
    if (item.target)
      item.target = {
        ...item.target,
        workspace_title: undefined,
        tab_title: undefined,
      };
    json = JSON.stringify(payload);
  }
  if (Buffer.byteLength(json) > 4096) throw new Error("APNs payload too large");
  return json;
}

export function createApnsClient(options: {
  key: KeyObject;
  keyId: string;
  team: string;
  topic: string;
  environment: "sandbox" | "production";
  origin?: string;
}) {
  const origin =
    options.origin ??
    (options.environment === "sandbox"
      ? "https://api.sandbox.push.apple.com"
      : "https://api.push.apple.com");
  let session: ClientHttp2Session | undefined;
  let jwt = "",
    issued = 0;
  return {
    environment: options.environment,
    topic: options.topic,
    close() {
      session?.destroy();
      session = undefined;
    },
    /** Only explicit token errors revoke a registration. */
    async send(
      token: string,
      push: NotificationPush,
    ): Promise<"ok" | "invalid"> {
      const body = apnsPayload(push);
      const now = Math.floor(Date.now() / 1000);
      if (!jwt || now - issued >= 3000 || issued > now) {
        jwt = providerToken(options.key, options.keyId, options.team, now);
        issued = now;
      }
      if (!session || session.closed || session.destroyed) {
        const socket = connect(origin);
        session = socket;
        socket.on("error", () => socket.destroy());
        socket.on("goaway", () => socket.close());
        socket.setTimeout(60_000, () => socket.close());
      }
      const stream = session.request({
        ":method": "POST",
        ":path": "/3/device/" + token,
        authorization: "bearer " + jwt,
        "apns-topic": options.topic,
        "apns-push-type": "alert",
        "apns-priority": push.notification ? "10" : "5",
        "apns-expiration": String(now + 1800),
        "content-type": "application/json",
      });
      return new Promise((resolve, reject) => {
        let status: number | undefined;
        let response = "";
        const fail = () => reject(new Error("APNs request failed"));
        const timer = setTimeout(() => {
          fail();
          stream.destroy();
        }, 10000);
        stream.on("response", (headers) => {
          status = headers[":status"];
        });
        stream.on("data", (chunk) => {
          response += chunk;
        });
        stream.on("error", fail);
        stream.on("end", () => {
          if (status === 200) return resolve("ok");
          try {
            const reason = JSON.parse(response).reason;
            if (
              (status === 410 && reason === "Unregistered") ||
              (status === 400 &&
                ["BadDeviceToken", "DeviceTokenNotForTopic"].includes(reason))
            )
              return resolve("invalid");
          } catch {
            /* Non-JSON provider failure. */
          }
          fail();
        });
        stream.on("close", () => {
          clearTimeout(timer);
          fail();
        });
        stream.end(body);
      });
    },
  };
}

export function configuredApns(warn: (message: string) => void) {
  try {
    const path = thyraEnv("APNS_KEY_PATH"),
      keyId = thyraEnv("APNS_KEY_ID");
    const team = thyraEnv("APNS_TEAM_ID") ?? "2CXBZGAL4X",
      topic = thyraEnv("APNS_TOPIC") ?? "fun.yubo.thyra";
    const environment = thyraEnv("APNS_ENVIRONMENT") ?? "sandbox";
    if (
      !path ||
      !keyId ||
      !team ||
      !topic ||
      !["sandbox", "production"].includes(environment)
    )
      throw new Error();
    const key = createPrivateKey(readFileSync(path));
    if (
      key.asymmetricKeyType !== "ec" ||
      key.asymmetricKeyDetails?.namedCurve !== "prime256v1"
    )
      throw new Error();
    return createApnsClient({
      key,
      keyId,
      team,
      topic,
      environment: environment === "sandbox" ? "sandbox" : "production",
    });
  } catch {
    warn(
      "APNs disabled: check THYRA_APNS_* configuration and P-256 signing key. Live notifications remain available.",
    );
    return null;
  }
}
