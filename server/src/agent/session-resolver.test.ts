import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localAgentSessionFiles } from "./session-file-access";
import { enrichAgentActivity } from "./agent-activity";
import { normalizeAgentName } from "./session-utils";
import {
  createAgentSessionResolverContext,
  resolveAgentSessionFile,
} from "./session-resolver";

const tempDirectories: string[] = [];
const originalPiDirectory = process.env.PI_CODING_AGENT_DIR;
const originalGrokHome = process.env.GROK_HOME;

afterEach(async () => {
  if (originalGrokHome === undefined) delete process.env.GROK_HOME;
  else process.env.GROK_HOME = originalGrokHome;
  if (originalPiDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalPiDirectory;
  await Promise.all(
    tempDirectories.splice(0).map((path) => rm(path, { recursive: true })),
  );
});

describe("agent session resolver context", () => {
  test("Cursor and Grok aliases share unified activity by foreground cwd, id and native path only locally", async () => {
    const home = await mkdtemp(join(tmpdir(), "thyra-session-aliases-"));
    tempDirectories.push(home);
    process.env.GROK_HOME = home;
    const dir = join(home, "agent-host", "sessions", "active");
    const path = join(dir, "meta.json");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path,
      JSON.stringify({
        schemaVersion: 1,
        sessionId: "active",
        workspacePaths: ["/workspace/demo"],
        updatedAtMs: 123,
      }),
    );
    const context = createAgentSessionResolverContext();
    const remote = { ...localAgentSessionFiles, remote: true };
    for (const name of [
      "cursor",
      "Cursor-Agent",
      "grok",
      "Grok Build",
      "grok-build",
      "grok-agent",
    ]) {
      expect(normalizeAgentName(name)).toBe(
        name.toLowerCase().startsWith("cursor") ? "cursor" : "grok",
      );
      const agents = [
        undefined,
        { kind: "id", value: "active" },
        { kind: "path", value: path },
      ].map((session, i) => ({
        pane_id: `p${i}`,
        agent: name,
        cwd: "/workspace/wrong",
        foreground_cwd: "/workspace/demo",
        agent_session: session,
      }));
      for (const agent of agents) {
        expect(
          (
            await resolveAgentSessionFile(
              agent,
              localAgentSessionFiles,
              context,
            )
          )?.path,
        ).toBe(path);
        expect(
          await resolveAgentSessionFile(agent, remote, context),
        ).toBeNull();
      }
      expect(await enrichAgentActivity({ agents }, remote, context)).toEqual({
        agents,
      });
      const activity = await enrichAgentActivity(
        { agents },
        localAgentSessionFiles,
        context,
      );
      expect(activity).toEqual({
        agents: agents.map((a) => ({
          ...a,
          last_activity_at: expect.any(Number),
        })),
      });
    }
    const explicit = join(home, "legacy-cursor.jsonl");
    await writeFile(explicit, "{}\n");
    const agent = {
      agent: "cursor-agent",
      cwd: "/workspace/demo",
      agent_session: { kind: "path", value: explicit },
    };
    expect(
      (await resolveAgentSessionFile(agent, localAgentSessionFiles, context))
        ?.path,
    ).toBe(explicit);
    expect(await resolveAgentSessionFile(agent, remote, context)).toBeNull();
    await rm(explicit);
    expect(
      await resolveAgentSessionFile(agent, localAgentSessionFiles, context),
    ).toBeNull();
  });

  test("keeps session path caches isolated per connection context", async () => {
    const root = await mkdtemp(join(tmpdir(), "thyra-session-cache-"));
    tempDirectories.push(root);
    process.env.PI_CODING_AGENT_DIR = root;
    const sessionId = `session-${crypto.randomUUID()}`;
    const sessionDirectory = join(root, "sessions", "project");
    const sessionPath = join(sessionDirectory, `${sessionId}.jsonl`);
    await mkdir(sessionDirectory, { recursive: true });
    await writeFile(sessionPath, "{}\n");
    const agent = {
      agent: "pi",
      cwd: "/repo",
      agent_session: { agent: "pi", kind: "id", value: sessionId },
    };
    const first = createAgentSessionResolverContext();
    const second = createAgentSessionResolverContext();

    const firstResult = await resolveAgentSessionFile(
      agent,
      localAgentSessionFiles,
      first,
    );
    expect(firstResult?.path).toBe(sessionPath);
    expect(first.pathCache.get(`pi:${sessionId}`)).toBe(sessionPath);
    expect(second.pathCache.size).toBe(0);

    const secondResult = await resolveAgentSessionFile(
      agent,
      localAgentSessionFiles,
      second,
    );
    expect(secondResult?.path).toBe(sessionPath);
    expect(second.pathCache.get(`pi:${sessionId}`)).toBe(sessionPath);
    expect(first.pathCache).not.toBe(second.pathCache);
  });
});
