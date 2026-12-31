import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  describeGrokSessionPath,
  findGrokSessionById,
  findGrokSessionForCwd,
} from "./grok-session";
import { localAgentSessionFiles } from "./session-file-access";
import {
  createAgentSessionResolverContext,
  resolveAgentSessionFile,
} from "./session-resolver";

const tempRoots: string[] = [];
const originalGrokHome = process.env.GROK_HOME;

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((path) => rm(path, { recursive: true })),
  );
  if (originalGrokHome === undefined) {
    delete process.env.GROK_HOME;
  } else {
    process.env.GROK_HOME = originalGrokHome;
  }
});

async function createSession(
  root: string,
  cwd: string,
  id: string,
  updatedAt: string,
) {
  const sessionDir = join(root, encodeURIComponent(cwd), id);
  await mkdir(sessionDir, { recursive: true });
  await writeFile(join(sessionDir, "chat_history.jsonl"), '{"type":"user"}\n');
  await writeFile(
    join(sessionDir, "summary.json"),
    JSON.stringify({
      info: { id, cwd },
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: updatedAt,
      current_model_id: "grok-4.5",
    }),
  );
  return sessionDir;
}

async function isolatedHome() {
  const home = await mkdtemp(join(tmpdir(), "thyra-grok-unified-"));
  tempRoots.push(home);
  process.env.GROK_HOME = home;
  return home;
}

async function createUnified(
  home: string,
  id: string,
  overrides: Record<string, unknown> = {},
) {
  const dir = join(home, "agent-host", "sessions", id);
  const meta = join(dir, "meta.json");
  await mkdir(dir, { recursive: true });
  await writeFile(
    meta,
    JSON.stringify({
      schemaVersion: 1,
      sessionId: id,
      workspacePaths: ["/workspace/repo"],
      isArchived: false,
      updatedAtMs: 2000000,
      ...overrides,
    }),
  );
  await utimes(meta, 1000, 1000);
  return { dir, meta };
}

