// Run with bun run e2e:pane-exit after bun run typecheck.
// Like scripts/check-pane-control.ts, start both servers in a private home.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { HerdrClient } from "../src/bridge/herdr-client";
import { installVerifiedHerdr } from "../src/herdr/release";

const home = mkdtempSync("/tmp/thyra-exit-");
const env = {
  HOME: home,
  PATH: process.env.PATH,
  SHELL: "/bin/bash",
  LANG: "C.UTF-8",
  XDG_CONFIG_HOME: join(home, "config"),
  XDG_DATA_HOME: join(home, "data"),
  XDG_RUNTIME_DIR: join(home, "run"),
  XDG_CACHE_HOME: join(home, "cache"),
  XDG_STATE_HOME: join(home, "state"),
};
const config = join(env.XDG_CONFIG_HOME, "herdr");
const control = join(config, "herdr.sock");
const endpoint = join(config, "herdr-client.sock");
const herdr = new HerdrClient(control);
const children: Bun.Subprocess[] = [];
let ws: WebSocket | undefined;

async function until<T>(what: string, read: () => T | Promise<T>) {
  const end = performance.now() + 8000;
  while (true) {
    const value = await read();
    if (value) return value;
    if (performance.now() >= end)
      throw new Error("Timed out waiting for " + what);
    await Bun.sleep(5);
  }
}
async function shells(): Promise<string[]> {
  const { snapshot } = await herdr.call("collaboration.list");
  return snapshot.participants
    .map((p: { participant_id: string }) => p.participant_id)
    .filter((id: string) => id.startsWith("tui:"))
    .sort();
}
type Pane = {
  tab_id: string;
  pane_id: string;
  terminal_id: string;
  workspace_id: string;
};
const panes = async (): Promise<Pane[]> =>
  (await herdr.call("pane.list")).panes;
