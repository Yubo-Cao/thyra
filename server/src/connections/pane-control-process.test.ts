// Who controls a pane when a person leaves it and comes back, over a private
// `hc` core and the real bridge: a phone and a desktop of one account, and
// another account that may edit the same workspace.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { openAccountDatabase } from "../accounts/database";
import { createAccountStore } from "../accounts/store";
import { HerdrCoreAdapter } from "../herdr-core/rpc-adapter";
import {
  findHcBinary,
  type IsolatedHc,
  startIsolatedHc,
} from "../herdr-core/test-hc";

type Message = Record<string, any>;

async function until<T>(what: string, read: () => T | Promise<T>, ms = 8000) {
  const end = Date.now() + ms;
  while (true) {
    const value = await read();
    if (value) return value;
    if (Date.now() >= end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

const hcBin = findHcBinary();

describe.skipIf(!hcBin)("returning to a pane", () => {
  let hc: IsolatedHc;
  let adapter: HerdrCoreAdapter;
  let bridge: Bun.Subprocess<"ignore", "pipe", "ignore">;
  let url: string;
  const tokens: Record<string, string> = {};
  const sockets = new Set<WebSocket>();

  async function startBridge() {
    bridge = Bun.spawn([process.execPath, "server/src/index.ts"], {
      cwd: join(import.meta.dir, "../../.."),
      env: {
        ...hc.env,
        HOME: hc.root,
        XDG_CACHE_HOME: join(hc.root, "cache"),
        XDG_DATA_HOME: join(hc.root, "data"),
        HOST: "127.0.0.1",
        PORT: "0",
        OPEN_BROWSER: "0",
        HC_SOCKET: hc.socketPath,
        THYRA_DB_PATH: join(hc.root, "thyra.db"),
        THYRA_CONNECTIONS_PATH: join(hc.root, "connections.json"),
        THYRA_PUBLIC_LISTEN: "127.0.0.1:0",
        THYRA_PUBLIC_ORIGIN: "https://thyra.example",
        THYRA_TAILSCALE_IDENTITY: "off",
        THYRA_TAILNET_AUTH: "off",
      },
      stdout: "pipe",
      stderr: "ignore",
    });
    let log = "";
    void (async () => {
      for await (const chunk of bridge.stdout)
        log += new TextDecoder().decode(chunk);
    })();
    const port = await until(
      "the bridge",
      () =>
        log.includes("subscribed to herdr-core events") &&
        log.match(
          /bridge public listener\b[^\r\n]*listen=http:\/\/[^:\s]+:(\d+)/,
        )?.[1],
      20_000,
    );
    url = `ws://127.0.0.1:${port}/ws`;
  }

  async function stopBridge() {
    bridge.kill();
    await bridge.exited;
  }

  beforeAll(async () => {
    hc = startIsolatedHc(hcBin!, "thyra-return");
    adapter = new HerdrCoreAdapter({
      target: { kind: "socket", socketPath: hc.socketPath },
    });
    const database = openAccountDatabase(join(hc.root, "thyra.db"));
    const store = createAccountStore(database);
    for (const name of ["ada", "bob"]) {
      const { id: userId } = store.createUser({ name, role: "admin" });
      tokens[name] = store.createSession({
        userId,
        authMethod: "passkey",
      }).token;
    }
    database.close();
    await startBridge();
  });
  afterAll(async () => {
    for (const socket of sockets) socket.close();
    if (bridge) await stopBridge();
    adapter?.close();
    hc?.dispose();
  });

  async function newPane() {
    const { root_pane } = await adapter.call("workspace.create", {
      cwd: hc.root,
      label: "Return",
      argv: ["/bin/cat"],
    });
    const { pane_id, terminal_id } = root_pane as Record<string, string>;
    const grid = async () => {
      const facts = await adapter.client.call("terminal.get", {
        terminal: terminal_id,
      });
      return `${facts.cols}x${facts.rows}`;
    };
    return {
      pane_id,
      terminal_id,
      sized: (size: string) =>
        until(`the ${size} grid`, async () => (await grid()) === size),
    };
  }
  type Pane = Awaited<ReturnType<typeof newPane>>;

  /** One page or app: its account, and a device that outlives its sockets. */
  function client(account: string, device: string) {
    let socket: WebSocket;
    let messages: Message[] = [];
    let nextId = 0;
    const session = crypto.randomUUID().replaceAll("-", "");
    const rpc = async (method: string, params: Message) => {
      const id = `r${++nextId}`;
      socket.send(JSON.stringify({ id, method, params }));
      const reply = await until(method, () =>
        messages.find((message) => message.id === id),
      );
      if (reply.error) throw new Error(reply.error.message);
      return reply.result;
    };
    const self = {
      id: "",
      rpc,
      async connect() {
        messages = [];
        socket = new WebSocket(`${url}?client_session=${session}`, {
          headers: {
            host: "thyra.example",
            origin: "https://thyra.example",
            cookie: `__Host-thyra_session=${tokens[account]}; thyra_device=${device}`,
          },
        } as unknown as string[]);
        sockets.add(socket);
        const inbox = messages;
        socket.onmessage = (event) => {
          if (typeof event.data === "string")
            inbox.push(JSON.parse(event.data));
        };
        const hello = await until("hello", () =>
          inbox.find((message) => message.hello),
        );
        self.id = hello.participant_id;
      },
      close: () => socket.close(),
      /** Attach at this viewport; whether this client controls the pane. */
      async attach(pane: Pane, size: string, display: "take" | "join") {
        const [cols, rows] = size.split("x").map(Number);
        const { controls_display } = await rpc("terminal.attach", {
          terminal_id: pane.terminal_id,
          pane_id: pane.pane_id,
          cols,
          rows,
          display,
        });
        await rpc("collaboration.update", {
          display_name: account,
          color: "#3979D8",
          activity: "active",
          surface: "terminal",
          pane_id: pane.pane_id,
        });
        return controls_display as boolean;
      },
      leave: (pane: Pane) =>
        rpc("terminal.detach", { terminal_id: pane.terminal_id }),
      resize(pane: Pane, size: string) {
        const [cols, rows] = size.split("x").map(Number);
        return rpc("terminal.resize", {
          terminal_id: pane.terminal_id,
          cols,
          rows,
        });
      },
      /** What typing does in both clients: take the pane, then send. */
      async type(pane: Pane) {
        await rpc("terminal.display", {
          pane_id: pane.pane_id,
          action: "take",
          automatic: true,
        });
        await rpc("terminal.input", {
          terminal_id: pane.terminal_id,
          data: btoa("a"),
        });
      },
      async claimant(pane: Pane) {
        const { snapshot } = await rpc("collaboration.list", {});
        return snapshot.pane_claims.find(
          (claim: Message) => claim.pane_id === pane.pane_id,
        )?.participant_id;
      },
    };
    return self;
  }

  test("a phone that hid its keyboard on the way still controls its pane", async () => {
    const pane = await newPane();
    const phone = client("ada", crypto.randomUUID());
    await phone.connect();
    await phone.attach(pane, "82x67", "join");
    await phone.type(pane);
    await phone.resize(pane, "82x36");
    await pane.sized("82x36");
    await phone.leave(pane);
    // Nobody else is connected.
    expect(await phone.attach(pane, "82x67", "join")).toBe(true);
    await pane.sized("82x67");
  });

  test("opening a pane takes it from the same person's other open page", async () => {
    const pane = await newPane();
    const desktop = client("ada", crypto.randomUUID());
    const phone = client("ada", crypto.randomUUID());
    await desktop.connect();
    await phone.connect();
    await desktop.attach(pane, "200x50", "join");
    await desktop.type(pane);
    await pane.sized("200x50");

    // It is typing there right now: the phone follows until it types too.
    expect(await phone.attach(pane, "82x67", "take")).toBe(false);
    await pane.sized("200x50");
    await phone.type(pane);
    await pane.sized("82x67");
    expect(await phone.claimant(pane)).toBe(phone.id);
    await phone.leave(pane);

    // Back at the desktop within seconds of typing there, then gone: the
    // phone takes it, and its first input moves the claim along.
    await desktop.rpc("terminal.display", {
      pane_id: pane.pane_id,
      action: "take",
    });
    await pane.sized("200x50");
    expect(await phone.attach(pane, "82x67", "take")).toBe(false);
    await phone.leave(pane);
    await desktop.leave(pane);
    expect(await phone.attach(pane, "82x67", "take")).toBe(true);
    await pane.sized("82x67");
    expect(await phone.claimant(pane)).toBe(desktop.id);
    await phone.rpc("terminal.input", {
      terminal_id: pane.terminal_id,
      data: btoa("a"),
    });
    expect(await phone.claimant(pane)).toBe(phone.id);

    // A page that reattaches by itself never takes it.
    desktop.close();
    await desktop.connect();
    expect(await desktop.attach(pane, "200x50", "join")).toBe(false);
    await pane.sized("82x67");
  });

  test("a page that is only open gives way to the phone, never the reverse", async () => {
    const pane = await newPane();
    const desktop = client("ada", crypto.randomUUID());
    const phone = client("ada", crypto.randomUUID());
    await desktop.connect();
    await phone.connect();
    await phone.attach(pane, "82x36", "take");
    await phone.type(pane);
    await phone.leave(pane);
    // Fitted on the desktop, which stays attached and visible.
    await desktop.attach(pane, "200x50", "join");
    await desktop.rpc("terminal.display", {
      pane_id: pane.pane_id,
      action: "take",
    });
    await pane.sized("200x50");
    expect(await phone.attach(pane, "82x67", "take")).toBe(true);
    await pane.sized("82x67");
    // Its window resizing or gaining focus does not take the pane back.
    const terminal_id = pane.terminal_id;
    expect((await desktop.resize(pane, "210x50")).skipped).toBe(true);
    expect((await desktop.rpc("terminal.focus", { terminal_id })).skipped).toBe(
      true,
    );
    expect(await desktop.attach(pane, "210x50", "join")).toBe(false);
    await pane.sized("82x67");
  });

  test("another person's pane stays theirs until they leave", async () => {
    const pane = await newPane();
    const bob = client("bob", crypto.randomUUID());
    const phone = client("ada", crypto.randomUUID());
    await bob.connect();
    await phone.connect();
    await bob.attach(pane, "150x45", "join");
    await bob.type(pane);
    await pane.sized("150x45");
    expect(await phone.attach(pane, "82x67", "take")).toBe(false);
    await expect(phone.type(pane)).rejects.toThrow("take control first");
    await pane.sized("150x45");
    await phone.leave(pane);

    bob.close();
    await until("bob to leave", async () => !(await phone.claimant(pane)));
    expect(await phone.attach(pane, "82x67", "take")).toBe(true);
    await pane.sized("82x67");
  });

  test("a phone that closed and reopened its browser tab or split pane still controls the tab", async () => {
    const device = crypto.randomUUID();
    const phone1 = client("ada", device);
    await phone1.connect();
    // Creating a tab/pane claims display control for the phone immediately.
    const created = await phone1.rpc("workspace.create", {
      cwd: hc.root,
      label: "PhoneTab",
      argv: ["/bin/cat"],
    });
    const rootPane = created.root_pane as {
      pane_id: string;
      terminal_id: string;
    };
    const gridOf = async (tid: string) => {
      const facts = await adapter.client.call("terminal.get", {
        terminal: tid,
      });
      return `${facts.cols}x${facts.rows}`;
    };
    const sized = (tid: string, size: string) =>
      until(`${tid} sized ${size}`, async () => (await gridOf(tid)) === size);

    expect(
      await phone1.attach(
        { ...rootPane, sized: (s) => sized(rootPane.terminal_id, s) },
        "58x34",
        "join",
      ),
    ).toBe(true);
    await sized(rootPane.terminal_id, "58x34");

    // Closing the browser tab / PWA and opening a fresh session on the same
    // phone with a changed height (e.g. URL bar / toolbar) keeps control and refits.
    phone1.close();
    const phone2 = client("ada", device);
    await phone2.connect();
    expect(
      await phone2.attach(
        { ...rootPane, sized: (s) => sized(rootPane.terminal_id, s) },
        "58x30",
        "join",
      ),
    ).toBe(true);
    await sized(rootPane.terminal_id, "58x30");

    // Splitting a pane in the tab claims the new pane; closing the split pane
    // (or closing the original pane) keeps control over the tab's surviving pane.
    const split = await phone2.rpc("pane.split", {
      target_pane_id: rootPane.pane_id,
      argv: ["/bin/cat"],
    });
    const splitPane = split.pane as { pane_id: string; terminal_id: string };
    expect(
      await phone2.attach(
        { ...splitPane, sized: (s) => sized(splitPane.terminal_id, s) },
        "58x15",
        "join",
      ),
    ).toBe(true);
    await sized(splitPane.terminal_id, "58x15");

    // Close the first pane: control of the tab remains on the surviving pane.
    await phone2.rpc("pane.close", { pane_id: rootPane.pane_id });
    await phone2.leave({
      ...splitPane,
      sized: (s) => sized(splitPane.terminal_id, s),
    });
    expect(
      await phone2.attach(
        { ...splitPane, sized: (s) => sized(splitPane.terminal_id, s) },
        "58x30",
        "join",
      ),
    ).toBe(true);
    await sized(splitPane.terminal_id, "58x30");
  }, 30_000);

  test("opening a pane after the bridge restarted controls it", async () => {
    const pane = await newPane();
    const desktop = client("ada", crypto.randomUUID());
    const phone = client("ada", crypto.randomUUID());
    await phone.connect();
    await phone.attach(pane, "82x36", "take");
    await phone.type(pane);
    await pane.sized("82x36");
    await stopBridge();
    await startBridge();
    // An open page reattaches first, and only follows.
    await desktop.connect();
    expect(await desktop.attach(pane, "200x50", "join")).toBe(false);
    await phone.connect();
    expect(await phone.attach(pane, "82x67", "take")).toBe(true);
    await pane.sized("82x67");
  }, 30_000);
});
