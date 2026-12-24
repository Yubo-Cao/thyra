import type { ServerWebSocket } from "bun";
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type {
  BridgeNotificationsRegisterParams as Registration,
  BridgeNotificationsKeyResult,
  BridgeNotificationsRegisterResult,
  NotificationEvent,
  NotificationPush,
  NotificationTarget,
} from "../../../shared/protocol/generated";
import type { BoardMessage } from "../../../shared/messageBoard";
import type { ClientRegistry } from "../bridge/client-registry";
import type { HerdrCoreAdapter } from "../herdr-core/rpc-adapter";
import { validateRelaySubscription } from "./web-push";
import { parseScreen, screen, waiting } from "./prompt";
import type { createWebPushService, PushTask } from "./web-push";

type Socket = ServerWebSocket<unknown>;
type Stored = Pick<Registration, "device_id" | "profile_id"> & {
  owner: string;
  endpoint: string;
  keys: string;
  preferences: string;
};
type Pending = {
  event: NotificationEvent;
  fingerprint: string;
  current: () => boolean;
  expires: number;
};
const kinds = [
  "agent_finished",
  "agent_needs_input",
  "agent_needs_approval",
  "message",
] as const;
const paneKey = (connection: string, pane: string) =>
  JSON.stringify([connection, pane]);
const uuid = (v: unknown) =>
  typeof v === "string" &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v);
type Params = Record<string, unknown>;
function validate(p: Params): Registration {
  const r = p as Registration;
  if (
    !uuid(r.device_id) ||
    !uuid(r.profile_id) ||
    typeof r.foreground !== "boolean" ||
    !Array.isArray(r.viewing) ||
    r.viewing.length > 32 ||
    r.viewing.some((v) => typeof v !== "string" || v.length > 256) ||
    kinds.some((k) => typeof r.preferences?.[k] !== "boolean")
  )
    throw new Error("Invalid notification registration");
  return {
    ...r,
    subscription:
      r.subscription === undefined
        ? undefined
        : validateRelaySubscription(r.subscription),
    preferences: {
      agent_finished: r.preferences.agent_finished,
      agent_needs_input: r.preferences.agent_needs_input,
      agent_needs_approval: r.preferences.agent_needs_approval,
      message: r.preferences.message,
    },
  };
}

/** What a message says on a lock screen: its text without Markdown marks. */
export function messagePreview(m: BoardMessage): string {
  const text = m.body.trim() || (m.questions ?? [])[0]?.prompt || "";
  const plain =
    m.format === "markdown" || !m.body.trim()
      ? text
          .replace(/^\s*(`{3,}|~{3,}).*$/gm, "")
          .replace(/^\s{0,3}(?:#{1,6}|>)\s+/gm, "")
          .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|?)+\s*$/gm, "")
          .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
          .replace(/(\*\*|__|`)(.+?)\1/g, "$2")
          .replace(/\n{2,}/g, "\n")
          .trim()
      : text;
  return (
    plain ||
    m.attachments.map((a) => a.label).join(", ") ||
    m.author_label
  ).slice(0, 1600);
}

