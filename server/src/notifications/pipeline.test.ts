import { afterEach, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import webpush from "web-push";
import { randomUUID } from "node:crypto";
import type { NotificationPush } from "../../../shared/protocol/models";
import { openAccountDatabase } from "../accounts/database";
import type { Principal } from "../auth/principal";
import { createNotifications } from "./pipeline";
import { parseScreen } from "./prompt";

const claude =
  "Bash command\nbun test\nDo you want to proceed?\n> 1. Yes\n2. Yes, always\n3. No\nEsc to cancel";
const codex =
  "Would you like to run the following command?\n$ bun test\n> 1. Yes, proceed (y)\n2. Yes, always (p)\n3. No, and tell Codex what to do differently (esc)\nPress enter to confirm or esc to cancel";
const pane = {
  pane_id: "p",
  agent: "claude",
  workspace_id: "w",
  agent_status: "blocked",
};
const task = {
  connectionId: "c",
  runtimeGeneration: 1,
  paneId: "p",
  workspaceId: "w",
  kind: "blocked" as const,
  agent: "claude",
};
const current = () => true;
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});
function setup() {
  const db = openAccountDatabase(":memory:");
  cleanup.push(() => db.close());
  type Socket = ServerWebSocket<unknown>;
  const clients = new Set<Socket>(),
    socketPrincipals = new WeakMap<Socket, Principal>();
  const pushes = new Map<Socket, NotificationPush[]>();
  const remote: NotificationPush[] = [];
  const web: string[] = [];
  const service = createNotifications({
    db,
    registry: {
      clients,
      socketPrincipals,
      safeSend(ws, data) {
        pushes.get(ws)!.push(JSON.parse(String(data)));
        return true;
      },
    },
    webPush: {
      publicKey: () => "key",
      relay(_, push, current, expired) {
        if (current()) remote.push(push);
        expired();
      },
      notify(_, __, sees) {
        if (sees?.("local", "a")) web.push("a");
        if (sees?.("local", "b")) web.push("b");
      },
    },
    unread: () => 2,
    sees: (owner) => owner === "local",
    enabled: current,
    defaultId: () => "c",
    generation: () => 1,
  });
  function device(owner = "local", extra: Record<string, unknown> = {}) {
    const ws = {} as Socket;
    clients.add(ws);
    socketPrincipals.set(ws, { key: owner } as Principal);
    pushes.set(ws, []);
    service.register(ws, owner, {
      device_id: randomUUID(),
      profile_id: randomUUID(),
      preferences: {
        agent_finished: true,
        agent_needs_input: true,
        agent_needs_approval: true,
        message: true,
      },
      viewing: [],
      foreground: true,
      ...extra,
    });
    return { ws, events: pushes.get(ws)! };
  }
  const writes: unknown[] = [];
  let text = claude;
  const herdr = {
    async call(method: string, params?: unknown) {
      if (method === "pane.read") return { read: { text } };
      if (method === "pane.get") return { pane };
      if (method === "pane.send_input") writes.push(params);
      return {};
    },
  };
  return {
    device,
    db,
    remote,
    web,
    writes,
    service,
    herdr,
    change: (next: string) => {
      text = next;
    },
  };
}
test("only the viewed device is muted, replays collapse and expired endpoints are pruned", async () => {
  const f = setup();
  const watching = f.device("local", { viewing: ["p"] }),
    other = f.device(),
    denied = f.device("user:other");
  f.service.view(watching.ws, {
    endpoint: "a",
    connection_id: "c",
    pane_id: "p",
  });
  f.device("local", {
    foreground: false,
    subscription: {
      endpoint: "https://push.thyra.yubo.fun/push/" + "a".repeat(43),
      keys: {
        auth: "A".repeat(22),
        p256dh: webpush.generateVAPIDKeys().publicKey,
      },
    },
  });
  await f.service.task(task, f.herdr, current);
  await f.service.task(task, f.herdr, current);
  expect(f.remote).toHaveLength(1);
  expect(
    f.db.query("select * from notification_subscriptions").all(),
  ).toHaveLength(0);
  expect(watching.events).toEqual([expect.objectContaining({ badge: 3 })]);
  expect(watching.events[0]!.notification).toBeUndefined();
  expect(denied.events).toHaveLength(0);
  expect(other.events).toHaveLength(1);
  expect(other.events[0]!.notification).toMatchObject({
    kind: "agent_needs_approval",
    choices: ["Yes", "Yes, always", "No"],
  });
  expect(f.web).toEqual(["b"]);
  f.service.invalidate("c", "p");
  expect(other.events.at(-1)?.badge).toBe(2);
});
test("answer checks screen, generation and single use before any input", async () => {
  const f = setup();
  const { events } = f.device();
  await f.service.task(task, f.herdr, current);
  const p = {
    pane_id: "p",
    notification_id: events[0]!.notification!.id,
    action: "deny",
  };
  const respond = (valid = current) =>
    f.service.respond("c", f.herdr, p, valid).catch(() => null);
  f.change(claude.replace("bun test", "another command"));
  expect(await respond()).toBeNull();
  f.change(claude);
  expect(await respond(() => false)).toBeNull();
  expect(f.writes).toHaveLength(0);
  await Promise.all([respond(), respond()]);
  expect(f.writes).toEqual([{ pane_id: "p", keys: ["3", "enter"] }]);
});
test("questions require text, Codex shortcuts must be present, replies do not accept controls", async () => {
  expect(parseScreen("codex", codex)).toMatchObject({
    approval: { approve: ["y"], deny: ["esc"] },
  });
  expect(parseScreen("codex", codex + "\n$ ")).not.toHaveProperty("approval");
  const f = setup(),
    { events } = f.device();
  f.change("What color?");
  await f.service.task(task, f.herdr, current);
  const notification = events.at(-1)!.notification!;
  expect(notification).toMatchObject({
    kind: "agent_needs_input",
    body: "What color?",
  });
  for (const text of ["bad\rinput", "green"]) {
    await f.service
      .respond(
        "c",
        f.herdr,
        {
          pane_id: "p",
          notification_id: notification.id,
          action: "reply",
          text,
        },
        current,
      )
      .catch(() => null);
  }
  expect(f.writes).toEqual([{ pane_id: "p", text: "green", keys: ["enter"] }]);
});
test("rate limits alerts and respects each device's preferences", async () => {
  const f = setup();
  const { events } = f.device();
  const muted = f.device("local", {
    preferences: {
      agent_finished: false,
      agent_needs_input: true,
      agent_needs_approval: true,
      message: true,
    },
  });
  for (let i = 0; i < 12; i++) {
    f.change("Finished " + i);
    await f.service.task({ ...task, kind: "completed" }, f.herdr, current);
  }
  expect(events.filter((p) => p.notification)).toHaveLength(8);
  expect(muted.events.filter((p) => p.notification)).toHaveLength(0);
});

test("foreground relay device gets only one live alert and approval is bound to the original challenge", async () => {
  const f = setup();
  const { events } = f.device("local", {
    subscription: {
      endpoint: "https://push.thyra.yubo.fun/push/" + "A".repeat(43),
      keys: {
        auth: "A".repeat(22),
        p256dh: webpush.generateVAPIDKeys().publicKey,
      },
    },
  });
  await f.service.task(task, f.herdr, current);
  expect(f.remote).toHaveLength(0);
  expect(events).toHaveLength(1);
  const respond = (notification_id: string) =>
    f.service.respond(
      "c",
      f.herdr,
      { pane_id: "p", notification_id, action: "approve" },
      current,
    );
  await expect(respond("wrong")).rejects.toThrow();
  expect(f.writes).toHaveLength(0);
  await respond(events[0]!.notification!.id);
  expect(f.writes).toEqual([{ pane_id: "p", keys: ["1", "enter"] }]);
});
