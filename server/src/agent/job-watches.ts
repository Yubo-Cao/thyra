import { type FSWatcher, watch } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PaneWait } from "../../../shared/protocol/generated";
import { thyraEnv } from "../config/environment";
import { defaultHcSocketPath } from "../herdr-core/wire";

// The remote-hosts MCP lets an agent end its turn and be prompted once Slurm
// jobs finish. It keeps a JSON record per watch, with the terminal it will
// prompt, so a pane can say that its agent waits for a job. Another tool can
// write the same records: see docs/DEPLOYMENT.md.

const SETTLE_MS = 250;
/** Also catches a watch whose process died, which no file change tells. */
const RESCAN_MS = 30_000;

/** Where watches are registered; null when turned off. */
export function jobWatchDirectory(
  environment: Record<string, string | undefined> = process.env,
): string | null {
  const setting = thyraEnv("JOB_WATCHES", environment)?.trim();
  if (setting && /^(?:off|0|false|no)$/i.test(setting)) return null;
  if (setting) return setting;
  // As remote-hosts resolves its own configuration folder.
  const root =
    environment.REMOTE_HOSTS_CONFIG_DIR ||
    join(
      environment.XDG_CONFIG_HOME || join(homedir(), ".config"),
      "remote-hosts",
    );
  return join(root, "watches");
}

const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];

/** The terminal a record will prompt and what for, if it is for this core. */
export function parseJobWatch(
  text: string,
  socketPath: string,
): { terminal: string; wait: PaneWait; key: string; pid?: number } | null {
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(text);
  } catch {
    return null;
  }
  if (!record || record.running !== true) return null;
  const { pane, host, key, pid } = record;
  const job_ids = strings(record.jobIds);
  if (typeof pane !== "string" || typeof host !== "string" || !job_ids.length)
    return null;
  // Terminal ids are only unique within a core. A record names its core by
  // socket, by session, or not at all for the default one.
  const core = typeof record.deliveryKey === "string" ? record.deliveryKey : "";
  const socket = core.includes("/")
    ? core
    : defaultHcSocketPath({
        session: core || "default",
        env: { ...process.env, HC_SOCKET: undefined },
      });
  if (socket !== socketPath) return null;
  const since = Date.parse(String(record.startedAt));
  return {
    terminal: pane,
    key: typeof key === "string" ? key : "",
    ...(Number.isSafeInteger(pid) ? { pid: pid as number } : {}),
    wait: {
      kind: "slurm",
      host,
      job_ids,
      ...(Number.isFinite(since) ? { since } : {}),
    },
  };
}

async function alive(pid: number, key: string): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux" || !key) return true;
  // The id may have been given to another process since.
  return readFile(`/proc/${pid}/cmdline`, "utf8").then(
    (command) => command.includes(key),
    () => false,
  );
}

export async function readJobWatches(
  directory: string,
  socketPath: string,
): Promise<Map<string, PaneWait[]>> {
  const waits = new Map<string, PaneWait[]>();
  const names = await readdir(directory).catch(() => []);
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const text = await readFile(join(directory, name), "utf8").catch(() => "");
    const found = text && parseJobWatch(text, socketPath);
    if (!found) continue;
    if (found.pid !== undefined && !(await alive(found.pid, found.key)))
      continue;
    const list = waits.get(found.terminal);
    if (list) list.push(found.wait);
    else waits.set(found.terminal, [found.wait]);
  }
  for (const list of waits.values())
    list.sort((a, b) => (a.since ?? 0) - (b.since ?? 0));
  return waits;
}

/** Reports the open watches now and whenever they change. */
export function followJobWatches(options: {
  directory: string;
  socketPath: string;
  onChange(waits: ReadonlyMap<string, readonly PaneWait[]>): void;
}): () => void {
  const { directory, socketPath, onChange } = options;
  let stopped = false;
  let shown = "[]";
  let watcher: FSWatcher | null = null;
  let settle: ReturnType<typeof setTimeout> | undefined;
  const scan = async () => {
    const waits = await readJobWatches(directory, socketPath);
    const next = JSON.stringify([...waits]);
    if (stopped || next === shown) return;
    shown = next;
    onChange(waits);
  };
  const listen = () => {
    if (watcher || stopped) return;
    try {
      watcher = watch(directory, { persistent: false }, () => {
        settle ??= setTimeout(() => {
          settle = undefined;
          void scan();
        }, SETTLE_MS);
      });
      watcher.on("error", () => {
        watcher?.close();
        watcher = null;
      });
    } catch {
      // No agent has registered a watch yet; the next round looks again.
    }
  };
  const round = setInterval(() => {
    listen();
    void scan();
  }, RESCAN_MS);
  round.unref?.();
  listen();
  void scan();
  return () => {
    stopped = true;
    clearInterval(round);
    clearTimeout(settle);
    watcher?.close();
  };
}