export function createNotifications(deps: {
  db: Database;
  registry: Pick<ClientRegistry, "clients" | "socketPrincipals" | "safeSend">;
  webPush: Pick<
    ReturnType<typeof createWebPushService>,
    "notify" | "publicKey" | "relay"
  >;
  unread: (owner: string) => number;
  sees: (owner: string, target: NotificationTarget) => boolean;
  enabled: (owner: string) => boolean;
  defaultId: () => string;
  generation: (connection: string) => number | undefined;
}) {
  const { db, registry } = deps;
  const live = new WeakMap<Socket, Registration>();
  const views = new WeakMap<
    Socket,
    { endpoint: string; connection: string; pane: string }
  >();
  const pending = new Map<string, Pending>();
  const revisions = new Map<string, string>();
  const recent = new Map<string, number[]>();
  const devices = db.query<Stored, []>(
    "SELECT * FROM notification_subscriptions",
  );
  const remove = db.query(
    "DELETE FROM notification_subscriptions WHERE owner=? AND device_id=? AND endpoint=?",
  );
  function badge(owner: string) {
    let count = deps.unread(owner);
    for (const { event, current, expires } of pending.values()) {
      if (
        event.kind === "agent_needs_approval" &&
        current() &&
        expires > Date.now() &&
        deps.sees(owner, event.target!)
      )
        count++;
    }
    return count;
  }
  const stillRegistered = db.query(
    "SELECT 1 FROM notification_subscriptions WHERE owner=? AND device_id=? AND endpoint=? AND preferences=? AND keys=? AND profile_id=?",
  );
  function key(): BridgeNotificationsKeyResult {
    return { applicationServerKey: deps.webPush.publicKey() };
  }
  function register(
    ws: Socket,
    owner: string,
    p: Params,
  ): BridgeNotificationsRegisterResult {
    const r = validate(p);
    const subscription = r.subscription;
    const relay =
      !!subscription &&
      !!deps.webPush.publicKey() &&
      kinds.some((k) => r.preferences[k]);
    db.transaction(() => {
      db.run(
        "DELETE FROM notification_subscriptions WHERE owner=? AND device_id=?",
        [owner, r.device_id],
      );
      if (!relay || !subscription) return;
      const keys = JSON.stringify(subscription.keys);
      const existing = db
        .query<{ keys: string }, [string]>(
          "SELECT keys FROM notification_subscriptions WHERE endpoint=?",
        )
        .get(subscription.endpoint);
      if (existing && existing.keys !== keys)
        throw new Error("Subscription already registered");
      if (
        (db
          .query<{ n: number }, [string]>(
            "SELECT count(*) AS n FROM notification_subscriptions WHERE owner=?",
          )
          .get(owner)?.n ?? 0) >= 32
      )
        throw new Error("Device limit reached");
      db.run(
        "INSERT OR REPLACE INTO notification_subscriptions VALUES(?,?,?,?,?,?)",
        [
          subscription.endpoint,
          owner,
          r.device_id,
          r.profile_id,
          keys,
          JSON.stringify(r.preferences),
        ],
      );
    })();
    live.set(ws, r);
    return { badge: badge(owner), relay };
  }
  function view(ws: Socket, p: Params) {
    views.delete(ws);
    if (
      typeof p.endpoint === "string" &&
      p.endpoint.length <= 4096 &&
      typeof p.connection_id === "string" &&
      typeof p.pane_id === "string"
    )
      views.set(ws, {
        endpoint: p.endpoint,
        connection: p.connection_id,
        pane: p.pane_id,
      });
    return { ok: true };
  }
  function allowed(key: string) {
    const now = Date.now();
    const times = (recent.get(key) ?? []).filter((t) => t > now - 60000);
    if (times.length >= 8) return false;
    if (recent.size >= 2048) recent.delete(recent.keys().next().value!);
    recent.set(key, [...times, now]);
    return true;
  }
  function publish({
    event,
    ownerOnly,
    web,
    current = () => true,
    badgeTarget,
  }: {
    event?: NotificationEvent;
    ownerOnly?: string;
    web?: PushTask;
    current?: () => boolean;
    badgeTarget?: NotificationTarget;
  }) {
    if (!current()) return;
    const target = event?.target ?? badgeTarget;
    const sees = (owner: string) =>
      ownerOnly
        ? ownerOnly === owner && deps.enabled(owner)
        : !!target && deps.sees(owner, target);
    const visible = (owner: string, endpoint: string) => {
      for (const ws of registry.clients) {
        const v = views.get(ws);
        if (
          v &&
          v.endpoint === endpoint &&
          v.connection === target?.connection_id &&
          v.pane === target.pane_id &&
          registry.socketPrincipals.get(ws)?.key === owner
        )
          return true;
      }
      return false;
    };
    if (web && event)
      deps.webPush.notify(
        { ...web, notification: event },
        current,
        (key, endpoint) =>
          sees(key ?? "local") && !visible(key ?? "local", endpoint),
      );
    const delivered = new Set<string>();
    const payload = (
      owner: string,
      profile_id: string,
      show: boolean,
    ): NotificationPush => ({
      profile_id,
      badge: badge(owner),
      notification: show ? event : undefined,
    });
    for (const ws of registry.clients) {
      const r = live.get(ws),
        owner = registry.socketPrincipals.get(ws)?.key;
      if (!owner || !r || !sees(owner)) continue;
      const key = owner + "/" + r.device_id;
      if (delivered.has(key)) continue;
      const viewing =
        r.foreground &&
        // A card is never on the screen that the agent runs in.
        event?.kind !== "message" &&
        target?.connection_id === deps.defaultId() &&
        r.viewing.includes(target.pane_id);
      if (!r.foreground && r.subscription && deps.webPush.publicKey()) continue;
      const push = payload(
        owner,
        r.profile_id,
        !!event && r.preferences[event.kind] && !viewing,
      );
      if (registry.safeSend(ws, JSON.stringify(push), "notification"))
        delivered.add(key);
    }
    if (!deps.webPush.publicKey()) return;
    for (const d of devices.all()) {
      if (delivered.has(d.owner + "/" + d.device_id) || !sees(d.owner))
        continue;
      const prefs = JSON.parse(d.preferences);
      if (
        event &&
        !prefs[event.kind] &&
        event.kind !== "message" &&
        event.kind !== "agent_needs_approval"
      )
        continue;
      let subscription;
      try {
        subscription = validateRelaySubscription({
          endpoint: d.endpoint,
          keys: JSON.parse(d.keys),
        });
      } catch {
        continue;
      }
      deps.webPush.relay(
        subscription,
        payload(d.owner, d.profile_id, !!event && prefs[event.kind]),
        () =>
          current() &&
          sees(d.owner) &&
          !!stillRegistered.get(
            d.owner,
            d.device_id,
            d.endpoint,
            d.preferences,
            d.keys,
            d.profile_id,
          ),
        () => remove.run(d.owner, d.device_id, d.endpoint),
      );
    }
  }
  function refresh(target: NotificationTarget) {
    // A badge-only update has the same workspace visibility as its alert.
    publish({ badgeTarget: target });
  }
  function invalidate(connection: string, pane: string) {
    const key = paneKey(connection, pane);
    revisions.delete(key);
    const previous = pending.get(key);
    pending.delete(key);
    if (previous?.event.kind === "agent_needs_approval")
      refresh(previous.event.target!);
  }
  async function task(
    task: PushTask,
    herdr: Pick<HerdrCoreAdapter, "call">,
    current: () => boolean,
  ) {
    const key = paneKey(task.connectionId, task.paneId);
    const id = randomUUID();
    revisions.set(key, id);
    const text = await screen(herdr, task.paneId).catch(() => "");
    if (revisions.get(key) !== id) return;
    revisions.delete(key);
    if (!current()) return;
    const parsed = parseScreen(task.agent, text);
    const approval = "approval" in parsed && parsed.approval;
    const kind =
      task.kind === "completed"
        ? "agent_finished"
        : approval
          ? "agent_needs_approval"
          : "agent_needs_input";
    const target = {
      connection_id: task.connectionId,
      connection_generation: task.runtimeGeneration,
      workspace_id: task.workspaceId,
      pane_id: task.paneId,
      tab_id: task.tabId,
      workspace_title: task.workspaceLabel,
      tab_title: task.tabLabel,
    };
    const action =
      kind === "agent_finished"
        ? "finished"
        : approval
          ? "needs approval"
          : "needs input";
    const event: NotificationEvent = {
      id,
      kind,
      target,
      agent: task.agent,
      title:
        task.agent +
        " " +
        action +
        " · " +
        [
          task.connectionLabel,
          task.workspaceLabel || task.workspaceId,
          task.tabLabel || task.tabId,
        ]
          .filter(Boolean)
          .join(" / "),
      body:
        (kind === "agent_finished" ? parsed.summary : parsed.question) ||
        task.workspaceLabel ||
        task.workspaceId,
      choices: "choices" in parsed ? parsed.choices : undefined,
    };
    if (task.kind === "blocked" && text) {
      const previous = pending.get(key);
      if (previous?.fingerprint === parsed.fingerprint) return;
      pending.set(key, {
        event,
        current,
        fingerprint: parsed.fingerprint,
        expires: Date.now() + 1800000,
      });
    }
    if (allowed(key)) publish({ event, web: task, current });
    else if (approval) refresh(target);
  }
  function message(owner: string, m: BoardMessage, created: boolean) {
    if (!created || !allowed("message/" + owner))
      return publish({ ownerOnly: owner });
    const s = m.source;
    const connection_id = s?.connection_id ?? deps.defaultId();
    const generation =
      s?.pane_id && s.workspace_id ? deps.generation(connection_id) : undefined;
    const target =
      generation === undefined
        ? undefined
        : {
            connection_id,
            connection_generation: generation,
            workspace_id: s!.workspace_id!,
            pane_id: s!.pane_id!,
          };
    const event: NotificationEvent = {
      id: m.id,
      kind: "message",
      title: m.title,
      body: messagePreview(m),
      priority: m.priority,
      choices: m.choices,
      reply_requested: m.reply_requested,
      message_id: m.id,
      agent: m.author_label,
      target,
    };
    publish({
      event,
      ownerOnly: owner,
      web: {
        kind: "blocked",
        agent: m.author_label,
        connectionId: connection_id,
        runtimeGeneration: generation ?? 0,
        workspaceId: s?.workspace_id ?? "",
        paneId: s?.pane_id ?? "",
      },
    });
  }
  async function respond(
    connection: string,
    herdr: Pick<HerdrCoreAdapter, "call">,
    p: Params,
    valid: () => boolean,
  ) {
    const pane = p.pane_id;
    if (typeof pane !== "string") throw new Error("Invalid pane");
    const key = paneKey(connection, pane);
    const entry = pending.get(key);
    const stale = () => new Error("Prompt changed or expired. Check the pane.");
    if (
      !entry ||
      entry.event.id !== p.notification_id ||
      !entry.current() ||
      entry.expires <= Date.now()
    )
      throw stale();
    const info = (await herdr.call("pane.get", { pane_id: pane }, 3000))?.pane;
    if (
      info?.pane_id !== pane ||
      info.workspace_id !== entry.event.target!.workspace_id ||
      info.agent !== entry.event.agent ||
      !waiting(info.agent_status)
    )
      throw stale();
    const parsed = parseScreen(info.agent, await screen(herdr, pane));
    if (
      pending.get(key) !== entry ||
      parsed.fingerprint !== entry.fingerprint ||
      !entry.current() ||
      !valid() ||
      entry.expires <= Date.now()
    )
      throw stale();
    let input: { keys: string[]; text?: string };
    if (
      "approval" in parsed &&
      parsed.approval &&
      (p.action === "approve" || p.action === "deny")
    )
      input = { keys: parsed.approval[p.action] };
    else if (
      entry.event.kind === "agent_needs_input" &&
      p.action === "reply" &&
      typeof p.text === "string" &&
      p.text.trim() &&
      p.text.length <= 4096 &&
      !/[\x00-\x1f\x7f]/.test(p.text)
    )
      input = { text: p.text, keys: ["enter"] };
    else throw new Error("Invalid notification action");
    // Consume before the write, including ambiguous transport failures.
    pending.delete(key);
    try {
      await herdr.call("pane.send_input", { pane_id: pane, ...input });
    } finally {
      refresh(entry.event.target!);
    }
    return { ok: true };
  }
  return { key, task, register, view, message, invalidate, respond };
}
