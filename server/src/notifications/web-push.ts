import type {
  RelaySubscription,
  NotificationPush,
  NotificationEvent,
} from "../../../shared/protocol/models";
import { createECDH, ECDH, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import webpush from "web-push";
import {
  assertSafeDataPath,
  dataRoot,
  publishDataFile,
} from "../config/data-paths";
import { thyraEnv } from "../config/environment";
import type { TaskEvent } from "./task-events";

export interface PushPreferences {
  completed: boolean;
  blocked: boolean;
}
interface Device {
  subscription: webpush.PushSubscription;
  preferences: PushPreferences;
  /** Principal that registered it (`user:<id>`, `guest:<id>` or `local`). */
  owner?: string;
  /**
   * The same browser's subscription on the public origin, which the page left
   * through the direct path. Only the most recently registered of the pair
   * stays, so a device is notified once, by the origin its window lives on.
   */
  twin?: string;
}
interface Registry {
  version: 1;
  publicKey: string;
  privateKey: string;
  devices: Device[];
}
export interface PushTask extends TaskEvent {
  notification?: NotificationEvent;
  connectionId: string;
  connectionLabel?: string;
  runtimeGeneration: number;
}
/** Subscriptions one principal may hold, so no account can crowd out another. */
const MAX_DEVICES_PER_OWNER = 32;
/** Subscriptions all share-link guests may hold together. */
const MAX_GUEST_DEVICES = 64;
/** Sanity bound on the whole registry. */
const MAX_DEVICES = 1024;
const MAX_REGISTRY_BYTES = 16 * 1024 * 1024;

const ownerOf = (device: Device) => device.owner ?? "local";

/** A browser review asks for input, so it follows the `blocked` choice. */
const preferenceOf = (kind: TaskEvent["kind"]): keyof PushPreferences =>
  kind === "review" ? "blocked" : kind;
const MAX_BODY_BYTES = 16 * 1024;

/** Only browser push providers are valid outbound destinations, never arbitrary URLs. */
export function validatePushEndpoint(value: unknown): string {
  if (typeof value !== "string" || value.length > 4096)
    throw new Error("Invalid push endpoint");
  const url = new URL(value);
  const host = url.hostname;
  const allowed =
    host === "fcm.googleapis.com" ||
    host === "updates.push.services.mozilla.com" ||
    host.endsWith(".push.services.mozilla.com") ||
    host === "web.push.apple.com" ||
    host.endsWith(".push.apple.com") ||
    host.endsWith(".notify.windows.com");
  if (
    !allowed ||
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error("Unsupported push provider");
  return url.href;
}

function keyBytes(value: unknown, length: number): Buffer {
  if (typeof value !== "string" || !/^[\w-]+$/.test(value))
    throw new Error("Invalid push key");
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length !== length || bytes.toString("base64url") !== value)
    throw new Error("Invalid push key");
  return bytes;
}

function validateKeys(keys: RelaySubscription["keys"]) {
  const p256dh = keyBytes(keys?.p256dh, 65);
  if (p256dh[0] !== 4) throw new Error("Invalid push key");
  ECDH.convertKey(p256dh, "prime256v1");
  keyBytes(keys?.auth, 16);
  return { p256dh: keys.p256dh, auth: keys.auth };
}

// The app publisher controls the relay. Never let a client select an arbitrary host.
export function validateRelaySubscription(
  value: RelaySubscription,
): RelaySubscription {
  const origin = thyraEnv("PUSH_RELAY_ORIGIN") ?? "https://push.thyra.yubo.fun";
  const url = new URL(origin);
  if (
    url.origin !== origin ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
    typeof value?.endpoint !== "string" ||
    !value.endpoint.startsWith(origin + "/push/") ||
    !/^[\w-]{43}$/.test(value.endpoint.slice(origin.length + 6))
  )
    throw new Error("Unsupported push relay");
  return { endpoint: value.endpoint, keys: validateKeys(value.keys) };
}

// Leave room for the RFC 8291 header/tag and base64 inside a 4096-byte APNs envelope.
export function relayPayload(push: NotificationPush) {
  const event = push.notification && { ...push.notification };
  const payload = { ...push, notification: event };
  for (const length of [600, 240, 80, 0]) {
    if (!event || Buffer.byteLength(JSON.stringify(payload)) <= 2750) break;
    event.body = Array.from(event.body).slice(0, length).join("");
    event.title = Array.from(event.title).slice(0, 100).join("");
    event.choices = undefined;
    if (event.target)
      event.target = {
        ...event.target,
        workspace_title: undefined,
        tab_title: undefined,
      };
  }
  return JSON.stringify(payload);
}

export function validatePushDevice(value: unknown): Device {
  const input = value as Device | null;
  const subscription = input?.subscription;
  const preferences = input?.preferences;
  if (
    !subscription ||
    typeof preferences?.completed !== "boolean" ||
    typeof preferences.blocked !== "boolean"
  )
    throw new Error("Invalid push preferences");
  const endpoint = validatePushEndpoint(subscription.endpoint);
  return {
    subscription: { endpoint, keys: validateKeys(subscription.keys) },
    preferences: {
      completed: preferences.completed,
      blocked: preferences.blocked,
    },
    ...(typeof input.owner === "string" &&
    /^(local|(user|guest):[\w-]{1,64})$/.test(input.owner)
      ? { owner: input.owner }
      : {}),
    ...(input.twin === undefined
      ? {}
      : { twin: validatePushEndpoint(input.twin) }),
  };
}

async function readBody(req: Request): Promise<unknown> {
  if (!req.body) throw new Error("Missing request body");
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new Error("Request body too large");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    reader.releaseLock();
  }
}

