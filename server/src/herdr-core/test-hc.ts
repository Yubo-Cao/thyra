// Helpers for tests that boot a private `hc` core.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export function findHcBinary(): string | null {
  const fromPath = Bun.which("hc");
  if (fromPath) return fromPath;
  const candidates = [
    join(homedir(), ".local", "bin", "hc"),
    "/usr/local/bin/hc",
    "/usr/bin/hc",
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

/**
 * The parent environment without inherited `hc` identity. A test started inside
 * an `hc` terminal would otherwise reach (and `hc server stop` would stop) the
 * live core through `HC_SOCKET` / `HC_TERMINAL_SOCKET`.
 */
export function isolatedHcEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !/^(HC|HERDR|THYRA)_/.test(entry[0]),
    ),
  );
}

export interface IsolatedHc {
  root: string;
  socketPath: string;
  env: Record<string, string>;
  /** Stop the private core and delete its directories. */
  dispose: () => void;
}

/** Boot a private `hc` core under a fresh temporary XDG tree. */
export function startIsolatedHc(hcBin: string, session: string): IsolatedHc {
  const root = mkdtempSync(join(tmpdir(), "thyra-hc-"));
  const env = {
    ...isolatedHcEnv(),
    XDG_RUNTIME_DIR: join(root, "run"),
    XDG_STATE_HOME: join(root, "state"),
    XDG_CONFIG_HOME: join(root, "config"),
    HC_SESSION: session,
    DBUS_SESSION_BUS_ADDRESS: "",
  };
  const socketPath = join(env.XDG_RUNTIME_DIR, "herdr-core", `${session}.sock`);
  const boot = Bun.spawnSync([hcBin, "ls"], { env });
  if (boot.exitCode !== 0 || !existsSync(socketPath)) {
    rmSync(root, { recursive: true, force: true });
    throw new Error(`isolated hc failed to start: ${boot.stderr.toString()}`);
  }
  return {
    root,
    socketPath,
    env,
    dispose: () => {
      try {
        Bun.spawnSync([hcBin, "server", "stop"], { env });
      } catch {
        // Ignore cleanup errors.
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}
