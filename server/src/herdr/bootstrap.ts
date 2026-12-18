import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { probeHerdrCore } from "../herdr-core/client";
import { defaultHcSocketPath } from "../herdr-core/wire";

export type HerdrSetupState =
  | {
      state: "running";
      version: string;
      protocol: number;
    }
  | { state: "installed"; binaryPath: string }
  | { state: "missing" };

export type HerdrSetupResult =
  | {
      outcome: "already-running";
      version: string;
      protocol: number;
    }
  | {
      outcome: "started";
      binaryPath: string;
      version: string;
      protocol: number;
    };

/** Settings that prevent local auto-start of `herdr-core`. */
export interface HerdrSetupGuard {
  sshHost?: string;
  session?: string;
  machine?: string;
  hasExplicitSocketPath?: boolean;
}

export interface HerdrBootstrapDeps {
  guard?: HerdrSetupGuard;
  platform?: string;
  homeDir?: string;
  pathEnv?: string;
  socketPath?: string;
  ping?: () => Promise<{ version: string; protocol: number }>;
  startServer?: (binaryPath: string) => void;
  startTimeoutMs?: number;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export function assertManagedSetupAllowed(guard: HerdrSetupGuard = {}): void {
  if (guard.sshHost) {
    throw new Error(
      "local herdr-core setup is only available for the local server, not SSH connections",
    );
  }
  if (guard.machine) {
    throw new Error(
      "local herdr-core setup is not available for remote machine profiles",
    );
  }
  if (guard.hasExplicitSocketPath) {
    throw new Error(
      "local herdr-core setup only supports the default socket path; start `hc server start` yourself for custom paths",
    );
  }
}

export function findHerdrBinary(
  deps: Pick<HerdrBootstrapDeps, "platform" | "homeDir" | "pathEnv"> = {},
): string | null {
  const platform = deps.platform ?? process.platform;
  const homeDir = deps.homeDir ?? homedir();
  const executable = platform === "win32" ? "hc.exe" : "hc";

  const pathEnv = deps.pathEnv ?? process.env.PATH ?? "";
  for (const directory of pathEnv.split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, executable);
    if (existsSync(candidate)) return candidate;
  }

  const localBin = join(homeDir, ".local", "bin", executable);
  if (existsSync(localBin)) return localBin;
  return null;
}

function defaultPing(deps: HerdrBootstrapDeps): () => Promise<{
  version: string;
  protocol: number;
}> {
  const socketPath =
    deps.socketPath ?? defaultHcSocketPath({ session: deps.guard?.session });
  return async () => {
    const info = await probeHerdrCore({ kind: "socket", socketPath });
    return { version: info.version, protocol: info.protocol };
  };
}

export async function detectHerdrSetup(
  deps: HerdrBootstrapDeps = {},
): Promise<HerdrSetupState> {
  const ping = deps.ping ?? defaultPing(deps);
  try {
    const info = await ping();
    if (
      info &&
      typeof info.version === "string" &&
      typeof info.protocol === "number"
    ) {
      return {
        state: "running",
        version: info.version,
        protocol: info.protocol,
      };
    }
  } catch {
    // herdr-core is not reachable; fall through to binary detection.
  }
  const binaryPath = findHerdrBinary(deps);
  return binaryPath ? { state: "installed", binaryPath } : { state: "missing" };
}

function defaultStartServer(binaryPath: string, session?: string): void {
  const args = session
    ? ["--session", session, "server", "start"]
    : ["server", "start"];
  const result = spawnSync(binaryPath, args, {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(
      detail
        ? `\`hc server start\` failed: ${detail}`
        : `\`hc server start\` exited with status ${result.status ?? "unknown"}`,
    );
  }
}

/**
 * Start the local `herdr-core` daemon (`hc server start`) if it is installed
 * and not already running, then wait until its socket answers.
 */
export async function setupHerdr(
  deps: HerdrBootstrapDeps = {},
): Promise<HerdrSetupResult> {
  assertManagedSetupAllowed(deps.guard);
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const ping = deps.ping ?? defaultPing(deps);

  const state = await detectHerdrSetup({ ...deps, ping });
  if (state.state === "running") {
    return {
      outcome: "already-running",
      version: state.version,
      protocol: state.protocol,
    };
  }
  if (state.state === "missing") {
    throw new Error(
      "`hc` (herdr-core) is not installed. Install herdr-core and ensure `hc` is on PATH or in ~/.local/bin.",
    );
  }

  const startServer =
    deps.startServer ??
    ((binaryPath: string) =>
      defaultStartServer(binaryPath, deps.guard?.session));
  startServer(state.binaryPath);

  const timeoutMs = deps.startTimeoutMs ?? 15_000;
  const intervalMs = deps.pollIntervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  let lastError: Error | undefined;
  for (;;) {
    try {
      const info = await ping();
      return {
        outcome: "started",
        binaryPath: state.binaryPath,
        version: info.version,
        protocol: info.protocol,
      };
    } catch (error) {
      lastError = error as Error;
      if (Date.now() >= deadline) break;
      await sleep(intervalMs);
    }
  }
  throw new Error(
    `herdr-core did not become reachable within ${Math.round(timeoutMs / 1000)}s: ${lastError?.message ?? "timeout"}`,
  );
}
