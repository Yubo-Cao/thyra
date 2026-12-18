import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type FakeHerdrCoreServer,
  startFakeHerdrCoreServer,
} from "../herdr-core/test-server";
import {
  CONNECTION_PROFILE_FILE_VERSION,
  type SshConnectionProfile,
} from "./profiles";

const roots: string[] = [];
const fakeServers: FakeHerdrCoreServer[] = [];

afterEach(async () => {
  await Promise.all(fakeServers.splice(0).map((s) => s.close()));
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function sshProfile(
  id: string,
  destination: string,
  autoConnect: boolean,
): SshConnectionProfile {
  return {
    id,
    label: id.toUpperCase(),
    type: "ssh",
    ssh_destination: destination,
    session: "",
    machine: "",
    auto_connect: autoConnect,
  };
}

function bridgeListeningPort(stream: ReadableStream<Uint8Array>) {
  let settled = false;
  let resolvePort!: (port: number) => void;
  let rejectPort!: (error: Error) => void;
  const port = new Promise<number>((resolve, reject) => {
    resolvePort = resolve;
    rejectPort = reject;
  });
  void (async () => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let output = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        output += decoder.decode(value, { stream: true });
        const match = output.match(
          /\bINFO bridge listening\b[^\r\n]*\burl=http:\/\/[^\s]+:(\d+)\b/,
        );
        if (match && !settled) {
          settled = true;
          resolvePort(Number(match[1]));
        }
        if (output.length > 16_384) output = output.slice(-8_192);
      }
    } catch (error) {
      if (!settled) {
        settled = true;
        rejectPort(error as Error);
      }
    } finally {
      reader.releaseLock();
      if (!settled) {
        settled = true;
        rejectPort(new Error("bridge exited before reporting its port"));
      }
    }
  })();
  return port;
}

async function waitUntil<T>(read: () => T | null): Promise<T> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== null) return value;
    await Bun.sleep(20);
  }
  throw new Error("condition not reached");
}