try {
  mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });
  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(config, "config.toml"),
    'onboarding = false\n[terminal]\ndefault_shell = "/bin/bash"\n',
  );
  const binary = process.argv.includes("--pinned")
    ? (await installVerifiedHerdr({ homeDir: home })).binaryPath
    : "herdr";
  children.push(
    Bun.spawn([binary, "server"], { cwd: home, env, stderr: "inherit" }),
  );
  await until(
    "isolated Herdr",
    () => existsSync(control) && existsSync(endpoint),
  );
  if (!(await panes()).length)
    await herdr.call("workspace.create", { cwd: home, focus: true });
  const bridge = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "../src/index.ts"),
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--socket-path",
      control,
      "--client-socket-path",
      endpoint,
    ],
    { cwd: home, env, stderr: "inherit", stdout: "pipe" },
  );
  children.push(bridge);
  let log = "";
  void (async () => {
    for await (const chunk of bridge.stdout)
      log += Buffer.from(chunk).toString();
  })();
  const url = await until(
    "isolated Thyra",
    () => log.match(/url=(http:\/\/(?:localhost|127\.0\.0\.1):\d+)/)?.[1],
  );
  assert(!["0", "8787", "8788"].includes(new URL(url).port));
  ws = new WebSocket(
    url.replace("http:", "ws:") + "/ws?client_session=exit-test",
    { headers: { Origin: url } } as never,
  );
  const messages: any[] = [];
  ws.onmessage = (event) =>
    messages.push({
      ...JSON.parse(String(event.data)),
      received: performance.now(),
      wallTime: Date.now(),
    });
  const hello = await until("hello", () => messages.find((m) => m.hello));
  async function call(method: string, params: Record<string, unknown>) {
    const id = crypto.randomUUID();
    ws!.send(
      JSON.stringify({
        id,
        connection_id: hello.default_connection_id,
        method,
        params,
      }),
    );
    const reply = await until(method, () => messages.find((m) => m.id === id));
    if (reply.error) throw new Error(method + " " + reply.error.message);
    return reply.result;
  }
  async function attach({ pane_id, terminal_id }: Pane) {
    await call("terminal.attach", {
      terminal_id,
      pane_id,
      cols: 80,
      rows: 24,
      display: "take",
    });
    await until("first frame", () =>
      messages.some((m) => m.terminal?.terminal_id === terminal_id),
    );
  }
  async function exit({ pane_id, terminal_id }: Pane) {
    // Wait for the shell to execute a command. The first frame can precede
    // the shell startup scripts, particularly in a newly split pane.
    await call("terminal.input", {
      terminal_id,
      data: Buffer.from("echo THYRA_''READY\r").toString("base64"),
    });
    await until("interactive shell", () =>
      messages.some(
        (m) =>
          m.terminal?.terminal_id === terminal_id &&
          Buffer.from(m.terminal.bytes, "base64")
            .toString()
            .includes("THYRA_READY"),
      ),
    );
    messages.length = 0;
    const startWallTime = Date.now();
    const start = performance.now();
    await call("terminal.input", {
      terminal_id,
      data: Buffer.from("exit\r").toString("base64"),
    });
    const closed = await until("terminal_closed", () =>
      messages.find((m) => m.terminal_closed),
    );
    assert.deepEqual(closed.terminal_closed, {
      terminal_id,
      pane_id,
      reason: "terminal_gone",
    });
    const elapsed = closed.received - start;
    console.log(pane_id, "closed in", Math.round(elapsed), "ms");
    await until("pane.exited", () =>
      messages.find(
        (m) =>
          m.event?.replace("_", ".") === "pane.exited" &&
          m.data.pane_id === pane_id,
      ),
    );
    // The event subscription and endpoint run on different sockets, so
    // pane.exited can arrive after terminal_closed. Each exit here is serial.
    // Use Herdr's child-exit timestamp when logged for the ~100 ms target.
    const log = await Bun.file(join(config, "herdr-server.log"))
      .text()
      .catch(() => "");
    const exitLine = log
      .split("\n")
      .findLast((line) => line.includes('event="pane.exit"'));
    const exitTime = Date.parse(exitLine?.split(" ")[0] ?? "");
    if (exitTime >= startWallTime && exitTime <= closed.wallTime)
      console.log(
        pane_id,
        "from Herdr child exit",
        closed.wallTime - exitTime,
        "ms",
      );
    assert(elapsed <= 500, pane_id + " exceeded 500 ms from exit input");
  }
  await until("connection ready", () =>
    call("workspace.list", {}).catch(() => false),
  );
  const [first] = await panes();
  await attach(first);
  const before = await shells();
  assert.equal(before.length, 1);
  await exit(first);
  await until(
    "disconnected Herdr shell",
    async () => (await shells()).length === 0,
  );
  await until("implicit workspace closure", () =>
    messages.some(
      (m) =>
        m.event === "workspace.closed" &&
        m.data.workspace_id === first.workspace_id,
    ),
  );
  if (!(await panes()).length)
    await herdr.call("workspace.create", { cwd: home, focus: true });
  const [survivor] = await panes();
  await herdr.call("pane.split", {
    target_pane_id: survivor.pane_id,
    direction: "down",
    cwd: home,
  });

  const sibling = (await panes()).find(
    (p) =>
      p.workspace_id === survivor.workspace_id &&
      p.tab_id === survivor.tab_id &&
      p.pane_id !== survivor.pane_id,
  );
  assert(sibling, "split pane in the same tab");
  await attach(survivor);
  const remaining = await shells();
  assert.equal(remaining.length, 1);
  await attach(sibling);
  assert.equal((await shells()).length, 2);

  await exit(sibling);
  await until("split layout", () =>
    messages.some(
      (m) =>
        m.event?.replace("_", ".") === "layout.updated" &&
        m.data.layout.tab_id === survivor.tab_id &&
        m.data.layout.panes.length === 1,
    ),
  );
  await until("surviving shell", async () => (await shells()).length === 1);
  assert.deepEqual(await shells(), remaining);
  messages.length = 0;
  await call("terminal.input", {
    terminal_id: survivor.terminal_id,
    data: Buffer.from("echo alive\r").toString("base64"),
  });
  await until("survivor frame", () =>
    messages.some((m) => m.terminal?.terminal_id === survivor.terminal_id),
  );
  assert(!messages.some((m) => m.terminal_closed));
} finally {
  ws?.close();
  for (const child of children.reverse()) {
    child.kill();
    await child.exited;
  }
  rmSync(home, { recursive: true, force: true });
}
