import {
  BackgroundRefreshPlanner,
  CrossPaneScrollStore,
  floatingRow,
  type BandDigest,
} from "termglide/scroll";
import type { ConnectionClient } from "./api";
import { idlePrefetchAllowed } from "./idlePrefetch";
import { medianRoundTrip } from "./latencyAuto";
import {
  registerTerminalConnectionDisposer,
  terminalMountKey,
} from "./terminalConnection";
import type { TerminalTheme } from "./terminalEngine";
import {
  parseHistoryRows,
  scrollDigest,
  WebScrollbackCache,
  type CachedRow,
} from "./terminalScrollOverscan";
import type { Pane } from "./types";

const MAX_SCROLLBACK_PANES = 16;
const MAX_PASSIVE_PANES = 16;
const MAX_PASSIVE_TOTAL_ROWS = 4_000;
const MAX_PASSIVE_PREVIEW_LINES = 200;
const MAX_TUI_PANES = 24;
const MAX_TUI_TOTAL_ROWS = 12_000;
const MAX_TUI_ROWS_PER_PANE = 2_000;
const MAX_PASSIVE_TEXT_BYTES = 256 * 1024;
const USER_BUSY_GRACE_MS = 1_200;

export interface PassivePrefetchEntry {
  rows: CachedRow[];
  cols: number;
  viewportRows: number;
  refreshedAt: number;
}

/**
 * Connection-scoped scroll cache shared across panes so switching panes keeps
 * prefetched main-screen scrollback, remembered TUI transcripts, learned wheel
 * gain, and passively refreshed inactive-pane content warm.
 */
export class TerminalScrollCache {
  readonly tuiStore = new CrossPaneScrollStore<CachedRow>({
    maxPanes: MAX_TUI_PANES,
    maxTotalRows: MAX_TUI_TOTAL_ROWS,
    maxRowsPerPane: MAX_TUI_ROWS_PER_PANE,
  });
  private readonly scrollbacks = new Map<string, WebScrollbackCache>();
  private readonly passiveSnapshots = new Map<string, PassivePrefetchEntry>();
  private passiveTotalRows = 0;
  private readonly lastUsed = new Map<string, number>();
  private readonly lastRefreshed = new Map<string, number>();
  private readonly lastAttempted = new Map<string, number>();
  private readonly firstEligible = new Map<string, number>();
  private readonly failureCounts = new Map<string, number>();
  private readonly mutationGenerations = new Map<string, number>();
  private readonly inFlight = new Map<string, number>();
  private nextRequestToken = 1;
  private readonly planner = new BackgroundRefreshPlanner();
  private userBusyUntil = 0;
  private disposed = false;

  constructor(private readonly client: ConnectionClient) {
    if (client.connectionId !== undefined) {
      registerTerminalConnectionDisposer(client, () => this.dispose());
    }
  }

  key(paneId: string, terminalId: string): string {
    if (this.client.connectionId !== undefined) {
      return terminalMountKey(this.client, paneId, terminalId);
    }
    return `${paneId}\0${terminalId}`;
  }

  /** Pause passive background refreshes while the user is scrolling or typing. */
  markUserBusy(durationMs = USER_BUSY_GRACE_MS, now = Date.now()): void {
    this.userBusyUntil = Math.max(this.userBusyUntil, now + durationMs);
  }

  isUserBusy(now = Date.now()): boolean {
    return now < this.userBusyUntil;
  }

  /** Advance per-pane mutation generation so in-flight passive reads cannot overwrite newer foreground state. */
  bumpMutation(key: string): number {
    const next = (this.mutationGenerations.get(key) ?? 0) + 1;
    this.mutationGenerations.set(key, next);
    return next;
  }

  /** Mark a pane as viewed/active now for LRU ordering and invalidate stale passive requests. */
  touchPane(key: string, now = Date.now()): void {
    this.lastUsed.set(key, now);
    this.bumpMutation(key);
  }

  /** Save an authoritative foreground TUI transcript, invalidating any in-flight passive refresh. */
  saveTuiTranscript(
    key: string,
    entry: Parameters<CrossPaneScrollStore<CachedRow>["save"]>[1],
  ): CachedRow[] {
    this.bumpMutation(key);
    // Web rows are GC-owned, unlike native texture IDs. A stream can
    // advance every paint; don't scan all other panes for orphaned IDs.
    return this.tuiStore.save(key, entry, false);
  }