async function waitForHealth(port: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return;
    } catch {
      // Child may still be binding.
    }
    await Bun.sleep(25);
  }
  throw new Error("SSH profile process fixture did not become healthy");
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("production bridge supervises two independent SSH hc-connect transports", async () => {
  if (process.platform === "win32") return;
  const root = join("/tmp", `thyra-ssh-process-${crypto.randomUUID()}`);
  roots.push(root);
  const bin = join(root, "bin");
  const state = join(root, "state");
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  mkdirSync(state, { recursive: true, mode: 0o700 });

  const alphaSock = join(root, "alpha.sock");
  const betaSock = join(root, "beta.sock");
  fakeServers.push(
    await startFakeHerdrCoreServer(alphaSock, {
      version: "0.1.23-alpha",
      workspaceName: "from-ssh-alpha",
      workspaceDir: root,
    }),
    await startFakeHerdrCoreServer(betaSock, {
      version: "0.1.23-beta",
      workspaceName: "from-ssh-beta",
      workspaceDir: root,
    }),
  );

  // Fake `ssh` implementing `ssh [opts] -- <dest> hc connect`: bridges
  // stdin/stdout straight to the destination's fake herdr-core Unix socket.
  const fakeSshPath = join(bin, "ssh");
  writeFileSync(
    fakeSshPath,
    `#!/usr/bin/env bun
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { join } from "node:path";
const args = process.argv.slice(2);
const sep = args.indexOf("--");
const destination = sep >= 0 ? args[sep + 1] : "unknown";
const stateDir = process.env.THYRA_FAKE_SSH_STATE_DIR!;
mkdirSync(stateDir, { recursive: true });
appendFileSync(join(stateDir, destination + ".attempts"), String(process.pid) + "\\n");
if (destination === "auth-fail") {
  console.error("Permission denied (publickey).");
  process.exit(255);
}
const map = JSON.parse(process.env.THYRA_FAKE_SSH_MAP || "{}");
const sockPath = map[destination];
if (!sockPath) {
  console.error("unknown host: " + destination);
  process.exit(255);
}
writeFileSync(join(stateDir, destination + ".json"), JSON.stringify({ pid: process.pid }));
const upstream = net.createConnection(sockPath);
process.stdin.pipe(upstream);
upstream.pipe(process.stdout);
upstream.on("close", () => process.exit(0));
upstream.on("error", (err) => {
  console.error(err.message);
  process.exit(1);
});
process.stdin.on("end", () => upstream.end());
process.on("SIGTERM", () => { upstream.destroy(); process.exit(0); });
`,
    { mode: 0o700 },
  );
  chmodSync(fakeSshPath, 0o700);

  const profiles = [
    sshProfile("ssh-alpha", "alpha-host", true),
    sshProfile("ssh-beta", "beta-host", true),
    sshProfile("ssh-auth", "auth-fail", false),
  ];
  const registryPath = join(root, "connections.json");
  writeFileSync(
    registryPath,
    JSON.stringify({
      version: CONNECTION_PROFILE_FILE_VERSION,
      default_connection_id: "ssh-alpha",
      profiles,
    }),
    { mode: 0o600 },
  );

  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOST: "127.0.0.1",
    PORT: "0",
    THYRA_CONNECTIONS_PATH: registryPath,
    THYRA_FAKE_SSH_STATE_DIR: state,
    THYRA_FAKE_SSH_MAP: JSON.stringify({
      "alpha-host": alphaSock,
      "beta-host": betaSock,
    }),
  };
  for (const key of [
    "HC_SOCKET",
    "HC_SESSION",
    "THYRA_SSH_HOST",
    "THYRA_HC_MACHINE",
  ])
    delete env[key];

  const repositoryRoot = join(import.meta.dir, "../../..");
  const child = Bun.spawn(["bun", "server/src/index.ts"], {
    cwd: repositoryRoot,
    env,
    stdout: "pipe",
    stderr: "ignore",
  });
  let ws: WebSocket | null = null;
  try {
    const port = await bridgeListeningPort(child.stdout);
    await waitForHealth(port);
    const options: Bun.WebSocketOptions = { perMessageDeflate: false };
    ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws`,
      options as unknown as string[],
    );
    await new Promise<void>((resolve, reject) => {
      ws!.onopen = () => resolve();
      ws!.onerror = () => reject(new Error("websocket open failed"));
    });
    let sequence = 0;
    const pending = new Map<string, (message: any) => void>();
    ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data));
      if (typeof message.id === "string") pending.get(message.id)?.(message);
    };
    const rawRpc = async (
      method: string,
      params: Record<string, unknown> = {},
      connectionId?: string,
      generation?: number,
    ) => {
      const id = `ssh${++sequence}`;
      let timer!: ReturnType<typeof setTimeout>;
      const reply = new Promise<any>((resolve, reject) => {
        pending.set(id, resolve);
        timer = setTimeout(
          () => reject(new Error(`RPC timeout: ${method}`)),
          5000,
        );
      });
      ws!.send(
        JSON.stringify({
          id,
          method,
          params,
          ...(connectionId ? { connection_id: connectionId } : {}),
          ...(generation === undefined
            ? {}
            : { connection_generation: generation }),
        }),
      );
      const message = await reply.finally(() => clearTimeout(timer));
      pending.delete(id);
      return message;
    };
    const rpc = async (
      method: string,
      params: Record<string, unknown> = {},
      connectionId?: string,
      generation?: number,
    ) => {
      const message = await rawRpc(method, params, connectionId, generation);
      if (message.error) throw new Error(message.error.message);
      return message.result;
    };

    let catalog: any;
    for (let attempt = 0; attempt < 300; attempt += 1) {
      catalog = await rpc("connections.list");
      const alpha = catalog.connections.find(
        (item: any) => item.id === "ssh-alpha",
      );
      const beta = catalog.connections.find(
        (item: any) => item.id === "ssh-beta",
      );
      if (alpha?.state === "ready" && beta?.state === "ready") break;
      await Bun.sleep(20);
    }
    const alpha = catalog.connections.find(
      (item: any) => item.id === "ssh-alpha",
    );
    const beta = catalog.connections.find(
      (item: any) => item.id === "ssh-beta",
    );
    expect(alpha).toMatchObject({ state: "ready", type: "ssh" });
    expect(beta).toMatchObject({ state: "ready", type: "ssh" });
    const alphaGeneration = alpha.generation as number;
    const betaGeneration = beta.generation as number;
    expect(
      (await rpc("workspace.list", {}, "ssh-alpha", alphaGeneration))
        .workspaces[0].label,
    ).toBe("from-ssh-alpha");
    expect(
      (await rpc("workspace.list", {}, "ssh-beta", betaGeneration))
        .workspaces[0].label,
    ).toBe("from-ssh-beta");

    const alphaStatePath = join(state, "alpha-host.json");
    const betaStatePath = join(state, "beta-host.json");
    const firstAlphaState = JSON.parse(readFileSync(alphaStatePath, "utf8"));
    const firstBetaState = JSON.parse(readFileSync(betaStatePath, "utf8"));
    expect(firstAlphaState.pid).not.toBe(firstBetaState.pid);

    // Killing alpha's ssh process reconnects alpha without disturbing beta.
    process.kill(firstAlphaState.pid, "SIGKILL");
    let sawReconnecting = false;
    let betaRoutedDuringReconnect = false;
    for (let attempt = 0; attempt < 400; attempt += 1) {
      catalog = await rpc("connections.list");
      const nextAlpha = catalog.connections.find(
        (item: any) => item.id === "ssh-alpha",
      );
      const nextBeta = catalog.connections.find(
        (item: any) => item.id === "ssh-beta",
      );
      expect(nextBeta).toMatchObject({
        state: "ready",
        generation: betaGeneration,
      });
      if (nextAlpha?.state === "reconnecting") {
        sawReconnecting = true;
        if (!betaRoutedDuringReconnect) {
          const betaResult = await rpc(
            "workspace.list",
            {},
            "ssh-beta",
            betaGeneration,
          );
          expect(betaResult.workspaces[0].label).toBe("from-ssh-beta");
          betaRoutedDuringReconnect = true;
        }
      }
      if (
        sawReconnecting &&
        nextAlpha?.state === "ready" &&
        nextAlpha.generation !== alphaGeneration
      )
        break;
      await Bun.sleep(20);
    }
    expect(sawReconnecting).toBeTrue();
    expect(betaRoutedDuringReconnect).toBeTrue();
    const finalCatalog = await rpc("connections.list");
    const nextAlpha = finalCatalog.connections.find(
      (item: any) => item.id === "ssh-alpha",
    );
    expect(nextAlpha.state).toBe("ready");
    expect(nextAlpha.generation).not.toBe(alphaGeneration);
    expect(
      (await rpc("workspace.list", {}, "ssh-alpha", nextAlpha.generation))
        .workspaces[0].label,
    ).toBe("from-ssh-alpha");
    const secondAlphaState = JSON.parse(readFileSync(alphaStatePath, "utf8"));
    expect(secondAlphaState.pid).not.toBe(firstAlphaState.pid);

    await expect(
      rpc("connections.connect", { id: "ssh-auth" }),
    ).rejects.toThrow(/Permission denied|closed|failed/i);
    await Bun.sleep(1200);
    const authAttempts = readFileSync(join(state, "auth-fail.attempts"), "utf8")
      .trim()
      .split("\n");
    expect(authAttempts).toHaveLength(1);
    expect(
      (await rpc("connections.list")).connections.find(
        (item: any) => item.id === "ssh-auth",
      ).state,
    ).toBe("error");

    const livePids = [
      secondAlphaState.pid as number,
      firstBetaState.pid as number,
    ];
    ws.close();
    ws = null;
    child.kill("SIGTERM");
    await child.exited;
    await waitUntil(() =>
      livePids.every((pid) => !processIsAlive(pid)) ? true : null,
    );
  } finally {
    ws?.close();
    if (child.exitCode === null) child.kill("SIGTERM");
    await child.exited;
  }
}, 40_000);
