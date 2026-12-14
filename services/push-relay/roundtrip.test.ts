import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { digest, openStore } from "./store";
import { createRelay } from "./relay";

test.skipIf(process.platform !== "darwin")(
  "isolated Thyra RPC -> Web Push -> APNs envelope -> Swift -> owner reply",
  async () => {
    const base = join(import.meta.dir, "../..");
    const root = mkdtempSync(join(tmpdir(), "relay-"));
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      XDG_CONFIG_HOME: root,
      XDG_DATA_HOME: root,
      XDG_CACHE_HOME: root,
      XDG_RUNTIME_DIR: root,
      XDG_STATE_HOME: root,
    };
    const store = openStore(":memory:");
    const received = Promise.withResolvers<string>();
    let dispatch: ReturnType<typeof createRelay>;
    const relay = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => dispatch(req),
    });
    const origin = relay.url.origin;
    dispatch = createRelay({
      origin,
      store,
      send: async (_, delivery) => {
        received.resolve(delivery.body);
        return "ok";
      },
    });
    const child = Bun.spawn([process.execPath, "server/src/index.ts"], {
      cwd: base,
      env: {
        ...env,
        HOST: "127.0.0.1",
        PORT: "0",
        OPEN_BROWSER: "0",
        HERDR_SOCKET_PATH: join(root, "missing.sock"),
        HERDR_CLIENT_SOCKET_PATH: join(root, "missing-render.sock"),
        THYRA_PUSH_RELAY_ORIGIN: origin,
        THYRA_TAILNET_AUTH: "off",
        THYRA_TAILSCALE_IDENTITY: "off",
        THYRA_DB_PATH: join(root, "thyra.db"),
        THYRA_WEB_PUSH_PATH: join(root, "push.json"),
      },
      stderr: "pipe",
      stdout: "pipe",
    });
    const ready = Promise.withResolvers<string>();
    const output = (async () => {
      let log = "";
      for await (const chunk of child.stdout) {
        log += new TextDecoder().decode(chunk);
        const match = log.match(/INFO bridge listening[^\r\n]*:(\d+)\b/);
        if (match) ready.resolve("ws://127.0.0.1:" + match[1] + "/ws");
      }
      ready.reject(new Error("Bridge stopped"));
    })();
    let socket: WebSocket | undefined;
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => timeout.reject(new Error("Round trip timed out")),
      60000,
    );
    try {
      const kit = join(
        base,
        "clients/apple/Packages/ThyraKit/Sources/ThyraKit",
      );
      const binary = join(root, "receiver");
      const build = Bun.spawn(
        [
          "xcrun",
          "swiftc",
          "-module-cache-path",
          join(root, "modules"),
          join(kit, "Generated/ThyraRPC.swift"),
          join(kit, "WebPush.swift"),
          join(kit, "ThyraProtocol.swift"),
          join(import.meta.dir, "Receiver.swift"),
          "-o",
          binary,
        ],
        { env, stderr: "pipe" },
      );
      const errors = await new Response(build.stderr).text();
      expect(await build.exited, errors).toBe(0);
      const swift = (input: string, ...args: string[]) => {
        const result = Bun.spawnSync([binary, join(root, "grant"), ...args], {
          env,
          stdin: Buffer.from(input),
        });
        expect(result.exitCode).toBe(0);
        return JSON.parse(result.stdout.toString());
      };
      socket = new WebSocket(
        await Promise.race([ready.promise, timeout.promise]),
      );
      const hello = Promise.withResolvers<void>();
      const calls = new Map<
        string,
        ReturnType<typeof Promise.withResolvers<Record<string, unknown>>>
      >();
      socket.onmessage = ({ data }) => {
        const msg = JSON.parse(String(data));
        if (msg.hello) hello.resolve();
        const call = calls.get(msg.id);
        if (msg.error)
          call?.reject(new Error("RPC failed: " + JSON.stringify(msg.error)));
        else call?.resolve(msg.result);
      };
      await Promise.race([hello.promise, timeout.promise]);
      function rpc(method: string, params: unknown) {
        const id = randomUUID(),
          call = Promise.withResolvers<Record<string, unknown>>();
        calls.set(id, call);
        socket!.send(JSON.stringify({ id, method, params }));
        return Promise.race([call.promise, timeout.promise]);
      }
      const { applicationServerKey } = await rpc(
        "bridge.notifications_key",
        {},
      );
      const profile_id = randomUUID(),
        subscription = swift(String(applicationServerKey), profile_id, origin);
      const secret = randomBytes(32).toString("base64url"),
        path = origin + "/devices/" + digest(secret);
      const put = (url: string, body: unknown) =>
        fetch(url, {
          method: "PUT",
          headers: { Authorization: "Bearer " + secret },
          body: JSON.stringify(body),
        });
      expect((await put(path, { token: "ab".repeat(32) })).status).toBe(204);
      expect(
        (
          await put(
            path + "/subscriptions/" + subscription.endpoint.split("/").pop(),
            { applicationServerKey },
          )
        ).status,
      ).toBe(201);
      expect(
        await rpc("bridge.notifications_register", {
          profile_id,
          device_id: randomUUID(),
          subscription,
          foreground: false,
          viewing: [],
          preferences: {
            agent_finished: true,
            agent_needs_input: true,
            agent_needs_approval: true,
            message: true,
          },
        }),
      ).toMatchObject({ relay: true });
      const message = await rpc("message_board.create", {
        title: "Decision",
        body: "Ready?",
        reply_requested: true,
        choices: ["Yes", "No"],
      });
      const body = await Promise.race([received.promise, timeout.promise]);
      expect(body).not.toContain("Ready?");
      expect(swift(body)).toEqual([
        "Decision",
        "Ready?",
        "Local",
        "message",
        message.id,
        "Yes",
      ]);
      expect(
        await rpc("bridge.message_reply", {
          message_id: message.id,
          reply: "Yes",
        }),
      ).toMatchObject({ ok: true });
      expect(
        await rpc("bridge.message_open", { message_id: message.id }),
      ).toMatchObject({ reply: "Yes" });
    } finally {
      clearTimeout(timer);
      socket?.close();
      child.kill();
      await child.exited;
      await output;
      await relay.stop(true);
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  75000,
);
