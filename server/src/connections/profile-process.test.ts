import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FakeHerdrCoreServer,
  startFakeHerdrCoreServer,
} from "../herdr-core/test-server";
import {
  CONNECTION_PROFILE_FILE_VERSION,
  type LocalConnectionProfile,
} from "./profiles";

const roots: string[] = [];
const fakeServers: FakeHerdrCoreServer[] = [];

afterEach(async () => {
  await Promise.all(fakeServers.splice(0).map((s) => s.close()));
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

async function fakeHerdrCore(
  root: string,
  id: string,
  options?: { workspaceDir?: string; version?: string },
): Promise<{ profile: LocalConnectionProfile; server: FakeHerdrCoreServer }> {
  const socketPath = join(root, `${id}.sock`);
  const server = await startFakeHerdrCoreServer(socketPath, {
    version: options?.version ?? `fake-${id}`,
    workspaceName: `from-${id}`,
    workspaceDir: options?.workspaceDir ?? root,
  });
  fakeServers.push(server);
  return {
    server,
    profile: {
      id,
      label: id.toUpperCase(),
      type: "local",
      socket_path: socketPath,
      session: "",
      machine: "",
      auto_connect: false,
    },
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

async function waitForHealth(port: number): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return;
    } catch {
      // Process may still be binding.
    }
    await Bun.sleep(25);
  }
  throw new Error("profile process fixture did not become healthy");
}

test("production dispatcher isolates two local herdr-core profiles and profile CRUD", async () => {
  if (process.platform === "win32") return;
  const root = join(tmpdir(), `thyra-profile-process-${crypto.randomUUID()}`);
  roots.push(root);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const { profile: alpha } = await fakeHerdrCore(root, "alpha", {
    workspaceDir: root,
  });
  const { profile: beta, server: betaServer } = await fakeHerdrCore(
    root,
    "beta",
    { workspaceDir: root },
  );
  const registryPath = join(root, "connections.json");
  writeFileSync(
    registryPath,
    JSON.stringify({
      version: CONNECTION_PROFILE_FILE_VERSION,
      default_connection_id: "alpha",
      profiles: [alpha, beta],
    }),
    { mode: 0o600 },
  );
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: "0",
    THYRA_CONNECTIONS_PATH: registryPath,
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
  let wsA: WebSocket | null = null;
  let wsB: WebSocket | null = null;
  try {
    const port = await bridgeListeningPort(child.stdout);
    await waitForHealth(port);
    const openBrowser = async () => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error("websocket open failed"));
      });
      return socket;
    };
    wsA = await openBrowser();
    wsB = await openBrowser();
    const rpcFor = (socket: WebSocket, prefix: string) => {
      let sequence = 0;
      const pending = new Map<string, (message: any) => void>();
      socket.onmessage = (event) => {
        const message = JSON.parse(String(event.data));
        if (typeof message.id === "string") pending.get(message.id)?.(message);
      };
      const raw = async (
        method: string,
        params: Record<string, unknown> = {},
        connectionId?: string,
        connectionGeneration?: number,
      ) => {
        const id = `${prefix}${++sequence}`;
        let timer!: ReturnType<typeof setTimeout>;
        const reply = new Promise<any>((resolve, reject) => {
          pending.set(id, resolve);
          timer = setTimeout(
            () => reject(new Error(`RPC timeout: ${method}`)),
            5_000,
          );
        });
        socket.send(
          JSON.stringify({
            id,
            method,
            params,
            ...(connectionId ? { connection_id: connectionId } : {}),
            ...(connectionGeneration === undefined
              ? {}
              : { connection_generation: connectionGeneration }),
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
        connectionGeneration?: number,
      ) => {
        const message = await raw(
          method,
          params,
          connectionId,
          connectionGeneration,
        );
        if (message.error) throw new Error(message.error.message);
        return message.result;
      };
      return { raw, rpc };
    };
    const browserA = rpcFor(wsA, "a");
    const browserB = rpcFor(wsB, "b");
    const rpc = browserA.rpc;

    const catalog = await rpc("connections.list");
    expect(catalog.default_connection_id).toBe("alpha");
    expect(catalog.connections.map(({ id }: { id: string }) => id)).toEqual([
      "alpha",
      "beta",
    ]);
    expect((await rpc("bridge.status")).connections[0]).toMatchObject({
      id: "alpha",
      type: "local",
      read_only: false,
      auto_connect: false,
      socket_path: alpha.socket_path,
    });

    const oldAlphaGeneration = catalog.connections.find(
      ({ id }: { id: string }) => id === "alpha",
    ).generation as number;
    const initialAlpha = await browserA.raw(
      "workspace.list",
      {},
      "alpha",
      oldAlphaGeneration,
    );
    expect(initialAlpha.connection_generation).toBe(oldAlphaGeneration);
    expect(initialAlpha.result.workspaces[0].label).toBe("from-alpha");

    writeFileSync(
      join(root, "page.html"),
      "<h1>HTML marker</h1><script>throw 1</script>",
    );
    const htmlPreview = await fetch(
      `http://127.0.0.1:${port}/api/connections/alpha/file/download?connection_generation=${oldAlphaGeneration}&workspace_id=shared-workspace&path=page.html&inline=1`,
    );
    expect(htmlPreview.status).toBe(200);
    expect(htmlPreview.headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    );
    expect(htmlPreview.headers.get("content-disposition")).toStartWith(
      "inline;",
    );
    expect(htmlPreview.headers.get("content-security-policy")).toStartWith(
      "sandbox;",
    );
    expect(htmlPreview.headers.get("X-Herdr-Connection-Id")).toBe("alpha");
    expect(htmlPreview.headers.get("X-Herdr-Connection-Generation")).toBe(
      String(oldAlphaGeneration),
    );
    expect(await htmlPreview.text()).toBe("<h1>HTML marker</h1>");

    expect((await rpc("connections.test", { id: "beta" })).version).toBe(
      "fake-beta",
    );
    await rpc("connections.connect", { id: "beta" });
    const connectedCatalog = await rpc("connections.list");
    const betaGeneration = connectedCatalog.connections.find(
      ({ id }: { id: string }) => id === "beta",
    ).generation as number;
    expect(
      (await rpc("workspace.list", {}, "beta", betaGeneration)).workspaces[0]
        .label,
    ).toBe("from-beta");

    const replacementAlpha = {
      ...beta,
      id: "alpha",
      label: "ALPHA on beta server",
      auto_connect: false,
    };
    await browserB.rpc("connections.update", {
      id: "alpha",
      profile: replacementAlpha,
    });
    const replacedCatalog = await browserB.rpc("connections.list");
    const newAlphaGeneration = replacedCatalog.connections.find(
      ({ id }: { id: string }) => id === "alpha",
    ).generation as number;
    expect(newAlphaGeneration).not.toBe(oldAlphaGeneration);

    const betaKillCalls = () =>
      betaServer.calls.filter((method) => method === "terminal.kill").length;
    const beforeStaleKill = betaKillCalls();
    const staleAction = await browserA.raw(
      "pane.close",
      { pane_id: "t-1" },
      "alpha",
      oldAlphaGeneration,
    );
    expect(staleAction).toMatchObject({
      connection_id: "alpha",
      connection_generation: oldAlphaGeneration,
      error: { message: "connection generation changed: alpha" },
    });
    expect(betaKillCalls()).toBe(beforeStaleKill);

    const staleHttp = await fetch(
      `http://127.0.0.1:${port}/api/connections/alpha/herdr-info?connection_generation=${oldAlphaGeneration}`,
    );
    expect(staleHttp.status).toBe(409);

    const legacyHttp = await fetch(
      `http://127.0.0.1:${port}/api/connections/alpha/herdr-info`,
    );
    expect(legacyHttp.status).toBe(200);
    expect(legacyHttp.headers.get("X-Herdr-Connection-Generation")).toBe(
      String(newAlphaGeneration),
    );
    expect(await legacyHttp.json()).toMatchObject({ version: "fake-beta" });

    const currentAlpha = await browserB.raw(
      "workspace.list",
      {},
      "alpha",
      newAlphaGeneration,
    );
    expect(currentAlpha.connection_generation).toBe(newAlphaGeneration);
    expect(currentAlpha.result.workspaces[0].label).toBe("from-beta");

    const gamma = {
      ...alpha,
      id: "gamma",
      label: "GAMMA",
      auto_connect: false,
    };
    await rpc("connections.create", { profile: gamma });
    await rpc("connections.update", {
      id: "gamma",
      profile: { ...gamma, label: "Gamma edited" },
    });
    await rpc("connections.remove", { id: "gamma" });

    await rpc("connections.disconnect", { id: "alpha" });
    await rpc("connections.set_default", { id: "beta" });
    expect((await rpc("workspace.list")).workspaces[0].label).toBe("from-beta");
    await rpc("connections.remove", { id: "alpha" });
    const finalCatalog = await rpc("connections.list");
    expect(finalCatalog.default_connection_id).toBe("beta");
    expect(
      finalCatalog.connections.map(({ id }: { id: string }) => id),
    ).toEqual(["beta"]);
  } finally {
    wsA?.close();
    wsB?.close();
    child.kill("SIGTERM");
    await child.exited;
  }
}, 20_000);