  get passiveSnapshotCount(): number {
    return this.passiveSnapshots.size;
  }

  get passiveRowCount(): number {
    return this.passiveTotalRows;
  }

  private setPassiveSnapshot(key: string, entry: PassivePrefetchEntry): void {
    const existing = this.passiveSnapshots.get(key);
    if (existing) {
      this.passiveTotalRows -= existing.rows.length;
      this.passiveSnapshots.delete(key);
    }
    const cappedRows =
      entry.rows.length > MAX_PASSIVE_TOTAL_ROWS
        ? entry.rows.slice(-MAX_PASSIVE_TOTAL_ROWS)
        : entry.rows;
    const stored: PassivePrefetchEntry = { ...entry, rows: cappedRows };
    this.passiveSnapshots.set(key, stored);
    this.passiveTotalRows += stored.rows.length;
    for (const [oldKey, oldEntry] of this.passiveSnapshots) {
      if (
        this.passiveSnapshots.size <= MAX_PASSIVE_PANES &&
        this.passiveTotalRows <= MAX_PASSIVE_TOTAL_ROWS
      ) {
        break;
      }
      if (oldKey === key) continue;
      this.passiveSnapshots.delete(oldKey);
      this.passiveTotalRows -= oldEntry.rows.length;
    }
  }

  private deletePassiveSnapshot(key: string): void {
    const existing = this.passiveSnapshots.get(key);
    if (!existing) return;
    this.passiveSnapshots.delete(key);
    this.passiveTotalRows -= existing.rows.length;
  }

  /** Returns the persistent `WebScrollbackCache` for a pane (LRU-bounded). */
  scrollback(key: string): WebScrollbackCache {
    let cache = this.scrollbacks.get(key);
    if (cache) {
      this.scrollbacks.delete(key);
      this.scrollbacks.set(key, cache);
      return cache;
    }
    cache = new WebScrollbackCache();
    this.scrollbacks.set(key, cache);
    while (this.scrollbacks.size > MAX_SCROLLBACK_PANES) {
      const oldest = this.scrollbacks.keys().next().value;
      if (!oldest) break;
      this.scrollbacks.delete(oldest);
      this.deletePassiveSnapshot(oldest);
    }
    return cache;
  }

  /** Latest passively prefetched rows for a pane, if columns still match. */
  passiveRows(key: string, cols: number): readonly CachedRow[] | null {
    const entry = this.passiveSnapshots.get(key);
    if (!entry || entry.cols !== cols) return null;
    // Refresh passive LRU order on read.
    this.passiveSnapshots.delete(key);
    this.passiveSnapshots.set(key, entry);
    return entry.rows;
  }

  forgetPane(key: string): void {
    this.scrollbacks.delete(key);
    this.deletePassiveSnapshot(key);
    this.tuiStore.delete(key);
    this.lastUsed.delete(key);
    this.lastRefreshed.delete(key);
    this.lastAttempted.delete(key);
    this.firstEligible.delete(key);
    this.failureCounts.delete(key);
    this.mutationGenerations.delete(key);
    // Deleting the active token invalidates any in-flight refreshOne() so its
    // stale response cannot overwrite newer data or clear a subsequent token.
    this.inFlight.delete(key);
  }

  /** Remove cached state for closed or replaced terminals not in `liveKeys`. */
  prunePanes(liveKeys: ReadonlySet<string>): void {
    const stale = new Set<string>();
    for (const k of this.scrollbacks.keys()) if (!liveKeys.has(k)) stale.add(k);
    for (const k of this.passiveSnapshots.keys())
      if (!liveKeys.has(k)) stale.add(k);
    for (const k of this.lastUsed.keys()) if (!liveKeys.has(k)) stale.add(k);
    for (const k of this.lastRefreshed.keys())
      if (!liveKeys.has(k)) stale.add(k);
    for (const k of this.lastAttempted.keys())
      if (!liveKeys.has(k)) stale.add(k);
    for (const k of this.firstEligible.keys())
      if (!liveKeys.has(k)) stale.add(k);
    for (const k of this.failureCounts.keys())
      if (!liveKeys.has(k)) stale.add(k);
    for (const k of this.mutationGenerations.keys())
      if (!liveKeys.has(k)) stale.add(k);
    for (const k of this.inFlight.keys()) if (!liveKeys.has(k)) stale.add(k);
    for (const k of stale) this.forgetPane(k);
  }

