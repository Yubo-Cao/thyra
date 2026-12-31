import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { SessionFile } from "./session-types";
import { isRecord, stringValue } from "./session-utils";

type GrokSessionSummary = {
  sessionId: string;
  cwd: string;
  updatedAtMs?: number;
};

type GrokSessionDescriptor = {
  session: GrokSessionSummary;
  file: SessionFile;
};

// Respect Grok's supported home override while keeping the default colocated
// with the CLI installation in the current user's home directory.
function grokHome() {
  const configured = process.env.GROK_HOME?.trim();
  if (!configured) return join(homedir(), ".grok");
  if (configured === "~") return homedir();
  if (configured.startsWith("~/")) return join(homedir(), configured.slice(2));
  return resolve(configured);
}

function grokSessionsRoot() {
  return join(grokHome(), "sessions");
}

function safeSessionId(value: string) {
  return !!value && value !== "." && value !== ".." && !/[\\/\0]/.test(value);
}

function dateValueMs(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

async function readSummary(path: string): Promise<GrokSessionSummary | null> {
  try {
    const raw: unknown = JSON.parse(await Bun.file(path).text());
    if (!isRecord(raw)) return null;
    const info = isRecord(raw.info) ? raw.info : {};
    const sessionId = stringValue(info.id) || basename(dirname(path));
    if (!sessionId) return null;
    return {
      sessionId,
      cwd: stringValue(info.cwd),
      updatedAtMs: dateValueMs(raw.updated_at),
    };
  } catch {
    return null;
  }
}

// Grok keeps the canonical chat transcript beside summary.json in each session
// directory. Convert that directory into the metadata used by all GUI readers.
async function describeLegacySession(
  sessionDir: string,
): Promise<GrokSessionDescriptor | null> {
  const transcriptPath = join(sessionDir, "chat_history.jsonl");
  const summaryPath = join(sessionDir, "summary.json");
  if (!existsSync(transcriptPath) || !existsSync(summaryPath)) return null;
  const [summary, transcriptInfo] = await Promise.all([
    readSummary(summaryPath),
    stat(transcriptPath).catch(() => null),
  ]);
  if (!summary || !transcriptInfo?.isFile()) return null;
  return {
    session: summary,
    file: {
      path: transcriptPath,
      mtimeMs: summary.updatedAtMs ?? transcriptInfo.mtimeMs,
      size: transcriptInfo.size,
      sessionId: summary.sessionId,
    },
  };
}

async function directories(path: string) {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory()).map((e) => e.name);
}

async function fileInfo(path: string) {
  const info = await stat(path).catch(() => null);
  return info?.isFile()
    ? { path, size: info.size, mtimeMs: info.mtimeMs }
    : null;
}

// `root` remains the legacy sessions directory for callers overriding it.
function agentHost(root: string) {
  return join(
    basename(root) === "sessions" ? dirname(root) : root,
    "agent-host",
  );
}

function transcriptPath(host: string, cwd: string, id: string) {
  const slug = resolve(cwd)
    .replace(/^[/\\]+/, "")
    .replace(/[^a-zA-Z0-9_-]/g, "-");
  return join(host, "projects", slug, "agent-transcripts", id, `${id}.jsonl`);
}

