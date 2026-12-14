import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect, type ClientHttp2Session } from "node:http2";

export type Delivery = {
  body: string;
  expiration: number;
  priority: "5" | "10";
  collapse?: string;
  background: boolean;
};
export type Sink = (
  token: string,
  delivery: Delivery,
) => Promise<"ok" | "invalid">;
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
    async send(token: string, delivery: Delivery): Promise<"ok" | "invalid"> {
      const { body } = delivery;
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
        "apns-push-type": delivery.background ? "background" : "alert",
        ...(delivery.collapse && { "apns-collapse-id": delivery.collapse }),
        "apns-priority": delivery.priority,
        "apns-expiration": String(delivery.expiration),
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
          if (status === 410) return resolve("invalid");
          try {
            const reason = JSON.parse(response).reason;
            if (
              status === 400 &&
              ["BadDeviceToken", "DeviceTokenNotForTopic"].includes(reason)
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

export function configuredApns(env: NodeJS.ProcessEnv) {
  const path = env.APNS_KEY_PATH,
    keyId = env.APNS_KEY_ID;
  if (!path && !keyId) return null;
  const team = env.APNS_TEAM_ID ?? "2CXBZGAL4X",
    topic = env.APNS_TOPIC ?? "fun.yubo.thyra";
  const environment = env.APNS_ENVIRONMENT ?? "sandbox";
  if (
    !path ||
    !keyId ||
    !team ||
    !topic ||
    (environment !== "sandbox" && environment !== "production")
  )
    throw new Error("Invalid APNs settings");
  const key = createPrivateKey(readFileSync(path));
  if (
    key.asymmetricKeyType !== "ec" ||
    key.asymmetricKeyDetails?.namedCurve !== "prime256v1"
  )
    throw new Error("Expected P-256 key");
  return createApnsClient({ key, keyId, team, topic, environment });
}