  /**
   * Plan and kick off strictly passive background refreshes for inactive panes.
   * Requires `terminal_stream_continuous` (`terminal.preview_text`) so it never
   * invokes `terminal.history`, never scrolls TUI apps, never resizes, and
   * never steals display ownership.
   */
  tickBackgroundRefresh(args: {
    panes: readonly Pane[];
    activePaneId: string | null;
    visiblePaneIds?: ReadonlySet<string>;
    cols: number;
    rows: number;
    theme: TerminalTheme;
    lowBandwidth?: boolean;
    userBusy?: boolean;
    rttMs?: number;
    now?: number;
    onPreview?: (pane: Pane, rows: readonly CachedRow[]) => void;
  }): number {
    if (this.disposed || !this.client.isCurrent()) return 0;
    // Never fall back to terminal.history (which can scroll TUI apps on herdr-core).
    if (this.client.supports?.("terminal_stream_continuous") !== true) return 0;

    const liveKeys = new Set<string>();
    for (const pane of args.panes) {
      if (pane.pane_id && pane.terminal_id) {
        liveKeys.add(this.key(pane.pane_id, pane.terminal_id));
      }
    }
    if (liveKeys.size > 0) this.prunePanes(liveKeys);

    const now = args.now ?? Date.now();
    const rttMs = args.rttMs ?? medianRoundTrip() ?? 60;
    const lowBandwidth = args.lowBandwidth ?? false;
    const activePane = args.panes.find((p) => p.pane_id === args.activePaneId);
    const activeWorkspace = activePane?.workspace_id;
    const activeTab = activePane?.tab_id;

    const candidates = args.panes
      .filter((pane) => !!pane.pane_id && !!pane.terminal_id)
      .map((pane) => {
        const key = this.key(pane.pane_id, pane.terminal_id);
        const visible = args.visiblePaneIds?.has(pane.pane_id) ?? false;
        const adjacent =
          !visible &&
          !!activeWorkspace &&
          pane.workspace_id === activeWorkspace &&
          pane.tab_id !== activeTab;
        const cached =
          this.tuiStore.has(key) ||
          this.passiveSnapshots.has(key) ||
          (this.scrollbacks.get(key)?.cachedAbsoluteCount ?? 0) > 0;
        const active = pane.pane_id === args.activePaneId;
        if (!active && !this.firstEligible.has(key)) {
          this.firstEligible.set(key, now);
        }
        return {
          key,
          active,
          visible,
          adjacent,
          lastUsedAt: this.lastUsed.get(key) ?? 0,
          lastActivityAt: pane.last_activity_at ?? 0,
          lastRefreshedAt: this.lastRefreshed.get(key) ?? 0,
          firstEligibleAt: this.firstEligible.get(key),
          lastAttemptedAt: this.lastAttempted.get(key) ?? 0,
          failureCount: this.failureCounts.get(key) ?? 0,
          cached,
        };
      });

    const inFlightKeys = new Set(this.inFlight.keys());
    const chosen = this.planner.plan(candidates, {
      now,
      userBusy: Boolean(args.userBusy) || this.isUserBusy(now),
      lowBandwidth,
      rttMs,
      inFlightCount: this.inFlight.size,
      inFlightKeys,
    });
    if (!chosen.length) return 0;

    const byKey = new Map(
      args.panes.map((pane) => [
        this.key(pane.pane_id, pane.terminal_id),
        pane,
      ]),
    );
    let started = 0;
    for (const key of chosen) {
      const pane = byKey.get(key);
      if (!pane) continue;
      started++;
      void this.refreshOne(pane, key, {
        cols: args.cols,
        rows: args.rows,
        theme: args.theme,
        lowBandwidth,
        rttMs,
        now,
        onPreview: args.onPreview,
      });
    }
    return started;
  }

