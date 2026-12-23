import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { dataRoot } from "../config/data-paths";
import { probeHerdrCore } from "../herdr-core/client";
import { defaultHcSocketPath } from "../herdr-core/wire";
import { herdrManagedBinaryPath, installVerifiedHerdr } from "./release";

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
      outcome: "started" | "installed-and-started";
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
  appDataDir?: string;
  pathEnv?: string;
  socketPath?: string;
  ping?: () => Promise<{ version: string; protocol: number }>;
  installRelease?: () => Promise<string>;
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
  deps: Pick<
    HerdrBootstrapDeps,
    "platform" | "homeDir" | "appDataDir" | "pathEnv"
  > = {},
): string | null {
  const platform = deps.platform ?? process.platform;
  const homeDir = deps.homeDir ?? homedir();
  const directories = [
    ...(deps.pathEnv ?? process.env.PATH ?? "").split(delimiter),
    // A custom install directory is not on a service's PATH.
    dirname(process.execPath),
    join(homeDir, ".local", "bin"),
    dirname(herdrManagedBinaryPath(homeDir, platform, deps.appDataDir)),
  ].filter(Boolean);
  // `hc` last: some window managers and tools ship an unrelated one.
  for (const name of ["herdr-core", "hc"]) {
    for (const directory of directories) {
      const candidate = join(
        directory,
        platform === "win32" ? `${name}.exe` : name,
      );
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/** Present once Thyra has started herdr-core here; see `resumeHerdr`. */
function managedMarker(deps: HerdrBootstrapDeps): string {
  return join(
    dataRoot(deps.homeDir, deps.platform, deps.appDataDir),
    "start-herdr-core",
  );
}

/**
 * herdr-core does not start itself after a reboot. When Thyra starts and set
 * herdr-core up on this machine before, start it again if it is down.
 */
export async function resumeHerdr(
  deps: HerdrBootstrapDeps = {},
): Promise<HerdrSetupResult | null> {
  if (!existsSync(managedMarker(deps)) || !findHerdrBinary(deps)) return null;
  return await setupHerdr(deps);
}

/** Stop the herdr-core that Thyra set up. Its terminals end. */
export function stopManagedHerdr(
  deps: HerdrBootstrapDeps & { run?: (argv: string[]) => number } = {},
): boolean {
  const marker = managedMarker(deps);
  if (!existsSync(marker)) return false;
  const binaryPath = findHerdrBinary(deps);
  const run =
    deps.run ??
    ((argv: string[]) => Bun.spawnSync(argv, { stdin: "ignore" }).exitCode);
  if (binaryPath && run([binaryPath, "server", "stop"]) !== 0) {
    throw new Error(`\`${binaryPath} server stop\` failed`);
  }
  rmSync(marker, { force: true });
  return true;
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
  // Any client command starts a stopped core, on Unix with the user's login
  // environment. `server start` would give every terminal the bare PATH of
  // the service Thyra runs in, where agents in ~/.local/bin are not found.
  const args = session ? ["--session", session, "ls"] : ["ls"];
  // Windows terminals inherit this environment: keep Thyra's settings out.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => name !== "HOST" && name !== "PORT" && !/^THYRA_/.test(name),
    ),
  );
  const result = spawnSync(binaryPath, args, {
    env,
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(
      detail
        ? `herdr-core did not start: ${detail}`
        : `herdr-core did not start (exit ${result.status ?? "unknown"})`,
    );
  }
}

/**
 * Make the local `herdr-core` reachable: install the pinned build when there
 * is none, start the daemon unless it already runs, then
 * wait until its socket answers.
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
  const binaryPath =
    state.state === "installed"
      ? state.binaryPath
      : await (deps.installRelease ?? (() => installVerifiedHerdr(deps)))();

  const startServer =
    deps.startServer ??
    ((binaryPath: string) =>
      defaultStartServer(binaryPath, deps.guard?.session));
  startServer(binaryPath);

  const timeoutMs = deps.startTimeoutMs ?? 15_000;
  const intervalMs = deps.pollIntervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  let lastError: Error | undefined;
  for (;;) {
    try {
      const info = await ping();
      const marker = managedMarker(deps);
      mkdirSync(dirname(marker), { recursive: true, mode: 0o700 });
      writeFileSync(marker, "");
      return {
        outcome:
          state.state === "installed" ? "started" : "installed-and-started",
        binaryPath,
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