export function createWebPushService(
  options: {
    subject?: string;
    path?: string;
    send?: typeof webpush.sendNotification;
    warn?: (message: string) => void;
    /** Where the installed app lives, for devices that moved off it (`twin`). */
    launchOrigin?: () => string | null;
  } = {},
) {
  const subject =
    options.subject ??
    thyraEnv("WEB_PUSH_SUBJECT") ??
    "https://github.com/Yubo-Cao/thyra/issues";
  const path =
    options.path ??
    thyraEnv("WEB_PUSH_PATH") ??
    join(dataRoot(), "web-push.json");
  const send: typeof webpush.sendNotification =
    options.send ??
    (async (subscription, payload, settings) => {
      const details = webpush.generateRequestDetails(
        subscription,
        payload ?? undefined,
        settings,
      );
      const response = await fetch(details.endpoint, {
        method: details.method,
        headers: details.headers,
        body: Uint8Array.from(details.body),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
      if (!response.ok)
        throw Object.assign(new Error("Push provider rejected delivery"), {
          statusCode: response.status,
        });
      return { statusCode: response.status, body: "", headers: {} };
    });
  const warn = options.warn ?? (() => {});
  // ponytail: one process owns this file; use a transactional store for shared deployments.
  let registry: Registry | null = null;
  let stopped = false;
  const queue: Array<() => Promise<void>> = [];
  let active = 0;

  function save(next: Registry) {
    assertSafeDataPath(path);
    const temporary = join(dirname(path), `.web-push-${randomUUID()}.tmp`);
    try {
      publishDataFile(temporary, JSON.stringify(next) + "\n");
      assertSafeDataPath(path);
      renameSync(temporary, path);
      registry = next;
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  if (subject) {
    try {
      const contact = new URL(subject);
      if (
        !(
          contact.protocol === "https:" ||
          (contact.protocol === "mailto:" && contact.pathname.includes("@"))
        )
      )
        throw new Error("Invalid VAPID subject");
      assertSafeDataPath(path);
      if (!existsSync(path))
        publishDataFile(
          path,
          JSON.stringify({
            version: 1,
            ...webpush.generateVAPIDKeys(),
            devices: [],
          }),
        );
      if (statSync(path).size > MAX_REGISTRY_BYTES)
        throw new Error("Push registry too large");
      const stored = JSON.parse(readFileSync(path, "utf8")) as Registry;
      if (
        stored.version !== 1 ||
        !Array.isArray(stored.devices) ||
        stored.devices.length > MAX_DEVICES
      )
        throw new Error("Invalid push registry");
      const ecdh = createECDH("prime256v1");
      ecdh.setPrivateKey(keyBytes(stored.privateKey, 32));
      if (ecdh.getPublicKey().toString("base64url") !== stored.publicKey)
        throw new Error("Invalid VAPID key pair");
      registry = { ...stored, devices: stored.devices.map(validatePushDevice) };
      chmodSync(path, 0o600);
    } catch {
      registry = null;
      warn(
        "Web Push unavailable: check the VAPID subject and private registry file; existing data was preserved.",
      );
    }
  }

  function forget(device: Device) {
    if (!registry || !registry.devices.includes(device)) return;
    save({
      ...registry,
      devices: registry.devices.filter((entry) => entry !== device),
    });
  }

  function browserPayload(device: Device, task: PushTask) {
    const target = {
      connectionId: task.connectionId,
      runtimeGeneration: task.runtimeGeneration,
      workspaceId: task.workspaceId,
      paneId: task.paneId,
      ...(task.kind === "review" ? { view: "browser" } : {}),
    };
    return JSON.stringify({
      ...(task.notification?.kind === "message" ? { inbox: true } : {}),
      title:
        task.notification?.kind === "message"
          ? "New Thyra message"
          : task.notification?.kind === "agent_needs_approval"
            ? "Thyra agent needs approval"
            : task.kind === "review"
              ? "Agent browser ready for review"
              : task.kind === "blocked"
                ? "Thyra agent needs input"
                : "Thyra task completed",
      // Existing Web Push subscriptions opted into routing metadata only.
      body: [
        task.message?.trim(),
        task.agent,
        task.connectionLabel?.trim(),
        task.workspaceLabel?.trim() || task.workspaceId,
        task.tabLabel?.trim() || task.tabId || task.paneId,
      ]
        .filter((part): part is string => !!part)
        .map((part) => part.slice(0, 80))
        .join(" · "),
      tag:
        task.notification?.message_id ??
        JSON.stringify([
          "thyra-task",
          task.connectionId,
          task.runtimeGeneration,
          task.paneId,
        ]),
      target,
      ...(device.twin && options.launchOrigin?.()
        ? { launchOrigin: options.launchOrigin() }
        : {}),
    });
  }

  function enqueue(
    subscription: RelaySubscription,
    payload: string,
    current: () => boolean,
    expired: () => void,
    badgeOnly = false,
  ) {
    if (!registry || stopped) return;
    if (queue.length >= 256) {
      warn("Web Push queue is full; notification dropped.");
      return;
    }
    queue.push(async () => {
      if (!registry || stopped || !current()) return;
      try {
        await send(subscription, payload, {
          ...(badgeOnly && { headers: { "X-Thyra-Badge": "1" } }),
          // A sleeping phone may wait a while for delivery; an alert this
          // old is still worth seeing.
          TTL: 1800,
          urgency: "high",
          timeout: 10_000,
          vapidDetails: {
            subject: subject!,
            publicKey: registry.publicKey,
            privateKey: registry.privateKey,
          },
        });
      } catch (error) {
        const status = (error as { statusCode?: number } | null)?.statusCode;
        if (status === 404 || status === 410) {
          try {
            expired();
          } catch {
            warn("Unable to persist expired Web Push subscription removal.");
          }
        } else
          warn(
            "Web Push delivery failed; check outbound connectivity and VAPID configuration.",
          );
      }
    });
    drain();
  }

  function drain() {
    while (!stopped && active < 4 && queue.length) {
      const item = queue.shift()!;
      active++;
      void item().finally(() => {
        active--;
        drain();
      });
    }
  }

  return {
    publicKey: () => registry?.publicKey,
    relay(
      subscription: RelaySubscription,
      push: NotificationPush,
      current: () => boolean,
      expired: () => void,
    ) {
      enqueue(
        subscription,
        relayPayload(push),
        current,
        expired,
        !push.notification,
      );
    },
    /** Subscription requests; `owner` is the logged-in principal's key. */
    async handle(req: Request, owner = "local"): Promise<Response> {
      const headers = { "Cache-Control": "no-store" };
      if (req.method === "GET")
        return Response.json(
          {
            available: Boolean(registry),
            publicKey: registry?.publicKey ?? null,
          },
          { headers },
        );
      if (req.method !== "POST" && req.method !== "DELETE")
        return new Response("Method not allowed", { status: 405, headers });
      // A custom header and JSON require a same-origin request (no CORS grant).
      if (
        req.headers.get("x-thyra-push") !== "1" ||
        req.headers.get("sec-fetch-site") === "cross-site" ||
        req.headers.get("content-type")?.split(";")[0] !== "application/json"
      )
        return new Response("Forbidden", { status: 403, headers });
      if (!registry)
        return Response.json(
          { error: "Web Push is unavailable on this server" },
          { status: 503, headers },
        );
      let input: unknown;
      try {
        input = await readBody(req);
      } catch {
        return Response.json(
          { error: "Invalid push request" },
          { status: 400, headers },
        );
      }
      let device: Device | undefined;
      let endpoint: string;
      try {
        if (req.method === "POST") {
          device = { ...validatePushDevice(input), owner };
          endpoint = device.subscription.endpoint;
        } else
          endpoint = validatePushEndpoint(
            (input as { endpoint?: unknown } | null)?.endpoint,
          );
      } catch {
        return Response.json(
          { error: "Invalid push subscription or preferences" },
          { status: 400, headers },
        );
      }
      const existing = registry.devices.find(
        (entry) => entry.subscription.endpoint === endpoint,
      );
      if (existing && ownerOf(existing) !== owner) {
        // Another principal's subscription: removing it is a no-op, and
        // re-registering needs the subscription's own keys, which only the
        // browser that holds it (now signed in as someone else) has.
        if (!device) return Response.json({ ok: true }, { headers });
        if (
          existing.subscription.keys.p256dh !==
            device.subscription.keys.p256dh ||
          existing.subscription.keys.auth !== device.subscription.keys.auth
        )
          return Response.json(
            { error: "Push subscription belongs to another account" },
            { status: 409, headers },
          );
      }
      const devices = registry.devices.filter(
        (entry) =>
          entry.subscription.endpoint !== endpoint &&
          // The other half of this device's origin pair is now stale.
          !(
            device &&
            ownerOf(entry) === owner &&
            (entry.twin === endpoint ||
              entry.subscription.endpoint === device.twin)
          ),
      );
      if (device) devices.push(device);
      const guest = owner.startsWith("guest:");
      if (
        device &&
        (devices.length > MAX_DEVICES ||
          devices.filter((entry) => ownerOf(entry) === owner).length >
            MAX_DEVICES_PER_OWNER ||
          (guest &&
            devices.filter((entry) => ownerOf(entry).startsWith("guest:"))
              .length > MAX_GUEST_DEVICES))
      )
        return Response.json(
          { error: "Push device limit reached" },
          { status: 409, headers },
        );
      try {
        save({ ...registry, devices });
      } catch {
        return Response.json(
          { error: "Unable to save push subscription" },
          { status: 500, headers },
        );
      }
      return Response.json({ ok: true }, { headers });
    },
    /**
     * Queue a notification for every subscription whose owner may see the
     * task's workspace (`sees`); subscriptions without an owner predate
     * accounts and belong to the host owner.
     */
    notify(
      task: PushTask,
      isCurrent: () => boolean,
      sees: (owner: string | undefined, endpoint: string) => boolean = () =>
        true,
    ) {
      if (!registry || stopped || !isCurrent()) return;
      for (const device of registry.devices) {
        if (
          !device.preferences[preferenceOf(task.kind)] ||
          !sees(device.owner, device.subscription.endpoint)
        )
          continue;
        enqueue(
          device.subscription,
          browserPayload(device, task),
          () =>
            !!registry?.devices.includes(device) &&
            isCurrent() &&
            sees(device.owner, device.subscription.endpoint),
          () => forget(device),
        );
      }
    },
    stop() {
      stopped = true;
      queue.length = 0;
    },
  };
}