  private async refreshOne(
    pane: Pane,
    key: string,
    opts: {
      cols: number;
      rows: number;
      theme: TerminalTheme;
      lowBandwidth: boolean;
      rttMs: number;
      now: number;
      onPreview?: (pane: Pane, rows: readonly CachedRow[]) => void;
    },
  ): Promise<void> {
    if (
      this.disposed ||
      this.inFlight.has(key) ||
      !this.client.isCurrent() ||
      !idlePrefetchAllowed()
    )
      return;
    const token = this.nextRequestToken++;
    const startMutation = this.mutationGenerations.get(key) ?? 0;
    this.inFlight.set(key, token);
    this.lastAttempted.set(key, opts.now);
    const existingTui = this.tuiStore.peek(key);
    const viewportRows =
      existingTui?.rows || pane.scroll?.viewport_rows || opts.rows;
    const lines = Math.min(
      MAX_PASSIVE_PREVIEW_LINES,
      BackgroundRefreshPlanner.historyBudget(
        viewportRows,
        opts.lowBandwidth,
        opts.rttMs,
      ),
    );
    const timeoutMs = Math.max(
      2500,
      Math.min(8000, Math.round(opts.rttMs * 4)),
    );
    const owns = () =>
      !this.disposed &&
      this.client.isCurrent() &&
      this.inFlight.get(key) === token &&
      (this.mutationGenerations.get(key) ?? 0) === startMutation;
    try {
      const result = (await this.client.call(
        "terminal.preview_text",
        { pane_id: pane.pane_id, lines },
        { timeoutMs },
      )) as { text?: unknown } | null;
      if (!owns()) return;
      // Do not parse or paint passive snapshots if a foreground gesture started
      // while the RPC was in flight.
      if (this.isUserBusy()) return;
      if (
        typeof result?.text !== "string" ||
        !result.text.trim() ||
        result.text.length > MAX_PASSIVE_TEXT_BYTES
      ) {
        this.failureCounts.set(key, (this.failureCounts.get(key) ?? 0) + 1);
        return;
      }
      // Never parse or mutate an existing TUI transcript using another pane's
      // active column count: prefer the target pane's own stored geometry.
      const currentTui = this.tuiStore.peek(key);
      const parseCols = currentTui?.cols ?? opts.cols;
      const parsed = parseHistoryRows(result.text, parseCols, opts.theme);
      if (!parsed.length) {
        this.failureCounts.set(key, (this.failureCounts.get(key) ?? 0) + 1);
        return;
      }
      if (!owns()) return;
      const refreshedAt = Date.now();
      this.lastRefreshed.set(key, refreshedAt);
      this.failureCounts.delete(key);
      this.setPassiveSnapshot(key, {
        rows: parsed,
        cols: parseCols,
        viewportRows,
        refreshedAt,
      });
      // Re-anchor a stored TUI transcript ONLY against its own verified
      // geometry — never delete a differently sized inactive pane's transcript
      // based on the active pane's viewport dimensions.
      if (currentTui) {
        const tail = parsed.slice(-currentTui.rows);
        if (tail.length === currentTui.rows) {
          const digest: BandDigest = scrollDigest(tail);
          this.tuiStore.updatePassive(
            key,
            tail,
            digest,
            currentTui.cols,
            currentTui.rows,
            refreshedAt,
            floatingRow(tail.map(({ key: text }) => text)),
          );
        }
      }
      if (owns()) opts.onPreview?.(pane, parsed);
    } catch {
      if (owns()) {
        this.failureCounts.set(key, (this.failureCounts.get(key) ?? 0) + 1);
      }
    } finally {
      if (this.inFlight.get(key) === token) {
        this.inFlight.delete(key);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.tuiStore.clear();
    this.scrollbacks.clear();
    this.passiveSnapshots.clear();
    this.passiveTotalRows = 0;
    this.lastUsed.clear();
    this.lastRefreshed.clear();
    this.lastAttempted.clear();
    this.firstEligible.clear();
    this.failureCounts.clear();
    this.mutationGenerations.clear();
    this.inFlight.clear();
    if (current?.cache === this) current = undefined;
  }
}

let current:
  | { client: ConnectionClient; cache: TerminalScrollCache }
  | undefined;
const mockCaches = new WeakMap<object, TerminalScrollCache>();

export function terminalScrollCache(
  client: ConnectionClient,
): TerminalScrollCache {
  if (client.connectionId === undefined) {
    let cache = mockCaches.get(client as object);
    if (!cache) {
      cache = new TerminalScrollCache(client);
      mockCaches.set(client as object, cache);
    }
    return cache;
  }
  if (
    !current ||
    current.client.generation !== client.generation ||
    current.client.connectionId !== client.connectionId ||
    current.client.serverRuntimeGeneration !== client.serverRuntimeGeneration
  ) {
    current = { client, cache: new TerminalScrollCache(client) };
  }
  return current.cache;
}