// Metadata is authoritative for workspace membership: project slugs can
// collide. Only stat the transcript/database for matching sessions.
async function describeUnifiedSession(
  host: string,
  id: string,
  cwd?: string,
): Promise<GrokSessionDescriptor | null> {
  if (!safeSessionId(id)) return null;
  const dir = join(host, "sessions", id);
  const meta = join(dir, "meta.json");
  let raw: unknown;
  try {
    raw = JSON.parse(await Bun.file(meta).text());
  } catch {
    return null;
  }
  if (
    !isRecord(raw) ||
    raw.sessionId !== id ||
    raw.isArchived === true ||
    !Array.isArray(raw.workspacePaths)
  )
    return null;
  const paths = raw.workspacePaths.filter(
    (p): p is string => typeof p === "string" && isAbsolute(p),
  );
  const workspace = cwd
    ? paths.find((p) => resolve(p) === resolve(cwd))
    : paths[0];
  if (!workspace) return null;
  const updatedAtMs =
    typeof raw.updatedAtMs === "number" && Number.isFinite(raw.updatedAtMs)
      ? raw.updatedAtMs
      : undefined;
  // A new session may only have metadata; once exported, prefer its JSONL
  // even if SQLite's live WAL is the newest activity evidence.
  const transcripts = new Set(
    [workspace, ...paths].map((p) => transcriptPath(host, p, id)),
  );
  const files = await Promise.all(
    [
      ...transcripts,
      join(dir, "session.sqlite"),
      meta,
      join(dir, "session.sqlite-wal"),
      join(dir, "grok-last-active-at"),
    ].map(fileInfo),
  );
  const primary = files.find((f) => f !== null);
  if (!primary) return null;
  const mtimeMs = files.reduce(
    (time, f) => Math.max(time, f?.mtimeMs ?? 0),
    updatedAtMs ?? 0,
  );
  return {
    session: { sessionId: id, cwd: workspace, updatedAtMs },
    file: { ...primary, mtimeMs, sessionId: id },
  };
}

// Unified sessions are flat, unlike the legacy percent-encoded cwd buckets.
// Bound concurrent reads when a long-lived home holds thousands of sessions.
async function newest(
  ids: string[],
  describe: (id: string) => Promise<GrokSessionDescriptor | null>,
) {
  let best: GrokSessionDescriptor | null = null;
  for (let i = 0; i < ids.length; i += 16) {
    const batch = await Promise.all(ids.slice(i, i + 16).map(describe));
    for (const item of batch)
      if (item && (!best || item.file.mtimeMs > best.file.mtimeMs)) best = item;
  }
  return best;
}

function newer(
  a: GrokSessionDescriptor | null,
  b: GrokSessionDescriptor | null,
) {
  return !a || (b && b.file.mtimeMs > a.file.mtimeMs) ? b : a;
}

export async function findGrokSessionForCwd(
  cwd: string,
  root = grokSessionsRoot(),
) {
  if (!cwd) return null;
  const cwdRoot = join(root, encodeURIComponent(resolve(cwd)));
  const host = agentHost(root);
  const [legacy, unified] = await Promise.all([
    directories(cwdRoot).then((ids) =>
      newest(ids, async (id) => {
        const item = await describeLegacySession(join(cwdRoot, id));
        return item?.session.cwd && resolve(item.session.cwd) === resolve(cwd)
          ? item
          : null;
      }),
    ),
    directories(join(host, "sessions")).then((ids) =>
      newest(ids, (id) => describeUnifiedSession(host, id, cwd)),
    ),
  ]);
  return newer(legacy, unified);
}

// Prefer an exact cwd/id lookup. The one-level fallback supports a future
// Herdr Grok integration that reports only the native session id.
export async function findGrokSessionById(
  id: string,
  cwd = "",
  root = grokSessionsRoot(),
) {
  if (!safeSessionId(id)) return null;
  const [legacy, unified] = await Promise.all([
    cwd
      ? describeLegacySession(join(root, encodeURIComponent(resolve(cwd)), id))
      : directories(root).then((dirs) =>
          newest(dirs, (dir) => describeLegacySession(join(root, dir, id))),
        ),
    describeUnifiedSession(agentHost(root), id, cwd),
  ]);
  if (cwd && !legacy && !unified)
    return newest(await directories(root), (dir) =>
      describeLegacySession(join(root, dir, id)),
    );
  return newer(legacy, unified);
}

// Normalize either a Grok session directory or one of the files inside it.
export async function describeGrokSessionPath(path: string) {
  let info;
  try {
    info = await stat(path);
  } catch {
    return null;
  }
  const dir = resolve(info.isDirectory() ? path : dirname(path));
  const parent = dirname(dir);
  const id = basename(dir);
  if (
    basename(parent) === "sessions" &&
    basename(dirname(parent)) === "agent-host"
  )
    return describeUnifiedSession(dirname(parent), id);
  if (basename(parent) === "agent-transcripts") {
    const host = resolve(parent, "../../..");
    if (basename(host) !== "agent-host") return null;
    const item = await describeUnifiedSession(host, id);
    return item && dirname(item.file.path) === dir ? item : null;
  }
  return describeLegacySession(dir);
}