describe("Grok Build sessions", () => {
  test("unified sessions prefer the transcript path while live WAL and database activity advance independently", async () => {
    const home = await isolatedHome();
    const cwd = "/workspace/repo";
    const { dir, meta } = await createUnified(home, "turn");
    const db = join(dir, "session.sqlite");
    const wal = db + "-wal";
    const transcriptDir = join(
      home,
      "agent-host",
      "projects",
      "workspace-repo",
      "agent-transcripts",
      "turn",
    );
    const transcript = join(transcriptDir, "turn.jsonl");
    expect((await findGrokSessionById("turn"))?.file).toMatchObject({
      path: meta,
      mtimeMs: 2000000,
    });
    await writeFile(db, "db");
    await utimes(db, 3000, 3000);
    expect((await findGrokSessionForCwd(cwd))?.file).toMatchObject({
      path: db,
      mtimeMs: 3000000,
    });
    await mkdir(transcriptDir, { recursive: true });
    await writeFile(transcript, "{}\n");
    await utimes(transcript, 4000, 4000);
    expect((await findGrokSessionById("turn", cwd))?.file).toMatchObject({
      path: transcript,
      mtimeMs: 4000000,
    });
    await writeFile(wal, "active");
    await utimes(wal, 5000, 5000);
    const expected = {
      path: transcript,
      sessionId: "turn",
      size: 3,
      mtimeMs: 5000000,
    };
    for (const path of [dir, meta, db, wal, transcriptDir, transcript])
      expect((await describeGrokSessionPath(path))?.file).toEqual(expected);
    expect((await findGrokSessionForCwd(cwd))?.file).toEqual(expected);
    await utimes(meta, 6000, 6000);
    expect((await findGrokSessionById("turn"))?.file.mtimeMs).toBe(6000000);
  });

  test("cwd and id queries compare both layouts including simultaneous migrations", async () => {
    const home = await isolatedHome();
    const cwd = "/workspace/repo";
    const { meta } = await createUnified(home, "shared");
    const old = await createSession(
      join(home, "sessions"),
      cwd,
      "shared",
      new Date(3000000).toISOString(),
    );
    const history = join(old, "chat_history.jsonl");
    for (const path of [old, history, join(old, "summary.json")])
      expect((await describeGrokSessionPath(path))?.file.path).toBe(history);
    for (const [seconds, expected] of [
      [1000, history],
      [4000, meta],
    ] as const) {
      await utimes(meta, seconds, seconds);
      expect((await findGrokSessionForCwd(cwd))?.file.path).toBe(expected);
      expect((await findGrokSessionById("shared", cwd))?.file.path).toBe(
        expected,
      );
      expect((await findGrokSessionById("shared"))?.file.path).toBe(expected);
    }
  });

  test("workspace membership uses all absolute paths, ignoring archives, malformed metadata and slug collisions", async () => {
    const home = await isolatedHome();
    const cwd = "/workspace/repo";
    const { meta } = await createUnified(home, "right", {
      workspacePaths: [null, "/elsewhere", cwd],
    });
    await createUnified(home, "unrelated", {
      workspacePaths: ["/workspace-repo"],
      updatedAtMs: 9999999,
    });
    await createUnified(home, "archived", {
      isArchived: true,
      updatedAtMs: 9999999,
    });
    await createUnified(home, "mismatch", { sessionId: "../other" });
    await createUnified(home, "missing", { workspacePaths: [] });
    const broken = await createUnified(home, "broken");
    await writeFile(broken.meta, "{");
    for (const id of [
      "archived",
      "mismatch",
      "missing",
      "broken",
      "../right",
      "a\\b",
      ".",
      "..",
    ])
      expect(await findGrokSessionById(id, cwd)).toBeNull();
    expect((await findGrokSessionForCwd(cwd + "/"))?.file.path).toBe(meta);
    expect((await findGrokSessionById("right", cwd))?.session.cwd).toBe(cwd);
    expect(await findGrokSessionForCwd("/workspace")).toBeNull();
    expect(await findGrokSessionForCwd("")).toBeNull();
    expect(await describeGrokSessionPath(broken.meta)).toBeNull();
    await isolatedHome();
    expect(await findGrokSessionById("right")).toBeNull();
  });

  test("finds the newest session for the exact working directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "herdr-grok-"));
    tempRoots.push(root);
    const cwd = "/workspace/repo";
    await createSession(root, cwd, "older", "2026-07-01T00:00:00.000Z");
    await createSession(root, cwd, "newer", "2026-07-02T00:00:00.000Z");
    await createSession(
      root,
      "/workspace/other",
      "other",
      "2026-07-03T00:00:00.000Z",
    );

    const found = await findGrokSessionForCwd(cwd, root);

    expect(found?.session.sessionId).toBe("newer");
    expect(found?.file.path).toEndWith("newer/chat_history.jsonl");
  });

  test("resolves a known session id without an integration-provided path", async () => {
    const root = await mkdtemp(join(tmpdir(), "herdr-grok-"));
    tempRoots.push(root);
    await createSession(
      root,
      "/workspace/repo",
      "session-1",
      "2026-07-01T00:00:00Z",
    );

    const found = await findGrokSessionById("session-1", "", root);

    expect(found?.session.cwd).toBe("/workspace/repo");
    expect(await findGrokSessionById("../session-1", "", root)).toBeNull();
  });

  test("uses the foreground process cwd instead of the pane identity cwd", async () => {
    const home = await mkdtemp(join(tmpdir(), "herdr-grok-home-"));
    tempRoots.push(home);
    process.env.GROK_HOME = home;
    const foregroundCwd = "/workspace/actual-agent-directory";
    await createSession(
      join(home, "sessions"),
      foregroundCwd,
      "foreground-session",
      "2026-07-02T00:00:00.000Z",
    );

    const file = await resolveAgentSessionFile(
      {
        agent: "grok",
        cwd: "/workspace/pane-identity-directory",
        foreground_cwd: foregroundCwd,
      },
      localAgentSessionFiles,
      createAgentSessionResolverContext(),
    );

    expect(file?.sessionId).toBe("foreground-session");
  });
});
