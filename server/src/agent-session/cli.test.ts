import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { agentSocketPath } from "./paths";
import { connectToHost, socketRoot, until } from "./test-support";

const ENTRY = join(import.meta.dir, "..", "index.ts");
const roots: string[] = [];
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

/**
 * An environment built from nothing: the suite may itself run inside an `hc`
 * terminal, and the host must never see that terminal or its socket.
 */
function baseEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    // Nor the deployment's own default arguments.
    THYRA_CONFIG_PATH: "/nonexistent/thyra.env",
    ...extra,
  };
}

async function run(args: string[], env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, ENTRY, "agent", ...args], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

test("outside a herdr-core terminal it says so and starts nothing", async () => {
  const result = await run(["claude"], baseEnv());
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("must run inside a herdr-core terminal");
  expect(result.stderr).toContain("HC_TERMINAL_ID");
  const half = await run(["codex"], baseEnv({ HC_TERMINAL_ID: "t-1" }));
  expect(half.code).toBe(1);
  expect(half.stderr).toContain("must run inside a herdr-core terminal");
});

test("usage for a missing or unknown agent", async () => {
  const missing = await run([], baseEnv());
  expect(missing.code).toBe(2);
  expect(missing.stderr).toContain("Usage: thyra agent <claude|codex>");
  expect((await run(["gemini"], baseEnv())).code).toBe(2);
  const help = await run(["--help"], baseEnv());
  expect(help.code).toBe(0);
  expect(help.stdout).toContain("Usage: thyra agent <claude|codex>");
});

test("a real host process serves its terminal socket, emits OSC 7501 and cleans up", async () => {
  const root = socketRoot();
  roots.push(root);
  const bin = join(root, "bin");
  const work = join(root, "work");
  const sockets = join(root, "s");
  const record = join(root, "started.json");
  mkdirSync(bin);
  mkdirSync(work);
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures", "fake-claude.ts")}" "$@"\n`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  const herdrSocket = join(root, "herdr-core.sock");

  const host = Bun.spawn(
    [process.execPath, ENTRY, "agent", "claude", "--model", "fake"],
    {
      cwd: work,
      env: baseEnv({
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        HERDR_ENV: "1",
        HC_TERMINAL_ID: "t-42",
        HC_TERMINAL_SOCKET: herdrSocket,
        THYRA_AGENT_SOCKET_DIR: sockets,
        FAKE_AGENT_RECORD: record,
      }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  cleanups.push(() => host.kill("SIGKILL"));
  const terminal = new Response(host.stdout).text();
  const socketPath = agentSocketPath(sockets, herdrSocket, "t-42");
  await until(() => existsSync(socketPath), "the host socket", 15_000);
  const link = await connectToHost(socketPath);
  const statusOf = () =>
    link.messages.flatMap((message) =>
      message.type === "hello"
        ? [message.snapshot.info.status]
        : message.type === "event" && message.event.type === "info"
          ? [message.event.info.status]
          : [],
    );
  await until(
    () => statusOf().at(-1) === "idle",
    "the agent to be ready",
    15_000,
  );

  expect(await link.act({ action: "send", text: "hello there" })).toBeNull();
  await until(
    () => statusOf().includes("running") && statusOf().at(-1) === "idle",
    "the turn",
    15_000,
  );
  const items = link.messages.flatMap((message) =>
    message.type === "event" && message.event.type === "item"
      ? [message.event.item]
      : [],
  );
  expect(items.at(-1)).toMatchObject({
    type: "assistant",
    text: "You said: hello there",
    streaming: false,
  });
  expect(
    link.messages.some(
      (message) => message.type === "event" && message.event.type === "delta",
    ),
  ).toBe(true);
  expect(await link.act({ action: "set_mode", mode: "plan" })).toBeNull();

  const started = JSON.parse(readFileSync(record, "utf8"));
  expect(started.argv.slice(-2)).toEqual(["--model", "fake"]);
  expect(started.argv).toContain("--permission-prompt-tool");
  expect(started).toMatchObject({
    cwd: work,
    herdrEnv: null,
    herdrAgent: "claude",
    herdrPane: "t-42",
  });

  host.kill("SIGTERM");
  expect(await host.exited).toBe(143);
  expect(existsSync(socketPath)).toBe(false);
  await until(() => link.isClosed(), "the link to close");
  const log = await terminal;
  expect(log).toContain("> hello there");
  expect(log).toContain("You said: hello there");
  expect(log).toContain("- agent exited");
  const oscMatches = [...log.matchAll(/\x1b\]7501;([^\x1b]+)\x1b\\/g)].map(
    (m) => m[1],
  );
  expect(oscMatches).toEqual([
    "state=idle:app=claude",
    "state=working:app=claude",
    "state=idle:app=claude",
    "state=clear",
  ]);
}, 60_000);

test("a missing agent program fails with the reason", async () => {
  const root = socketRoot();
  roots.push(root);
  const empty = join(root, "bin");
  mkdirSync(empty);
  const result = await run(["claude"], {
    PATH: empty,
    HOME: process.env.HOME ?? "",
    THYRA_CONFIG_PATH: "/nonexistent/thyra.env",
    HC_TERMINAL_ID: "t-1",
    HC_TERMINAL_SOCKET: join(root, "no-herdr.sock"),
    THYRA_AGENT_SOCKET_DIR: join(root, "s"),
  });
  expect(result.code).toBe(1);
  expect(result.stdout).toContain("! agent exited: could not start claude");
  expect(
    existsSync(
      agentSocketPath(join(root, "s"), join(root, "no-herdr.sock"), "t-1"),
    ),
  ).toBe(false);
}, 30_000);

test("a session given no arguments takes the deployment's, even typed by hand", async () => {
  const root = socketRoot();
  roots.push(root);
  const config = join(root, "thyra.env");
  writeFileSync(config, "THYRA_AGENT_CODEX_ARGS='--bogus-default'\n");
  const env = baseEnv({
    THYRA_CONFIG_PATH: config,
    HC_TERMINAL_ID: "t-1",
    HC_TERMINAL_SOCKET: join(root, "no-herdr.sock"),
    THYRA_AGENT_SOCKET_DIR: join(root, "s"),
  });
  const bare = await run(["codex"], env);
  expect(bare.code).toBe(1);
  expect(bare.stdout + bare.stderr).toContain(
    "does not support the argument --bogus-default",
  );
  const resumed = await run(["codex", "resume", "--last"], env);
  expect(resumed.stdout + resumed.stderr).toContain("--bogus-default");
  const overridden = await run(["codex"], {
    ...env,
    THYRA_AGENT_CODEX_ARGS: "--other-default",
  });
  expect(overridden.stdout + overridden.stderr).toContain(
    "does not support the argument --other-default",
  );
}, 30_000);
