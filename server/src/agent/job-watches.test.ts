import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaneWait } from "../../../shared/protocol/generated";
import { projectTopology } from "../herdr-core/topology";
import type { HcTerminal } from "../herdr-core/types";
import { defaultHcSocketPath } from "../herdr-core/wire";
import {
  followJobWatches,
  jobWatchDirectory,
  parseJobWatch,
  readJobWatches,
} from "./job-watches";

const SOCKET = "/run/test/core.sock";
const watch = (extra: object = {}) => ({
  key: "abc",
  host: "caltech",
  jobIds: ["10", "11"],
  until: "terminal",
  pane: "t7",
  deliveryKey: SOCKET,
  running: true,
  startedAt: "2026-12-23T00:32:29Z",
  ...extra,
});

const dirs: string[] = [];
const folder = (records: Record<string, object | string>) => {
  const dir = mkdtempSync(join(tmpdir(), "thyra-watches-"));
  dirs.push(dir);
  for (const [name, record] of Object.entries(records))
    writeFileSync(
      join(dir, name),
      typeof record === "string" ? record : JSON.stringify(record),
    );
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

test("the folder follows remote-hosts and can be named or turned off", () => {
  expect(jobWatchDirectory({ XDG_CONFIG_HOME: "/c" })).toBe(
    "/c/remote-hosts/watches",
  );
  expect(jobWatchDirectory({ REMOTE_HOSTS_CONFIG_DIR: "/r" })).toBe(
    "/r/watches",
  );
  expect(jobWatchDirectory({ THYRA_JOB_WATCHES: "/w" })).toBe("/w");
  expect(jobWatchDirectory({ THYRA_JOB_WATCHES: "off" })).toBeNull();
});

test("only open watches of this core count", () => {
  const parse = (extra: object, socket = SOCKET) =>
    parseJobWatch(JSON.stringify(watch(extra)), socket)?.terminal;
  expect(parse({})).toBe("t7");
  expect(parse({ running: false })).toBeUndefined();
  expect(parse({ deliveryKey: "/run/other.sock" })).toBeUndefined();
  expect(parse({ jobIds: [] })).toBeUndefined();
  // Without an address the watch is for the default core.
  expect(parse({ deliveryKey: "" })).toBeUndefined();
  const main = defaultHcSocketPath({
    session: "default",
    env: { ...process.env, HC_SOCKET: undefined },
  });
  expect(parse({ deliveryKey: "" }, main)).toBe("t7");
  expect(parseJobWatch("{", SOCKET)).toBeNull();
});

test("a watch whose process is gone is over", async () => {
  const dir = folder({
    "a.json": watch(),
    "b.json": watch({ pane: "t8", pid: 2 ** 22 + 5 }),
    // Alive, but another program: its command line has no such key.
    "c.json": watch({ pane: "t9", pid: process.pid, key: "no-such-key" }),
    "d.json": "not json",
  });
  const waits = await readJobWatches(dir, SOCKET);
  expect([...waits.keys()]).toEqual(
    process.platform === "linux" ? ["t7"] : ["t7", "t9"],
  );
  expect(waits.get("t7")).toEqual([
    {
      kind: "slurm",
      host: "caltech",
      job_ids: ["10", "11"],
      since: Date.parse("2026-12-23T00:32:29Z"),
    },
  ]);
});

test("changes are reported as they happen", async () => {
  const dir = folder({});
  const seen: number[] = [];
  let changed = () => {};
  const next = () => new Promise<void>((resolve) => (changed = resolve));
  const stop = followJobWatches({
    directory: dir,
    socketPath: SOCKET,
    onChange: (waits) => {
      seen.push(waits.size);
      changed();
    },
  });
  try {
    let change = next();
    writeFileSync(join(dir, "a.json"), JSON.stringify(watch()));
    await change;
    change = next();
    writeFileSync(
      join(dir, "a.json"),
      JSON.stringify(watch({ running: false })),
    );
    await change;
    expect(seen).toEqual([1, 0]);
  } finally {
    stop();
  }
});

test("an agent between turns shows what it waits for", () => {
  const since = 2_000_000;
  const wait: PaneWait = {
    kind: "slurm",
    host: "caltech",
    job_ids: ["10"],
    since,
  };
  const pane = (state: string, created_ms = 1_000_000) =>
    projectTopology({
      doc: { spaces: [] },
      terminals: [
        {
          address: "t7",
          state: "live",
          created_ms,
          status: { state, app: "claude" },
        } as unknown as HcTerminal,
      ],
      focus: {
        workspaceId: null,
        tabByWorkspace: new Map(),
        paneByTab: new Map(),
        zoomedByTab: new Map(),
      },
      revision: 1,
      waits: new Map([["t7", [wait]]]),
    }).panes[0]!;
  for (const state of ["idle", "done"])
    expect(pane(state)).toMatchObject({
      agent_status: "background",
      waiting_for: [wait],
    });
  for (const state of ["working", "blocked", "error"]) {
    expect(pane(state).agent_status).toBe(state);
    expect(pane(state).waiting_for).toBeUndefined();
  }
  // The id now belongs to a newer terminal.
  expect(pane("idle", since + 60_000).agent_status).toBe("idle");
});
