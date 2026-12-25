import { describe, expect, test } from "bun:test";
import type { ConnectionClient } from "./api";
import { parseHistoryRows } from "./terminalScrollOverscan";
import { terminalScreenCache } from "./terminalScreenCache";
import { terminalScrollCache } from "./terminalScrollCache";
import type { Pane } from "./types";

function fakePane(
  id: string,
  tab = "tab1",
  activity = 100,
  workspace = "ws1",
): Pane {
  return {
    pane_id: id,
    terminal_id: `term-${id}`,
    workspace_id: workspace,
    tab_id: tab,
    focused: false,
    agent_status: "idle",
    last_activity_at: activity,
    revision: 1,
  };
}

describe("TerminalScrollCache", () => {
  test("preserves per-pane scrollback caches and TUI transcripts across pane switches", () => {
    const client = {
      connectionId: "conn-cache-1",
      serverRuntimeGeneration: 1,
      generation: 1,
      isCurrent: () => true,
      supports: () => true,
      call: async () => ({}),
    } as unknown as ConnectionClient;
    const cache = terminalScrollCache(client);
    const paneA = cache.scrollback("paneA");
    const paneB = cache.scrollback("paneB");
    expect(paneA).not.toBe(paneB);
    // Returning to paneA returns the exact same retained WebScrollbackCache instance.
    expect(cache.scrollback("paneA")).toBe(paneA);

    const hashes = [101, 102, 103, 104, 105, 106, 107, 108];
    const nonBlank = hashes.map(() => true);
    cache.tuiStore.save("paneA", {
      cols: 80,
      rows: 8,
      band: { regionTop: 0, regionBottom: 7 },
      screen: hashes.map((h) => ({
        row: { key: `r${h}` } as never,
        pixels: null,
      })),
      screenHashes: hashes,
      screenNonBlank: nonBlank,
      above: [{ row: { key: "old" } as never, pixels: null }],
      aboveHashes: [100],
      aboveNonBlank: [true],
      below: [],
      belowHashes: [],
      belowNonBlank: [],
      rowsPerWheel: 3,
      end: 0,
      lastUsedAt: 1000,
      lastRefreshedAt: 1000,
    });
    const recalled = cache.tuiStore.restore(
      "paneA",
      { hashes, nonBlank },
      80,
      8,
      2000,
    );
    expect(recalled?.rowsPerWheel).toBe(3);
    expect(recalled?.above).toHaveLength(1);
  });

  test("pauses background refresh while user is busy and refreshes inactive panes passively when idle", async () => {
    const calls: { method: string; params: unknown }[] = [];
    const client = {
      connectionId: "conn-cache-2",
      serverRuntimeGeneration: 1,
      generation: 2,
      isCurrent: () => true,
      supports: () => true,
      call: async (method: string, params: unknown) => {
        calls.push({ method, params });
        return { text: "line 1\nline 2\nline 3\n" };
      },
    } as unknown as ConnectionClient;
    const cache = terminalScrollCache(client);
    const panes = [fakePane("p1", "tab1", 100), fakePane("p2", "tab2", 200)];
    const previews: string[] = [];
    const theme = { background: "#000000", foreground: "#ffffff" };

    // Busy user suppresses background refresh completely.
    cache.markUserBusy(1_200, 10_000);
    cache.tickBackgroundRefresh({
      panes,
      activePaneId: "p1",
      cols: 80,
      rows: 24,
      theme,
      rttMs: 50,
      now: 10_500,
      onPreview: (p) => previews.push(p.pane_id),
    });
    await Promise.resolve();
    expect(calls).toHaveLength(0);

    // Once idle, inactive pane p2 is refreshed passively via terminal.preview_text.
    cache.tickBackgroundRefresh({
      panes,
      activePaneId: "p1",
      cols: 80,
      rows: 24,
      theme,
      rttMs: 50,
      now: 20_000,
      onPreview: (p) => previews.push(p.pane_id),
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("terminal.preview_text");
    expect(previews).toEqual(["p2"]);
    expect(cache.passiveRows(cache.key("p2", "term-p2"), 80)?.length).toBe(3);
  });

  test("P2 #20: forgetPane invalidates in-flight stale response so newer refresh wins", async () => {
    const resolvers: Array<(value: { text: string }) => void> = [];
    const client = {
      connectionId: "conn-cache-race",
      serverRuntimeGeneration: 1,
      generation: 3,
      isCurrent: () => true,
      supports: (cap: string) => cap === "terminal_stream_continuous",
      call: () =>
        new Promise<{ text: string }>((resolve) => {
          resolvers.push(resolve);
        }),
    } as unknown as ConnectionClient;
    const cache = terminalScrollCache(client);
    const panes = [fakePane("p1", "tab1", 100), fakePane("p2", "tab2", 200)];
    const key2 = cache.key("p2", "term-p2");
    const theme = { background: "#000000", foreground: "#ffffff" };
    const previews: string[] = [];

    // Start request A.
    cache.tickBackgroundRefresh({
      panes,
      activePaneId: "p1",
      cols: 80,
      rows: 24,
      theme,
      now: 10_000,
      onPreview: (_p, rows) => previews.push(rows[0]!.key),
    });
    expect(resolvers).toHaveLength(1);

    // Invalidate pane while A is still in flight, then start request B.
    cache.forgetPane(key2);
    cache.tickBackgroundRefresh({
      panes,
      activePaneId: "p1",
      cols: 80,
      rows: 24,
      theme,
      now: 20_000,
      onPreview: (_p, rows) => previews.push(rows[0]!.key),
    });
    expect(resolvers).toHaveLength(2);

    // Resolve B with recent data first, then resolve stale A.
    resolvers[1]!({ text: "RECENT_ROW\n" });
    await new Promise((r) => setTimeout(r, 10));
    resolvers[0]!({ text: "STALE_ROW\n" });
    await new Promise((r) => setTimeout(r, 10));

    expect(cache.passiveRows(key2, 80)?.[0]?.key).toBe("RECENT_ROW");
    expect(previews).toEqual(["RECENT_ROW"]);
  });

  test("P2 #19 & #23: bounds passiveSnapshots LRU, prunes closed panes, and never calls terminal.history", async () => {
    // Without terminal_stream_continuous, passive refresh does NOT fall back to terminal.history.
    const fallbackCalls: string[] = [];
    const noCapClient = {
      connectionId: "conn-nocap",
      serverRuntimeGeneration: 1,
      generation: 4,
      isCurrent: () => true,
      supports: () => false,
      call: async (method: string) => {
        fallbackCalls.push(method);
        return { text: "nope" };
      },
    } as unknown as ConnectionClient;
    const noCapCache = terminalScrollCache(noCapClient);
    expect(
      noCapCache.tickBackgroundRefresh({
        panes: [fakePane("a"), fakePane("b", "tab2")],
        activePaneId: "a",
        cols: 80,
        rows: 24,
        theme: { background: "#000000", foreground: "#ffffff" },
        now: 10_000,
      }),
    ).toBe(0);
    expect(fallbackCalls).toEqual([]);

    // 25 never-mounted panes stay strictly within MAX_PASSIVE_PANES (16) and prune on removal.
    const client = {
      connectionId: "conn-lru",
      serverRuntimeGeneration: 1,
      generation: 5,
      isCurrent: () => true,
      supports: (cap: string) => cap === "terminal_stream_continuous",
      call: async (_m: string, params: { pane_id: string }) => ({
        text: `row-${params.pane_id}\n`,
      }),
    } as unknown as ConnectionClient;
    const cache = terminalScrollCache(client);
    const theme = { background: "#000000", foreground: "#ffffff" };
    const many = Array.from({ length: 25 }, (_, i) =>
      fakePane(`p${i}`, `tab${i}`, 100 + i),
    );
    for (let step = 0; step < 15; step++) {
      cache.tickBackgroundRefresh({
        panes: many,
        activePaneId: "p0",
        cols: 80,
        rows: 24,
        theme,
        rttMs: 40,
        now: 50_000 + step * 100,
      });
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(cache.passiveSnapshotCount).toBeLessThanOrEqual(16);
    // Prune closed panes when inventory shrinks to just p0 and p1.
    cache.tickBackgroundRefresh({
      panes: [many[0]!, many[1]!],
      activePaneId: "p0",
      cols: 80,
      rows: 24,
      theme,
      rttMs: 40,
      now: 100_000,
    });
    expect(cache.passiveSnapshotCount).toBeLessThanOrEqual(2);
  });

  test("Findings #22, #23, #24: preserves differently sized pane TUI transcripts, rejects stale passive writes, and fairly refreshes all 25 inactive panes", async () => {
    // #22: inactive pane with cols=100, rows=30 is refreshed while active pane has cols=80, rows=24
    let resolveStale!: (value: { text: string }) => void;
    let callNum = 0;
    const client = {
      connectionId: "conn-22-23",
      serverRuntimeGeneration: 1,
      generation: 1,
      isCurrent: () => true,
      supports: (cap: string) => cap === "terminal_stream_continuous",
      call: async (_m: string, params: { pane_id: string }) => {
        callNum++;
        if (params.pane_id === "p-stale" && callNum === 1) {
          return await new Promise<{ text: string }>((r) => {
            resolveStale = r;
          });
        }
        return {
          text: Array.from({ length: 30 }, (_, i) => `wide-row-${i}`).join(
            "\n",
          ),
        };
      },
    } as unknown as ConnectionClient;
    const cache = terminalScrollCache(client);
    const theme = { background: "#000000", foreground: "#ffffff" };
    const wideKey = cache.key("p-wide", "term-p-wide");
    const parsedWide = parseHistoryRows(
      Array.from({ length: 30 }, (_, i) => `wide-row-${i}`).join("\n"),
      100,
      theme,
    );
    const wideRows = parsedWide.map((row) => ({ row, pixels: null }));
    cache.saveTuiTranscript(wideKey, {
      cols: 100,
      rows: 30,
      band: { regionTop: 0, regionBottom: 29 },
      rowsPerWheel: 3,
      end: 0,
      endAt: null,
      above: wideRows.slice(0, 5),
      aboveHashes: parsedWide.slice(0, 5).map((r) => r.hash),
      aboveNonBlank: [true, true, true, true, true],
      screen: wideRows,
      screenHashes: parsedWide.map((r) => r.hash),
      screenNonBlank: Array.from({ length: 30 }, () => true),
      below: [],
      belowHashes: [],
      belowNonBlank: [],
      lastUsedAt: 1000,
      lastRefreshedAt: 1000,
    });
    // Trigger stale passive call on p-stale + refresh on p-wide with active pane cols=80, rows=24
    cache.tickBackgroundRefresh({
      panes: [fakePane("p-active"), fakePane("p-stale"), fakePane("p-wide")],
      activePaneId: "p-active",
      cols: 80,
      rows: 24,
      theme,
      rttMs: 40,
      now: 10_000,
    });
    await new Promise((r) => setTimeout(r, 10));
    // p-wide's TUI transcript must NOT have been deleted due to active pane's 80x24 dimensions!
    expect(cache.tuiStore.peek(wideKey)?.cols).toBe(100);

    // #23: foreground mutates p-stale BEFORE the in-flight passive reply resolves
    const staleKey = cache.key("p-stale", "term-p-stale");
    cache.bumpMutation(staleKey);
    resolveStale({ text: "stale-background-text\nline-2" });
    await new Promise((r) => setTimeout(r, 10));
    expect(cache.passiveRows(staleKey, 80)).toBeNull();

    // #24: all 25 never-refreshed inactive panes get visited over time without starvation
    const seen = new Set<string>();
    const fairClient = {
      connectionId: "conn-24",
      serverRuntimeGeneration: 1,
      generation: 1,
      isCurrent: () => true,
      supports: (cap: string) => cap === "terminal_stream_continuous",
      call: async (_m: string, params: { pane_id: string }) => {
        seen.add(params.pane_id);
        return { text: `pane-${params.pane_id}\nline-2` };
      },
    } as unknown as ConnectionClient;
    const fairCache = terminalScrollCache(fairClient);
    const panes26 = Array.from({ length: 26 }, (_, i) =>
      fakePane(`pane-${i}`, `tab-${i}`, 1000 + i),
    );
    for (let step = 0; step < 30; step++) {
      fairCache.tickBackgroundRefresh({
        panes: panes26,
        activePaneId: "pane-0",
        cols: 80,
        rows: 24,
        theme,
        rttMs: 40,
        now: 10_000 + step * 3_500,
      });
      await new Promise((r) => setTimeout(r, 2));
    }
    expect(seen.size).toBe(25);
  });

  test("Round 2 P3: passive background preview refreshes are skipped under Data Saver (saveData: true)", async () => {
    const prevNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { connection: { saveData: true, effectiveType: "4g" } },
    });
    try {
      let calls = 0;
      const client = {
        connectionId: "conn-savedata",
        serverRuntimeGeneration: 1,
        generation: 1,
        isCurrent: () => true,
        supports: (cap: string) => cap === "terminal_stream_continuous",
        call: async () => {
          calls++;
          return { text: "should-not-fetch" };
        },
      } as unknown as ConnectionClient;
      const cache = terminalScrollCache(client);
      cache.tickBackgroundRefresh({
        panes: [fakePane("p0", "t0"), fakePane("p1", "t1")],
        activePaneId: "p0",
        cols: 80,
        rows: 24,
        theme: { foreground: "#ffffff", background: "#000000" },
        rttMs: 20,
        now: 30_000,
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(calls).toBe(0);

      // Round 3 P3-1: hover preview prefetch also respects Data Saver (saveData: true).
      const screenCache = terminalScreenCache(client);
      screenCache.prefetch(fakePane("p1", "t1"));
      await new Promise((r) => setTimeout(r, 10));
      expect(calls).toBe(0);
    } finally {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: prevNavigator,
      });
    }
  });

  test("Round 3 P2-2: TerminalScrollCache avoids distant-pane starvation across mixed and two-slot workloads", async () => {
    const theme = { foreground: "#ffffff", background: "#000000" };
    for (const cfg of [
      { empty: 20, healthy: 25, rttMs: 210, ticks: 720, minDistant: 10 },
      { empty: 0, healthy: 25, rttMs: 60, ticks: 720, minDistant: 10 },
    ]) {
      const counts = new Map<string, number>();
      const emptySet = new Set(
        Array.from({ length: cfg.empty }, (_, i) => `empty-${i}`),
      );
      const client = {
        connectionId: `conn-r3-${cfg.rttMs}-${cfg.empty}`,
        serverRuntimeGeneration: 1,
        generation: 1,
        isCurrent: () => true,
        supports: (cap: string) => cap === "terminal_stream_continuous",
        call: async (_m: string, params: { pane_id: string }) => {
          counts.set(params.pane_id, (counts.get(params.pane_id) ?? 0) + 1);
          if (emptySet.has(params.pane_id)) return { text: "" };
          return { text: `pane-${params.pane_id}\nline-2` };
        },
      } as unknown as ConnectionClient;
      const cache = terminalScrollCache(client);
      const panes = [
        fakePane("active", "tab-main", 0, "ws1"),
        ...Array.from({ length: cfg.empty }, (_, i) =>
          fakePane(`empty-${i}`, `tab-empty-${i}`, 0, "ws1"),
        ),
        ...Array.from({ length: cfg.healthy }, (_, i) =>
          fakePane(`healthy-${i}`, `tab-healthy-${i}`, 0, "ws1"),
        ),
        fakePane("distant", "tab-other", 0, "ws2"),
      ];
      const realDateNow = Date.now;
      try {
        for (let tick = 0; tick < cfg.ticks; tick++) {
          const now = 10_000 + tick * 8_000;
          Date.now = () => now;
          for (const p of panes) {
            p.last_activity_at = now - 3_000;
          }
          cache.tickBackgroundRefresh({
            panes,
            activePaneId: "active",
            cols: 80,
            rows: 24,
            theme,
            rttMs: cfg.rttMs,
            now,
          });
          await Promise.resolve();
          await Promise.resolve();
        }
      } finally {
        Date.now = realDateNow;
      }
      expect(counts.get("distant") ?? 0).toBeGreaterThanOrEqual(cfg.minDistant);
    }
  });
});
