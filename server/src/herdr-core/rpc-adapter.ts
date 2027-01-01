import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { basename, dirname, resolve } from "node:path";
import type {
  AgentInfo,
  Pane,
  PaneWait,
  PaneLayout,
  Tab,
  Workspace,
} from "../../../shared/protocol/generated";
import type { TerminalKey } from "../../../shared/terminalKey";
import {
  outermostWorkspace,
  workspaceGroupPath,
  workspaceParents,
} from "../../../shared/workspaceGroup";
import {
  APPEARANCE_PORTAL_LABEL,
  type AppearancePortal,
} from "./appearance-portal";
import {
  type HcEventSubscription,
  HcRpcError,
  HerdrCoreClient,
} from "./client";
import {
  encodePaste,
  encodeTerminalKey,
  encodeTerminalKeys,
  validateTerminalWriteInput,
  ModeSyncTracker,
  namedKeyToTerminalKey,
  TerminalStitchTracker,
} from "./terminal-key-encoder";
import { StreamCredit } from "./viewer-credit";
import {
  collectTerminalBlocks,
  computePaneLayout,
  createTerminalBlock,
  findDirectionalNeighbor,
  localAddress,
  normalizeHerdrAppDocument,
  type ProjectedTopology,
  projectTopology,
  qualifyAddress,
  removeNodeFromTree,
  resizePaneInTree,
  STANDALONE_SPACE_ID,
  splitNodeInTree,
  swapPanesInTree,
  type TopologyFocusState,
} from "./topology";
import {
  type HcDocGetResult,
  type HcDisplayFacts,
  type HcEvent,
  type HcExecResult,
  type HcReadResult,
  type HcTerminal,
  HERDR_APP_DOC_NAME,
  type HerdrAppDocument,
  type HerdrAppSpace,
  type HerdrAppTab,
  type HerdrCoreTarget,
} from "./types";

/** Type pane input through an attached viewer; false when none can. */
export type DirectInput = (
  terminalId: string,
  text: string,
  keys: readonly string[],
  options?: {
    alreadySerialized?: boolean;
    paste?: boolean;
    requireBracketedPaste?: boolean;
    literal?: boolean;
  },
) => boolean | Promise<boolean>;

export type TerminalInputSerializer = <T>(
  terminalId: string,
  fn: () => Promise<T>,
) => Promise<T>;

const PASTE_ENTER_DELAY_MS = 200;

const MAX_DOC_CAS_RETRIES = 6;
const DOC_CACHE_TTL_MS = 1_500;
/**
 * herdr-app removes a pane itself when its program exits. Pruning the shared
 * document at the same moment races its write, and it then shows "Layout
 * changed elsewhere" and snaps to our version. The projection already hides
 * dead panes, so the document is only cleaned up after this delay, and only
 * when no other client has done it.
 */
export const EXITED_PANE_PRUNE_DELAY_MS = 5_000;

function shortId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function isConflictError(error: unknown): boolean {
  return error instanceof HcRpcError && error.kind === "conflict";
}

/**
 * Herdr's success reply (`HerdrOk` in the shared protocol). `ok` stays for
 * callers that predate the protocol shape.
 */
type HerdrOk = { type: "ok"; ok: true };
function herdrOk(): HerdrOk {
  return { type: "ok", ok: true };
}

function decodeBase64(b64: string): string {
  return Buffer.from(b64, "base64").toString("utf8");
}

/** What was nested in a workspace that closed moves up to where that one was. */
function liftNested(before: HerdrAppDocument, after: HerdrAppDocument): void {
  const open = new Set(after.spaces.map((space) => space.id));
  if (before.spaces.every((space) => open.has(space.id))) return;
  const parents = workspaceParents(before.spaces);
  for (const space of after.spaces) {
    let parent = parents.get(space.id);
    if (!parent || open.has(parent)) continue;
    while (parent && !open.has(parent)) parent = parents.get(parent);
    if (parent) space.parent = parent;
    else delete space.parent;
  }
}

/**
 * Translates Thyra's workspace/tab/pane/worktree/agent RPCs and live event
 * stream onto a single persistent `HerdrCoreClient`.
 *
 * Workspace, tab, and split topology lives in `herdr-core`'s `doc("herdr-app")`
 * document using the exact `herdr-app` schema, so desktop `herdr-app` and Thyra
 * Web/iOS share spaces, tabs, splits, and terminals live.
 */
export class HerdrCoreAdapter extends EventEmitter {
  readonly client: HerdrCoreClient;
  readonly machine: string | null;

  private docCache: { doc: HerdrAppDocument; version: number; at: number } = {
    doc: { spaces: [] },
    version: 0,
    at: 0,
  };
  private readonly terminals = new Map<string, HcTerminal>();
  private terminalsLoadedAt = 0;
  private revision = 1;
  private stateChangeSeq = 1;
  private readonly paneStateChangeSeq = new Map<string, number>();
  private readonly focus: TopologyFocusState = {
    workspaceId: null,
    tabByWorkspace: new Map(),
    paneByTab: new Map(),
    zoomedByTab: new Map(),
  };
  private eventSub: HcEventSubscription | null = null;
  /** Last `layout.updated` geometry sent per tab, to publish only real changes. */
  private readonly publishedLayouts = new Map<string, string>();
  private waits: ReadonlyMap<string, readonly PaneWait[]> = new Map();
  private disposed = false;
  /** Deferred document cleanups for exited panes, by pane id. */
  private readonly pendingPrunes = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly prunePaneDelayMs: number;
  private readonly pasteEnterDelayMs: number;
  /** Types pane input through an attached viewer's stream (the bridge). */
  private directInput: DirectInput | null = null;
  /** Serializes terminal writes across `pane.send_input` and `terminal.*`. */
  private terminalInputSerializer: TerminalInputSerializer | null = null;
  private readonly fallbackInputQueues = new Map<string, Promise<void>>();
  /** Shared stitch guard with the terminal bridge (falls back to local tracker). */
  private stitchGuard: {
    begin?: (terminalId: string) => void;
    end?: (terminalId: string, succeeded: boolean) => void;
    mark: (terminalId: string) => void;
    clear: (terminalId: string) => void;
    wait: (terminalId: string, waitMs?: number) => Promise<boolean>;
  } | null = null;
  private readonly fallbackStitchTracker = new TerminalStitchTracker();
  private readonly appearancePortal: AppearancePortal | null;
  private portalPruned = false;

  constructor(options: {
    target?: HerdrCoreTarget;
    client?: HerdrCoreClient;
    machine?: string | null;
    appearancePortal?: AppearancePortal;
    /** Override {@link EXITED_PANE_PRUNE_DELAY_MS} (tests). */
    prunePaneDelayMs?: number;
    /** Override {@link PASTE_ENTER_DELAY_MS} (tests). */
    pasteEnterDelayMs?: number;
  }) {
    super();
    this.prunePaneDelayMs =
      options.prunePaneDelayMs ?? EXITED_PANE_PRUNE_DELAY_MS;
    this.pasteEnterDelayMs = Math.max(
      0,
      options.pasteEnterDelayMs ?? PASTE_ENTER_DELAY_MS,
    );
    if (options.client) {
      this.client = options.client;
    } else if (options.target) {
      this.client = new HerdrCoreClient(options.target);
    } else {
      throw new Error("HerdrCoreAdapter requires target or client");
    }
    this.machine = options.machine?.trim() || null;
    this.appearancePortal =
      !this.machine && options.appearancePortal?.supported
        ? options.appearancePortal
        : null;
  }

  /** Route pane input through viewers the terminal bridge has attached. */
  setDirectInput(writer: DirectInput | null): void {
    this.directInput = writer;
  }

  /** Share the bridge's per-terminal serial input lock for brief-viewer writes. */
  setTerminalInputSerializer(serializer: TerminalInputSerializer | null): void {
    this.terminalInputSerializer = serializer;
  }

  /** Share the bridge's post-timeout stitch guard across `pane.read` and `pane.send_input`. */
  setStitchGuard(
    guard: {
      begin?: (terminalId: string) => void;
      end?: (terminalId: string, succeeded: boolean) => void;
      mark: (terminalId: string) => void;
      clear: (terminalId: string) => void;
      wait: (terminalId: string, waitMs?: number) => Promise<boolean>;
    } | null,
  ): void {
    this.stitchGuard = guard;
  }

  private beginStitch(terminalId: string): void {
    if (this.stitchGuard?.begin) {
      this.stitchGuard.begin(terminalId);
      return;
    }
    this.fallbackStitchTracker.begin(terminalId);
  }

  private endStitch(terminalId: string, succeeded: boolean): void {
    if (this.stitchGuard?.end) {
      this.stitchGuard.end(terminalId, succeeded);
      return;
    }
    if (this.stitchGuard) {
      if (succeeded) this.stitchGuard.clear(terminalId);
      else this.stitchGuard.mark(terminalId);
      return;
    }
    this.fallbackStitchTracker.end(terminalId, succeeded);
  }

  private waitForStitchClear(
    terminalId: string,
    waitMs = 250,
  ): Promise<boolean> {
    if (this.stitchGuard) {
      return this.stitchGuard.wait(terminalId, waitMs);
    }
    return this.fallbackStitchTracker.wait(terminalId, waitMs);
  }

  private runSerializedTerminalInput<T>(
    terminalId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.terminalInputSerializer) {
      return this.terminalInputSerializer(terminalId, fn);
    }
    const prev = this.fallbackInputQueues.get(terminalId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.fallbackInputQueues.set(terminalId, tail);
    return run.finally(() => {
      if (this.fallbackInputQueues.get(terminalId) === tail) {
        this.fallbackInputQueues.delete(terminalId);
      }
    });
  }

  /** What agents wait for, by terminal; panes whose state it changes are told. */
  setWaits(waits: ReadonlyMap<string, readonly PaneWait[]>): void {
    const state = () =>
      new Map(
        this.cachedSnapshot().panes.map((pane) => [
          pane.pane_id,
          JSON.stringify([pane.agent_status, pane.waiting_for]),
        ]),
      );
    const before = state();
    this.waits = waits;
    this.revision++;
    for (const pane of this.cachedSnapshot().panes)
      if (
        before.get(pane.pane_id) !==
        JSON.stringify([pane.agent_status, pane.waiting_for])
      )
        this.publishAgentStatus(pane);
  }

  private get onParam(): Record<string, unknown> {
    return this.machine ? { on: this.machine } : {};
  }

  async ping(timeoutMs = 5_000): Promise<{
    ok: true;
    version: string;
    protocol: number;
    backend: "herdr-core";
    core_id: string;
    core_name: string;
    live_terminals: number;
  }> {
    const hello = await this.client.connect(timeoutMs);
    const status = await this.client.serverStatus(timeoutMs);
    return {
      ok: true,
      version: status.version || hello.version,
      protocol: typeof hello.protocol === "number" ? hello.protocol : 1,
      backend: "herdr-core",
      core_id: status.core?.id ?? hello.core?.id ?? "",
      core_name: status.core?.name ?? hello.core?.name ?? "",
      live_terminals: status.live ?? 0,
    };
  }

  /**
   * Start a persistent framed `events.subscribe({})` stream that updates local
   * caches and emits Thyra events (`workspace.*`, `tab.*`, `pane.*`,
   * `layout.updated`, `pane.agent_status_changed`, `pane.agent_detected`).
   */
  async subscribe(): Promise<{ close: () => void }> {
    if (this.eventSub) {
      this.eventSub.close();
      this.eventSub = null;
    }
    await this.refreshDoc(true).catch(() => undefined);

    const sub = await this.client.subscribeEvents(
      {},
      {
        onEvent: (event) => this.handleHcEvent(event),
        onMissed: (snapshot) => {
          this.seedTerminals(snapshot.terminals);
          void this.refreshDoc(true).finally(() => {
            this.revision++;
            this.publish({
              event: "session.resync_required",
              data: {},
            });
          });
        },
        onClose: (reason) => {
          if (this.eventSub === sub) this.eventSub = null;
          if (!this.disposed) {
            this.emit("subscription-closed", reason);
          }
        },
      },
    );
    this.eventSub = sub;
    this.seedTerminals(sub.terminals);
    return {
      close: () => {
        if (this.eventSub === sub) this.eventSub = null;
        sub.close();
      },
    };
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.pendingPrunes.values()) clearTimeout(timer);
    this.pendingPrunes.clear();
    this.fallbackStitchTracker.clearAll();
    this.eventSub?.close();
    this.eventSub = null;
    this.client.close();
  }

  private seedTerminals(list: HcTerminal[]): void {
    this.terminals.clear();
    const livePortalTokens: string[] = [];
    for (const term of list) {
      this.terminals.set(term.address, term);
      const token = term.labels?.[APPEARANCE_PORTAL_LABEL];
      if (this.appearancePortal && token && term.state === "live") {
        this.appearancePortal.ensureTerminal(term.address, token);
        livePortalTokens.push(token);
      }
    }
    if (this.appearancePortal && !this.portalPruned) {
      this.portalPruned = true;
      this.appearancePortal.pruneOrphans(livePortalTokens);
    }
    this.terminalsLoadedAt = Date.now();
  }

  private async ensureTerminals(force = false): Promise<HcTerminal[]> {
    if (!force && this.eventSub !== null && this.terminalsLoadedAt > 0) {
      return [...this.terminals.values()];
    }
    const result = (await this.client.call("terminal.list", {
      all: false,
      ...this.onParam,
    })) as { terminals?: HcTerminal[] } | HcTerminal[];
    const list = Array.isArray(result)
      ? result
      : Array.isArray(result?.terminals)
        ? result.terminals
        : [];
    this.seedTerminals(list);
    return list;
  }

  private async refreshDoc(force = false): Promise<HerdrAppDocument> {
    if (
      !force &&
      this.eventSub !== null &&
      Date.now() - this.docCache.at < DOC_CACHE_TTL_MS
    ) {
      return this.docCache.doc;
    }
    const res = (await this.client.call("doc.get", {
      name: HERDR_APP_DOC_NAME,
      ...this.onParam,
    })) as HcDocGetResult;
    const doc = normalizeHerdrAppDocument(res?.value);
    this.docCache = {
      doc,
      version: typeof res?.version === "number" ? res.version : 0,
      at: Date.now(),
    };
    return doc;
  }

  /**
   * Optimistically update `doc("herdr-app")` with CAS conflict retry.
   */
  private async mutateDoc<T>(
    mutator: (doc: HerdrAppDocument) => {
      doc: HerdrAppDocument;
      result: T;
      changed?: boolean;
    },
  ): Promise<T> {
    for (let attempt = 0; attempt < MAX_DOC_CAS_RETRIES; attempt++) {
      const res = (await this.client.call("doc.get", {
        name: HERDR_APP_DOC_NAME,
        ...this.onParam,
      })) as HcDocGetResult;
      const version = typeof res?.version === "number" ? res.version : 0;
      const current = normalizeHerdrAppDocument(res?.value);
      const cloned = structuredClone(current);
      const { doc: next, result, changed } = mutator(cloned);
      if (changed === false) {
        this.docCache = { doc: current, version, at: Date.now() };
        return result;
      }
      liftNested(current, next);
      try {
        const saved = (await this.client.call("doc.set", {
          name: HERDR_APP_DOC_NAME,
          version,
          value: next,
          ...this.onParam,
        })) as { version: number };
        this.docCache = {
          doc: next,
          version: saved.version,
          at: Date.now(),
        };
        this.revision++;
        return result;
      } catch (error) {
        if (isConflictError(error) && attempt < MAX_DOC_CAS_RETRIES - 1) {
          continue;
        }
        throw error;
      }
    }
    throw new Error("doc.set conflict retry budget exhausted");
  }

  private async snapshot(force = false): Promise<ProjectedTopology> {
    const [doc, terminals] = await Promise.all([
      this.refreshDoc(force),
      this.ensureTerminals(force),
    ]);
    return projectTopology({
      doc,
      terminals,
      focus: this.focus,
      machine: this.machine,
      revision: this.revision,
      waits: this.waits,
    });
  }

  private cachedSnapshot(): ProjectedTopology {
    return projectTopology({
      doc: this.docCache.doc,
      terminals: [...this.terminals.values()],
      focus: this.focus,
      machine: this.machine,
      revision: this.revision,
      waits: this.waits,
    });
  }

  /** The tab's split geometry, focusing `fallbackPaneId` when Thyra has no focus for it. */
  private layoutForTab(
    proj: ProjectedTopology,
    tabId: string,
    fallbackPaneId?: string,
  ): PaneLayout | null {
    const root = proj.tabRoots.get(tabId);
    const tab = proj.tabs.find((t) => t.tab_id === tabId);
    if (!root || !tab) return null;
    return computePaneLayout({
      workspaceId: tab.workspace_id,
      tabId,
      root,
      focusedPaneId: this.focus.paneByTab.get(tabId) ?? fallbackPaneId ?? "",
      zoomedPaneId: this.focus.zoomedByTab.get(tabId) ?? null,
    });
  }

  /**
   * Emit a Thyra event with the payload the shared protocol requires, read
   * synchronously from the cached topology so events keep their order. Native
   * clients decode `layout`, `workspace` and `tab` as required fields. A
   * `layout.updated` without a tab becomes one event per tab whose geometry
   * changed since it was last published.
   */
  private publish(message: {
    event: string;
    data: Record<string, unknown>;
  }): void {
    const { event, data } = message;
    if (event !== "layout.updated" && !event.endsWith(".created")) {
      this.emit("event", message);
      return;
    }
    const proj = this.cachedSnapshot();
    if (event === "layout.updated") {
      if (data.layout) {
        this.emit("event", message);
        return;
      }
      const tabId = asString(data.tab_id);
      const live = new Set(proj.tabs.map((t) => t.tab_id));
      for (const id of this.publishedLayouts.keys())
        if (!live.has(id)) this.publishedLayouts.delete(id);
      for (const id of tabId ? [tabId] : live) {
        const layout = this.layoutForTab(proj, id);
        if (!layout) continue;
        const key = JSON.stringify(layout);
        if (!tabId && this.publishedLayouts.get(id) === key) continue;
        this.publishedLayouts.set(id, key);
        this.emit("event", {
          event,
          data: {
            type: "layout_updated",
            workspace_id: layout.workspace_id,
            tab_id: id,
            layout,
          },
        });
      }
      return;
    }
    const enriched = { ...data };
    if (event === "workspace.created" && !enriched.workspace) {
      const workspace = proj.workspaces.find(
        (w) => w.workspace_id === data.workspace_id,
      );
      if (workspace) enriched.workspace = workspace;
    } else if (event === "tab.created" && !enriched.tab) {
      const tab = proj.tabs.find((t) => t.tab_id === data.tab_id);
      if (tab) enriched.tab = tab;
    } else if (event === "pane.created" && !enriched.pane) {
      const pane = proj.panes.find((p) => p.pane_id === data.pane_id);
      if (pane) enriched.pane = pane;
    }
    this.emit("event", { event, data: enriched });
  }

  private publishAgentStatus(pane: Pane): void {
    const seq = this.stateChangeSeq++;
    this.paneStateChangeSeq.set(pane.pane_id, seq);
    this.publish({
      event: "pane.agent_status_changed",
      data: {
        type: "pane_agent_status_changed",
        workspace_id: pane.workspace_id,
        tab_id: pane.tab_id,
        pane_id: pane.pane_id,
        agent: pane.agent,
        agent_status: pane.agent_status,
        title: pane.title,
        state_change_seq: seq,
      },
    });
  }

  private publishAgentTransition(pane: Pane, prevAgent?: string): void {
    if (pane.agent && pane.agent !== prevAgent) {
      this.publish({
        event: "pane.agent_detected",
        data: {
          type: "pane_agent_detected",
          workspace_id: pane.workspace_id,
          tab_id: pane.tab_id,
          pane_id: pane.pane_id,
          agent: pane.agent,
          agent_status: pane.agent_status,
        },
      });
    } else if (prevAgent && !pane.agent) {
      this.publish({
        event: "pane.agent_detected",
        data: {
          type: "pane_agent_detected",
          workspace_id: pane.workspace_id,
          tab_id: pane.tab_id,
          pane_id: pane.pane_id,
          released: true,
          final_status: pane.agent_status,
        },
      });
    }
  }

  private handleHcEvent(event: HcEvent): void {
    const kind = event.type;
    const addr = event.terminal;

    if (kind === "doc") {
      const name = asString(event.data?.name);
      if (!name || name === HERDR_APP_DOC_NAME) {
        const prev = this.cachedSnapshot();
        void this.refreshDoc(true)
          .then(() => {
            this.revision++;
            const next = this.cachedSnapshot();
            this.emitTopologyDiff(prev, next);
          })
          .catch(() => undefined);
      }
      return;
    }

    if (!addr) return;
    if (this.machine) {
      if (!addr.startsWith(`${this.machine}/`)) return;
    } else if (addr.includes("/")) {
      return;
    }

    const existing = this.terminals.get(addr);

    if (kind === "created" || kind === "restarted") {
      const rec =
        (event.data?.record as HcTerminal | undefined) ??
        (event.data as unknown as HcTerminal);
      if (rec && typeof rec === "object" && typeof rec.address === "string") {
        if (existing && existing.created_ms !== rec.created_ms)
          this.emit("terminal-ended", addr, existing.created_ms);
        this.terminals.set(rec.address, rec);
      } else {
        void this.refreshSingleTerminal(addr);
      }
      this.revision++;
      const proj = this.cachedSnapshot();
      const pane = proj.panes.find((p) => p.terminal_id === addr);
      if (pane) {
        this.publish({
          event: "pane.created",
          data: {
            type: "pane_created",
            workspace_id: pane.workspace_id,
            tab_id: pane.tab_id,
            pane_id: pane.pane_id,
            pane,
          },
        });
      }
      return;
    }

    if (kind === "finished" || kind === "removed") {
      this.appearancePortal?.removeTerminal(addr);
      if (existing && Number.isSafeInteger(existing.created_ms))
        this.emit("terminal-ended", addr, existing.created_ms);
      const prevProj = this.cachedSnapshot();
      const prevPane = prevProj.panes.find((p) => p.terminal_id === addr);
      if (kind === "removed") {
        this.terminals.delete(addr);
      } else if (existing) {
        this.terminals.set(addr, {
          ...existing,
          state: "finished",
          status: null,
          foreground: null,
          exit_code:
            typeof event.data?.exit_code === "number"
              ? event.data.exit_code
              : existing.exit_code,
          reason: asString(event.data?.reason) ?? existing.reason,
        });
      }
      this.revision++;
      if (prevPane) {
        if (kind === "finished" && prevPane.agent) {
          const finishedPane = this.cachedSnapshot().panes.find(
            (p) => p.terminal_id === addr,
          );
          if (finishedPane) {
            this.publishAgentTransition(finishedPane, prevPane.agent);
          }
        }
        this.publish({
          event: kind === "removed" ? "pane.closed" : "pane.exited",
          data: {
            type: kind === "removed" ? "pane_closed" : "pane_exited",
            workspace_id: prevPane.workspace_id,
            tab_id: prevPane.tab_id,
            pane_id: prevPane.pane_id,
            terminal_id: addr,
            exit_code: event.data?.exit_code ?? null,
          },
        });
        this.schedulePrune(prevPane);
      }
      return;
    }

    if (kind === "status") {
      const prevPane = this.cachedSnapshot().panes.find(
        (p) => p.terminal_id === addr,
      );
      const rawStatus =
        event.data && typeof event.data === "object" && "status" in event.data
          ? event.data.status
          : event.data;
      const nextStatus =
        rawStatus &&
        typeof rawStatus === "object" &&
        Object.keys(rawStatus as Record<string, unknown>).length > 0
          ? (rawStatus as HcTerminal["status"])
          : null;
      const prevAgent = prevPane?.agent ?? existing?.status?.app;
      const updated: HcTerminal = existing
        ? {
            ...existing,
            status: nextStatus,
            status_ms: Date.now(),
            reported: true,
          }
        : ({
            address: addr,
            argv: [],
            cols: 80,
            rows: 24,
            // A status may race the creation record. Never invent a draft identity.
            created_ms: Number.NaN,
            cwd: "",
            labels: {},
            state: "live",
            status: nextStatus,
            status_ms: Date.now(),
            reported: true,
            title: "",
          } as HcTerminal);
      if (!existing) void this.refreshSingleTerminal(addr);
      this.terminals.set(addr, updated);
      this.revision++;

      const proj = this.cachedSnapshot();
      const pane = proj.panes.find((p) => p.terminal_id === addr);
      if (pane) {
        this.publishAgentTransition(pane, prevAgent);
        this.publishAgentStatus(pane);
      }
      return;
    }

    if (kind === "foreground" && existing) {
      const prevPane = this.cachedSnapshot().panes.find(
        (p) => p.terminal_id === addr,
      );
      const rawFg = event.data;
      const nextFg: HcTerminal["foreground"] =
        rawFg &&
        typeof rawFg === "object" &&
        (typeof rawFg.name === "string" || typeof rawFg.pid === "number")
          ? (rawFg as unknown as HcTerminal["foreground"])
          : null;
      this.terminals.set(addr, { ...existing, foreground: nextFg });
      this.revision++;
      const proj = this.cachedSnapshot();
      const pane = proj.panes.find((p) => p.terminal_id === addr);
      if (pane && pane.agent !== prevPane?.agent) {
        this.publishAgentTransition(pane, prevPane?.agent);
        this.publishAgentStatus(pane);
      }
      return;
    }

    if (kind === "title" && existing) {
      const title =
        typeof event.data?.title === "string" ? event.data.title : "";
      this.terminals.set(addr, { ...existing, title });
      this.revision++;
      const proj = this.cachedSnapshot();
      const pane = proj.panes.find((p) => p.terminal_id === addr);
      if (pane) {
        this.publish({
          event: "pane.title_changed",
          data: {
            type: "pane_title_changed",
            workspace_id: pane.workspace_id,
            tab_id: pane.tab_id,
            pane_id: pane.pane_id,
            title,
          },
        });
      }
      return;
    }

    if (kind === "labels" && existing) {
      const labels =
        event.data?.labels && typeof event.data.labels === "object"
          ? (event.data.labels as Record<string, string>)
          : existing.labels;
      const before = this.cachedSnapshot().panes.find(
        (p) => p.terminal_id === addr,
      );
      this.terminals.set(addr, { ...existing, labels });
      this.revision++;
      const pane = this.cachedSnapshot().panes.find(
        (p) => p.terminal_id === addr,
      );
      // Another client renamed the pane.
      if (before && pane && before.label !== pane.label) {
        this.publishPaneRenamed(pane);
      }
      return;
    }

    if (kind === "size" && existing) {
      const cols = asNumber(event.data?.cols) ?? existing.cols;
      const rows = asNumber(event.data?.rows) ?? existing.rows;
      this.terminals.set(addr, { ...existing, cols, rows });
    }
  }

  private async refreshSingleTerminal(address: string): Promise<void> {
    try {
      const term = (await this.client.call("terminal.get", {
        terminal: address,
      })) as HcTerminal;
      if (term?.address) {
        this.terminals.set(term.address, term);
      }
    } catch {
      // Terminal may already have exited.
    }
  }

  private publishPaneRenamed(pane: Pane): void {
    this.publish({
      event: "pane.renamed",
      data: {
        type: "pane_renamed",
        workspace_id: pane.workspace_id,
        tab_id: pane.tab_id,
        pane_id: pane.pane_id,
        label: pane.label ?? null,
        pane,
      },
    });
  }

  private emitTopologyDiff(
    prev: ProjectedTopology,
    next: ProjectedTopology,
  ): void {
    // First, so that nothing takes a moved pane for one that closed with the
    // tab or workspace it left.
    const before = new Map(prev.panes.map((p) => [p.pane_id, p]));
    for (const pane of next.panes) {
      const from = before.get(pane.pane_id);
      if (
        !from ||
        (from.tab_id === pane.tab_id && from.workspace_id === pane.workspace_id)
      )
        continue;
      this.publish({
        event: "pane.moved",
        data: {
          type: "pane_moved",
          previous_pane_id: from.pane_id,
          previous_workspace_id: from.workspace_id,
          previous_tab_id: from.tab_id,
          pane,
        },
      });
    }
    const prevWs = new Set(prev.workspaces.map((w) => w.workspace_id));
    const nextWs = new Set(next.workspaces.map((w) => w.workspace_id));
    for (const id of nextWs) {
      if (!prevWs.has(id)) {
        this.publish({
          event: "workspace.created",
          data: { type: "workspace_created", workspace_id: id },
        });
      }
    }
    for (const id of prevWs) {
      if (!nextWs.has(id)) {
        this.publish({
          event: "workspace.closed",
          data: { type: "workspace_closed", workspace_id: id },
        });
      }
    }
    const prevTabs = new Set(prev.tabs.map((t) => t.tab_id));
    const nextTabs = new Set(next.tabs.map((t) => t.tab_id));
    for (const t of next.tabs) {
      if (!prevTabs.has(t.tab_id)) {
        this.publish({
          event: "tab.created",
          data: {
            type: "tab_created",
            workspace_id: t.workspace_id,
            tab_id: t.tab_id,
          },
        });
      }
    }
    for (const t of prev.tabs) {
      if (!nextTabs.has(t.tab_id)) {
        this.publish({
          event: "tab.closed",
          data: {
            type: "tab_closed",
            workspace_id: t.workspace_id,
            tab_id: t.tab_id,
          },
        });
      }
    }
    // Another client (herdr-app, another bridge) may rename or reorder.
    const prevLabels = new Map(
      prev.workspaces.map((w) => [w.workspace_id, w.label]),
    );
    for (const w of next.workspaces) {
      const before = prevLabels.get(w.workspace_id);
      if (before !== undefined && before !== w.label) {
        this.publish({
          event: "workspace.renamed",
          data: {
            type: "workspace_renamed",
            workspace_id: w.workspace_id,
            label: w.label,
          },
        });
      }
    }
    const arranged = (
      list: ProjectedTopology["workspaces"],
      keep: Set<string>,
    ) =>
      JSON.stringify(
        list
          .filter((w) => keep.has(w.workspace_id))
          .map((w) => [w.workspace_id, w.group, w.parent]),
      );
    if (
      arranged(next.workspaces, prevWs) !== arranged(prev.workspaces, nextWs)
    ) {
      this.publishArrangement(next);
    }
    const prevTabLabels = new Map(prev.tabs.map((t) => [t.tab_id, t.label]));
    for (const t of next.tabs) {
      const before = prevTabLabels.get(t.tab_id);
      if (before !== undefined && before !== t.label) {
        this.publish({
          event: "tab.renamed",
          data: {
            type: "tab_renamed",
            workspace_id: t.workspace_id,
            tab_id: t.tab_id,
            label: t.label,
          },
        });
      }
    }
    this.publish({
      event: "layout.updated",
      data: { type: "layout_updated" },
    });
  }

  /**
   * Dispatch a Thyra RPC method onto `herdr-core`.
   */
  async call(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 10_000,
    display?: HcDisplayFacts,
  ): Promise<any> {
    if (
      [
        "pane.send_input",
        "pane.send_text",
        "pane.send_key",
        "pane.send_keys",
        "pane.paste",
      ].includes(method) &&
      typeof params.pane_id === "string"
    ) {
      this.emit("pane-input", params.pane_id);
    }

    switch (method) {
      case "ping":
        return await this.ping(timeoutMs);

      case "workspace.list": {
        const proj = await this.snapshot();
        return { type: "workspace_list", workspaces: proj.workspaces };
      }

      case "workspace.get": {
        const workspaceId = asString(params.workspace_id);
        const proj = await this.snapshot();
        const workspace = workspaceId
          ? proj.workspaces.find((w) => w.workspace_id === workspaceId)
          : (proj.workspaces.find((w) => w.focused) ?? proj.workspaces[0]);
        if (!workspace) {
          throw new Error(`workspace not found: ${workspaceId ?? ""}`);
        }
        return { type: "workspace_info", workspace };
      }

      case "workspace.create":
        return await this.createWorkspace(params, timeoutMs, display);

      case "workspace.focus": {
        const workspaceId = asString(params.workspace_id);
        const tabId = asString(params.tab_id);
        if (!workspaceId) throw new Error("workspace_id required");
        const proj = await this.snapshot();
        if (!proj.workspaces.some((w) => w.workspace_id === workspaceId)) {
          throw new Error(`workspace not found: ${workspaceId}`);
        }
        this.focus.workspaceId = workspaceId;
        if (tabId) this.focus.tabByWorkspace.set(workspaceId, tabId);
        this.publish({
          event: "workspace.focused",
          data: {
            type: "workspace_focused",
            workspace_id: workspaceId,
            ...(tabId ? { tab_id: tabId } : {}),
          },
        });
        return herdrOk();
      }

      case "workspace.rename": {
        const workspaceId = asString(params.workspace_id);
        const label = asString(params.label);
        if (!workspaceId || !label) {
          throw new Error("workspace_id and label required");
        }
        await this.mutateDoc((doc) => {
          const space = doc.spaces.find((s) => s.id === workspaceId);
          if (!space) throw new Error(`workspace not found: ${workspaceId}`);
          space.name = label;
          return { doc, result: undefined };
        });
        const proj = await this.snapshot(true);
        const workspace = proj.workspaces.find(
          (w) => w.workspace_id === workspaceId,
        );
        this.publish({
          event: "workspace.renamed",
          data: {
            type: "workspace_renamed",
            workspace_id: workspaceId,
            label: workspace?.label ?? label,
          },
        });
        return { type: "workspace_info", workspace };
      }

      case "workspace.arrange": {
        await this.arrangeWorkspaces(params);
        return herdrOk();
      }

      case "workspace.close":
        return await this.closeWorkspace(params, timeoutMs);

      case "tab.list": {
        const workspaceId = asString(params.workspace_id);
        const proj = await this.snapshot();
        const tabs = workspaceId
          ? proj.tabs.filter((t) => t.workspace_id === workspaceId)
          : proj.tabs;
        return { type: "tab_list", tabs };
      }

      case "tab.create":
        return await this.createTab(params, timeoutMs, display);

      case "tab.focus": {
        const tabId = asString(params.tab_id);
        if (!tabId) throw new Error("tab_id required");
        const proj = await this.snapshot();
        const tab = proj.tabs.find((t) => t.tab_id === tabId);
        if (!tab) throw new Error(`tab not found: ${tabId}`);
        this.focus.workspaceId = tab.workspace_id;
        this.focus.tabByWorkspace.set(tab.workspace_id, tabId);
        this.publish({
          event: "tab.focused",
          data: {
            type: "tab_focused",
            workspace_id: tab.workspace_id,
            tab_id: tabId,
          },
        });
        return herdrOk();
      }

      case "tab.rename": {
        const tabId = asString(params.tab_id);
        const label = asString(params.label);
        if (!tabId || !label) throw new Error("tab_id and label required");
        await this.mutateDoc((doc) => {
          for (const space of doc.spaces) {
            const tab = space.tabs.find((t) => t.id === tabId);
            if (tab) {
              tab.name = label;
              return { doc, result: undefined };
            }
          }
          throw new Error(`tab not found: ${tabId}`);
        });
        const proj = await this.snapshot(true);
        const tab = proj.tabs.find((t) => t.tab_id === tabId);
        if (tab) {
          this.publish({
            event: "tab.renamed",
            data: {
              type: "tab_renamed",
              workspace_id: tab.workspace_id,
              tab_id: tabId,
              label: tab.label,
            },
          });
        }
        return { type: "tab_info", tab };
      }

      case "tab.close":
        return await this.closeTab(params, timeoutMs);

      case "pane.list": {
        const workspaceId = asString(params.workspace_id);
        const proj = await this.snapshot();
        const panes = workspaceId
          ? proj.panes.filter((p) => p.workspace_id === workspaceId)
          : proj.panes;
        return {
          type: "pane_list",
          panes: panes.map((pane) => {
            const seq = this.paneStateChangeSeq.get(pane.pane_id);
            return seq !== undefined
              ? { ...pane, state_change_seq: seq }
              : pane;
          }),
        };
      }

      case "pane.get": {
        const paneId = asString(params.pane_id);
        const proj = await this.snapshot();
        const pane = paneId
          ? proj.panes.find(
              (p) => p.pane_id === paneId || p.terminal_id === paneId,
            )
          : (proj.panes.find((p) => p.focused) ?? proj.panes[0]);
        if (!pane)
          throw new Error(`pane_not_found: pane not found: ${paneId ?? ""}`);
        return { type: "pane_info", pane };
      }

      case "pane.layout":
        return await this.getPaneLayout(params);

      case "pane.focus": {
        const paneId = asString(params.pane_id);
        if (!paneId) throw new Error("pane_id required");
        const proj = await this.snapshot();
        const pane = proj.panes.find(
          (p) => p.pane_id === paneId || p.terminal_id === paneId,
        );
        if (!pane) throw new Error(`pane_not_found: pane not found: ${paneId}`);
        this.focus.workspaceId = pane.workspace_id;
        this.focus.tabByWorkspace.set(pane.workspace_id, pane.tab_id);
        this.focus.paneByTab.set(pane.tab_id, pane.pane_id);
        this.publish({
          event: "pane.focused",
          data: {
            type: "pane_focused",
            workspace_id: pane.workspace_id,
            tab_id: pane.tab_id,
            pane_id: pane.pane_id,
          },
        });
        return herdrOk();
      }

      case "pane.focus_direction": {
        const direction = asString(params.direction);
        if (!direction) throw new Error("direction required");
        const { layout } = await this.getPaneLayout(params);
        const sourceId = asString(params.pane_id) ?? layout.focused_pane_id;
        const neighbor = findDirectionalNeighbor(layout, sourceId, direction);
        if (!neighbor) {
          return {
            type: "pane_focus_direction",
            focus: {
              changed: false,
              reason: "no_neighbor",
              layout,
              source_pane_id: sourceId,
              focused_pane_id: layout.focused_pane_id,
            },
          };
        }
        this.focus.paneByTab.set(layout.tab_id, neighbor);
        this.publish({
          event: "pane.focused",
          data: {
            type: "pane_focused",
            workspace_id: layout.workspace_id,
            tab_id: layout.tab_id,
            pane_id: neighbor,
          },
        });
        const moved = await this.getPaneLayout({ pane_id: neighbor });
        return {
          type: "pane_focus_direction",
          focus: {
            changed: neighbor !== layout.focused_pane_id,
            layout: moved.layout,
            source_pane_id: sourceId,
            focused_pane_id: neighbor,
          },
        };
      }

      case "pane.split":
        return await this.splitPane(params, timeoutMs, display);

      case "pane.close":
        return await this.closePane(params, timeoutMs);

      case "pane.rename": {
        const paneId = asString(params.pane_id);
        if (!paneId) throw new Error("pane_id required");
        const terminalId = await this.resolveTerminalId(paneId);
        const label =
          typeof params.label === "string" ? params.label.trim() : "";
        await this.client.call(
          "terminal.label",
          { terminal: terminalId, labels: { "herdr.label": label } },
          timeoutMs,
        );
        const proj = await this.snapshot(true);
        const pane = proj.panes.find(
          (p) => p.pane_id === paneId || p.terminal_id === paneId,
        );
        if (pane) this.publishPaneRenamed(pane);
        return { type: "pane_info", pane };
      }

      case "pane.resize":
        return await this.resizePane(params);

      case "pane.zoom": {
        const { layout } = await this.getPaneLayout(params);
        const target =
          layout.panes.find((p) => p.pane_id === asString(params.pane_id))
            ?.pane_id ?? layout.focused_pane_id;
        const mode = asString(params.mode) ?? "toggle";
        if (mode !== "toggle" && mode !== "on" && mode !== "off") {
          throw new Error(`invalid zoom mode: ${mode}`);
        }
        const current = this.focus.zoomedByTab.get(layout.tab_id) ?? null;
        const zoom =
          mode === "on" ? true : mode === "off" ? false : current !== target;
        const next = zoom ? target : null;
        if (next) this.focus.zoomedByTab.set(layout.tab_id, next);
        else this.focus.zoomedByTab.delete(layout.tab_id);
        // Zooming a pane also focuses it, as Herdr does.
        if (zoom) this.focus.paneByTab.set(layout.tab_id, target);
        const updated = await this.getPaneLayout({ pane_id: target });
        const zoomChanged = current !== next;
        const focusChanged =
          updated.layout.focused_pane_id !== layout.focused_pane_id;
        if (focusChanged) {
          this.publish({
            event: "pane.focused",
            data: {
              type: "pane_focused",
              workspace_id: layout.workspace_id,
              tab_id: layout.tab_id,
              pane_id: updated.layout.focused_pane_id,
            },
          });
        }
        if (zoomChanged) {
          this.publish({
            event: "layout.updated",
            data: {
              type: "layout_updated",
              workspace_id: layout.workspace_id,
              tab_id: layout.tab_id,
            },
          });
        }
        return {
          type: "pane_zoom",
          zoom: {
            changed: zoomChanged || focusChanged,
            layout: updated.layout,
            pane_id: target,
            focused_pane_id: updated.layout.focused_pane_id,
            zoomed: updated.layout.zoomed,
            zoom_changed: zoomChanged,
            focus_changed: focusChanged,
          },
        };
      }

      case "pane.swap": {
        const paneId =
          asString(params.source_pane_id) ?? asString(params.pane_id);
        const targetPaneId =
          asString(params.target_pane_id) ?? asString(params.other_pane_id);
        if (!paneId || !targetPaneId) {
          throw new Error("source_pane_id and target_pane_id required");
        }
        const swapped = await this.mutateDoc<string | null>((doc) => {
          for (const space of doc.spaces) {
            for (const tab of space.tabs) {
              const res = swapPanesInTree(tab.root, paneId, targetPaneId);
              if (res.swapped) {
                tab.root = res.root;
                return { doc, result: tab.id };
              }
            }
          }
          return { doc, result: null, changed: false };
        });
        const { layout } = await this.getPaneLayout({ pane_id: paneId });
        if (swapped) {
          this.publish({
            event: "layout.updated",
            data: {
              type: "layout_updated",
              workspace_id: layout.workspace_id,
              tab_id: swapped,
            },
          });
        }
        return {
          type: "pane_swap",
          swap: {
            changed: swapped !== null,
            ...(swapped ? {} : { reason: "not_swappable" }),
            layout,
            source_pane_id: paneId,
            target_pane_id: targetPaneId,
            focused_pane_id: layout.focused_pane_id,
          },
        };
      }

      case "pane.move":
        return await this.movePane(params);

      case "pane.send_input":
        return await this.sendPaneInput(params, timeoutMs);

      case "pane.send_text":
        return await this.sendPaneInput(
          {
            pane_id: params.pane_id,
            text: params.text,
            keys: [],
            literal: true,
          },
          timeoutMs,
        );

      case "pane.paste":
        return await this.sendPaneInput(
          {
            pane_id: params.pane_id,
            text: params.text,
            keys:
              params.submit === true || params.enter === true ? ["Enter"] : [],
          },
          timeoutMs,
        );

      case "pane.send_key": {
        const paneId = asString(params.pane_id);
        const key = asString(params.key);
        if (!paneId || !key) throw new Error("pane_id and key required");
        const terminalId = await this.resolveTerminalId(paneId);
        await this.runSerializedTerminalInput(terminalId, async () => {
          await this.client.call(
            "terminal.keys",
            { terminal: terminalId, keys: [normalizeHcKey(key)] },
            timeoutMs,
          );
        });
        return herdrOk();
      }

      case "pane.send_keys": {
        const paneId = asString(params.pane_id);
        const keys = Array.isArray(params.keys)
          ? params.keys.filter((k): k is string => typeof k === "string")
          : [];
        if (!paneId || keys.length === 0) {
          throw new Error("pane_id and keys required");
        }
        const terminalId = await this.resolveTerminalId(paneId);
        await this.runSerializedTerminalInput(terminalId, async () => {
          await this.client.call(
            "terminal.keys",
            { terminal: terminalId, keys: keys.map(normalizeHcKey) },
            timeoutMs,
          );
        });
        return herdrOk();
      }

      case "pane.read": {
        const paneId = asString(params.pane_id);
        if (!paneId) throw new Error("pane_id required");
        const terminalId = await this.resolveTerminalId(paneId);
        const lines = Math.max(0, Math.floor(asNumber(params.lines) ?? 0));
        // Full-screen history stitching holds the core input gate; serialize
        // invasive reads with input transactions and arm the stitch guard if
        // the local RPC times out while core restoration may still be running.
        const readTimeout = lines > 0 ? Math.max(timeoutMs, 30_000) : timeoutMs;
        const read = await this.runSerializedTerminalInput(
          terminalId,
          async () => {
            if (lines > 0) this.beginStitch(terminalId);
            let ok = false;
            try {
              const res = (await this.client.call(
                "terminal.read",
                { terminal: terminalId, lines },
                readTimeout,
              )) as HcReadResult;
              ok = true;
              return res;
            } finally {
              if (lines > 0) this.endStitch(terminalId, ok);
            }
          },
        );
        return {
          type: "pane_read",
          read: {
            text: read?.text ?? "",
            truncated: read?.complete === false,
          },
          text: read?.text ?? "",
          truncated: read?.complete === false,
        };
      }

      case "pane.wait_for_output": {
        const paneId = asString(params.pane_id);
        if (!paneId) throw new Error("pane_id required");
        const terminalId = await this.resolveTerminalId(paneId);
        const timeoutSec = Math.max(
          0.1,
          (asNumber(params.timeout_ms) ?? 5_000) / 1000,
        );
        const result = await this.client.call(
          "terminal.wait",
          { terminal: terminalId, timeout: timeoutSec },
          Math.max(timeoutMs, Math.ceil(timeoutSec * 1000) + 2_000),
        );
        return { ok: true, ...result };
      }

      case "pane.process_info": {
        const paneId = asString(params.pane_id);
        if (!paneId) throw new Error("pane_id required");
        const terminalId = await this.resolveTerminalId(paneId);
        const term = (await this.client.call(
          "terminal.get",
          { terminal: terminalId },
          timeoutMs,
        )) as HcTerminal;
        this.terminals.set(term.address, term);
        const fg = term.foreground;
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: paneId,
            shell_pid: term.pid ?? undefined,
            foreground_process_group_id: fg?.pid ?? term.pid ?? undefined,
            foreground_processes: fg
              ? [{ pid: fg.pid, name: fg.name, argv: fg.argv, cwd: fg.cwd }]
              : [],
          },
        };
      }

      case "pane.scroll":
        return herdrOk();

      case "pane.notification_action": {
        const paneId = asString(params.pane_id);
        const key = asString(params.key);
        if (!paneId || !key) throw new Error("pane_id and key required");
        const terminalId = await this.resolveTerminalId(paneId);
        await this.runSerializedTerminalInput(terminalId, async () => {
          await this.client.call(
            "terminal.keys",
            { terminal: terminalId, keys: [normalizeHcKey(key)] },
            timeoutMs,
          );
        });
        return herdrOk();
      }

      case "agent.list": {
        const proj = await this.snapshot();
        const agents: AgentInfo[] = proj.panes
          .filter((p) => Boolean(p.agent))
          .map((p) => ({
            ...p,
            name: p.agent,
            ...(this.paneStateChangeSeq.has(p.pane_id)
              ? { state_change_seq: this.paneStateChangeSeq.get(p.pane_id) }
              : {}),
          }));
        return { type: "agent_list", agents };
      }

      case "worktree.list":
        return await this.listWorktrees(params, timeoutMs);

      case "worktree.create":
        return await this.createWorktree(params, timeoutMs, display);

      case "worktree.open":
        return await this.openWorktree(params, timeoutMs, display);

      case "worktree.remove":
        return await this.removeWorktree(params, timeoutMs);

      case "session.appearance":
        // herdr-core has no session-wide appearance; clients follow the OS.
        return { appearance: null, backend: "herdr-core" };

      case "integration.list":
        return { integrations: [] };

      case "plugin.action.invoke":
        throw new Error("plugins are not used by herdr-core");

      default:
        // Forward raw `hc` methods directly when explicitly invoked.
        return await this.client.call(
          method,
          { ...this.onParam, ...params },
          timeoutMs,
        );
    }
  }

  async resolveTerminalId(paneId: string): Promise<string> {
    if (this.terminals.has(paneId)) return paneId;
    const proj = await this.snapshot();
    const mapped = proj.paneTerminalMap.get(paneId);
    if (mapped) return mapped;
    const byTerminal = proj.panes.find((p) => p.terminal_id === paneId);
    if (byTerminal) return byTerminal.terminal_id;
    // Allow direct `tN` / `machine/tN` terminal addresses.
    const qualified = qualifyAddress(paneId, this.machine);
    if (this.terminals.has(qualified)) return qualified;
    throw new Error(`pane_not_found: pane not found: ${paneId}`);
  }

  private async spawnTerminal(
    params: Record<string, unknown>,
    labels: Record<string, string>,
    timeoutMs: number,
    display?: HcDisplayFacts,
  ): Promise<HcTerminal> {
    const cwd = asString(params.cwd);
    const command = asString(params.command);
    const argv = Array.isArray(params.argv)
      ? params.argv.filter((a): a is string => typeof a === "string")
      : undefined;
    const portalPrep = this.appearancePortal?.prepareLaunch(
      display?.appearance === "light" ? "light" : "dark",
    );
    const mergedLabels = portalPrep
      ? { ...labels, ...portalPrep.labels }
      : labels;
    const runParams: Record<string, unknown> = {
      ...this.onParam,
      keep: true,
      labels: mergedLabels,
    };
    if (cwd) runParams.cwd = cwd;
    if (argv && argv.length > 0) runParams.argv = argv;
    else if (command) runParams.line = command;
    const run = (args: Record<string, unknown>) =>
      this.client.call<HcTerminal>("terminal.run", args, timeoutMs);
    const withExtras: Record<string, unknown> = {
      ...runParams,
      ...(display ? { display } : {}),
      ...(portalPrep ? { env: portalPrep.env } : {}),
    };
    // Older cores generally ignore unknown fields. Retry only an explicit
    // parameter rejection, never an ambiguous timeout after a possible spawn.
    let created: HcTerminal;
    try {
      created =
        display || portalPrep
          ? await run(withExtras).catch((error) => {
              if (
                error instanceof HcRpcError &&
                error.code === -32602 &&
                /(display|env)/i.test(error.message)
              )
                return run(runParams);
              throw error;
            })
          : await run(runParams);
    } catch (error) {
      if (portalPrep) this.appearancePortal?.discardToken(portalPrep.token);
      throw error;
    }
    if (created?.address) {
      this.terminals.set(created.address, created);
      if (portalPrep) {
        this.appearancePortal?.bindTerminal(created.address, portalPrep.token);
      }
    } else if (portalPrep) {
      this.appearancePortal?.discardToken(portalPrep.token);
    }
    return created;
  }

  private async createWorkspace(
    params: Record<string, unknown>,
    timeoutMs: number,
    display?: HcDisplayFacts,
  ): Promise<{
    type: "workspace_created";
    workspace: Workspace;
    tab: Tab;
    root_pane: Pane;
  }> {
    const spaceId = shortId("s");
    const tabId = shortId("tab");
    const paneId = shortId("p");
    const cwd = asString(params.cwd) ?? "";
    const label =
      asString(params.label) ?? (cwd ? basename(cwd) || cwd : "Workspace");
    const tabLabel = asString(params.tab_label) ?? "main";
    const group = workspaceGroupPath(params.group);

    const created = await this.spawnTerminal(
      params,
      { "herdr.space": spaceId, "herdr.tab": tabId },
      timeoutMs,
      display,
    );
    const localTid = localAddress(created.address, this.machine);

    const space: HerdrAppSpace = {
      id: spaceId,
      name: label,
      folder: cwd || created.cwd || "",
      ...(group ? { group } : {}),
      tabs: [
        {
          id: tabId,
          name: tabLabel,
          root: createTerminalBlock(paneId, localTid),
        },
      ],
    };

    await this.mutateDoc((doc) => {
      doc.spaces.push(space);
      return { doc, result: undefined };
    });

    this.focus.workspaceId = spaceId;
    this.focus.tabByWorkspace.set(spaceId, tabId);
    this.focus.paneByTab.set(tabId, paneId);

    const proj = await this.snapshot(true);
    const workspace = proj.workspaces.find((w) => w.workspace_id === spaceId)!;
    const tab = proj.tabs.find((t) => t.tab_id === tabId)!;
    const root_pane = proj.panes.find((p) => p.pane_id === paneId)!;

    this.publish({
      event: "workspace.created",
      data: { type: "workspace_created", workspace_id: spaceId, workspace },
    });
    return { type: "workspace_created", workspace, tab, root_pane };
  }

  private publishArrangement({ workspaces }: ProjectedTopology): void {
    this.publish({
      event: "workspace.reordered",
      data: {
        type: "workspace_reordered",
        workspace_ids: workspaces.map((w) => w.workspace_id),
        workspaces,
      },
    });
  }

  /** herdr-app keeps the `group` it does not read when it writes a space. */
  private async arrangeWorkspaces(
    params: Record<string, unknown>,
  ): Promise<void> {
    const groups = new Map<string, string>();
    const nested = new Map<string, string>();
    for (const item of Array.isArray(params.workspaces)
      ? params.workspaces
      : []) {
      const id = asString(item?.workspace_id);
      if (!id || typeof item.group !== "string")
        throw new Error("workspace_id and group required");
      groups.set(id, workspaceGroupPath(item.group));
      if (typeof item.parent === "string") nested.set(id, item.parent);
    }
    const before = params.before_workspace_id;
    await this.mutateDoc((doc) => {
      const byId = new Map(doc.spaces.map((space) => [space.id, space]));
      const listed = [...groups].map(([id, group]) => {
        const space = byId.get(id);
        if (!space) throw new Error(`workspace not found: ${id}`);
        if (group) space.group = group;
        else delete space.group;
        const parent = nested.get(id);
        if (parent) {
          if (!byId.has(parent))
            throw new Error(`workspace not found: ${parent}`);
          space.parent = parent;
        } else if (parent === "") delete space.parent;
        return space;
      });
      const parents = workspaceParents(doc.spaces);
      for (const [id, parent] of nested)
        if (parent && parents.get(id) !== parent)
          throw new Error("a workspace cannot be inside itself");
      // An older client files a nested workspace by its folder alone.
      for (const space of listed) {
        const parent = parents.get(space.id);
        if (
          parent &&
          !nested.has(space.id) &&
          workspaceGroupPath(byId.get(parent)!.group) !== groups.get(space.id)
        ) {
          delete space.parent;
          parents.delete(space.id);
        }
      }
      // Whatever is nested is filed where the outermost workspace is.
      for (const id of parents.keys()) {
        const space = byId.get(id)!;
        const { group } = byId.get(outermostWorkspace(parents, id))!;
        if (group) space.group = group;
        else delete space.group;
      }
      if (before !== undefined) {
        const rest = doc.spaces.filter((space) => !groups.has(space.id));
        const at = rest.findIndex((space) => space.id === before);
        // The unplaced terminals' workspace is always last and not in the doc.
        if (at < 0 && before !== null && before !== STANDALONE_SPACE_ID)
          throw new Error(`workspace not found: ${String(before)}`);
        rest.splice(at < 0 ? rest.length : at, 0, ...listed);
        doc.spaces = rest;
      }
      return { doc, result: undefined, changed: listed.length > 0 };
    });
    this.publishArrangement(await this.snapshot(true));
  }

  private async closeWorkspace(
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<HerdrOk> {
    const workspaceId = asString(params.workspace_id);
    if (!workspaceId) throw new Error("workspace_id required");

    if (workspaceId === STANDALONE_SPACE_ID) {
      const proj = await this.snapshot();
      const panes = proj.panes.filter(
        (p) => p.workspace_id === STANDALONE_SPACE_ID,
      );
      await Promise.all(
        panes.map((p) => this.killAndRemoveTerminal(p.terminal_id, timeoutMs)),
      );
      this.publish({
        event: "workspace.closed",
        data: { type: "workspace_closed", workspace_id: workspaceId },
      });
      return herdrOk();
    }

    const terminalIds = await this.mutateDoc<string[]>((doc) => {
      const idx = doc.spaces.findIndex((s) => s.id === workspaceId);
      if (idx === -1) throw new Error(`workspace not found: ${workspaceId}`);
      const [removed] = doc.spaces.splice(idx, 1);
      const tids: string[] = [];
      for (const tab of removed!.tabs) {
        for (const block of collectTerminalBlocks(tab.root)) {
          tids.push(qualifyAddress(block.terminalId, this.machine));
        }
      }
      return { doc, result: tids };
    });

    await Promise.all(
      terminalIds.map((tid) => this.killAndRemoveTerminal(tid, timeoutMs)),
    );

    if (this.focus.workspaceId === workspaceId) {
      this.focus.workspaceId = null;
    }
    this.focus.tabByWorkspace.delete(workspaceId);
    this.publish({
      event: "workspace.closed",
      data: { type: "workspace_closed", workspace_id: workspaceId },
    });
    return herdrOk();
  }

  private async createTab(
    params: Record<string, unknown>,
    timeoutMs: number,
    display?: HcDisplayFacts,
  ): Promise<{ type: "tab_created"; tab: Tab; root_pane: Pane }> {
    const projBefore = await this.snapshot();
    const workspaceId =
      asString(params.workspace_id) ??
      projBefore.workspaces.find((w) => w.focused)?.workspace_id ??
      projBefore.workspaces[0]?.workspace_id;
    if (!workspaceId || workspaceId === STANDALONE_SPACE_ID) {
      const created = await this.createWorkspace(params, timeoutMs, display);
      return {
        type: "tab_created",
        tab: created.tab,
        root_pane: created.root_pane,
      };
    }

    const spaceBefore = this.docCache.doc.spaces.find(
      (s) => s.id === workspaceId,
    );
    const tabId = shortId("tab");
    const paneId = shortId("p");
    const cwd = asString(params.cwd) ?? (spaceBefore?.folder || undefined);
    const label =
      asString(params.label) ?? `Tab ${(spaceBefore?.tabs.length ?? 0) + 1}`;

    const created = await this.spawnTerminal(
      { ...params, ...(cwd ? { cwd } : {}) },
      { "herdr.space": workspaceId, "herdr.tab": tabId },
      timeoutMs,
      display,
    );
    const localTid = localAddress(created.address, this.machine);

    const newTab: HerdrAppTab = {
      id: tabId,
      name: label,
      root: createTerminalBlock(paneId, localTid),
    };

    await this.mutateDoc((doc) => {
      const space = doc.spaces.find((s) => s.id === workspaceId);
      if (!space) throw new Error(`workspace not found: ${workspaceId}`);
      space.tabs.push(newTab);
      return { doc, result: undefined };
    });

    this.focus.workspaceId = workspaceId;
    this.focus.tabByWorkspace.set(workspaceId, tabId);
    this.focus.paneByTab.set(tabId, paneId);

    const proj = await this.snapshot(true);
    const tab = proj.tabs.find((t) => t.tab_id === tabId)!;
    const root_pane = proj.panes.find((p) => p.pane_id === paneId)!;

    this.publish({
      event: "tab.created",
      data: {
        type: "tab_created",
        workspace_id: workspaceId,
        tab_id: tabId,
        tab,
      },
    });
    return { type: "tab_created", tab, root_pane };
  }

  private async closeTab(
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<HerdrOk> {
    const tabId = asString(params.tab_id);
    if (!tabId) throw new Error("tab_id required");

    const { workspaceId, terminalIds, workspaceClosed } = await this.mutateDoc<{
      workspaceId: string;
      terminalIds: string[];
      workspaceClosed: boolean;
    }>((doc) => {
      for (let sIdx = 0; sIdx < doc.spaces.length; sIdx++) {
        const space = doc.spaces[sIdx]!;
        const tIdx = space.tabs.findIndex((t) => t.id === tabId);
        if (tIdx === -1) continue;
        const [removedTab] = space.tabs.splice(tIdx, 1);
        const tids = collectTerminalBlocks(removedTab!.root).map((block) =>
          qualifyAddress(block.terminalId, this.machine),
        );
        let workspaceClosed = false;
        if (space.tabs.length === 0) {
          doc.spaces.splice(sIdx, 1);
          workspaceClosed = true;
        }
        return {
          doc,
          result: {
            workspaceId: space.id,
            terminalIds: tids,
            workspaceClosed,
          },
        };
      }
      throw new Error(`tab not found: ${tabId}`);
    });

    await Promise.all(
      terminalIds.map((tid) => this.killAndRemoveTerminal(tid, timeoutMs)),
    );

    this.focus.paneByTab.delete(tabId);
    this.focus.zoomedByTab.delete(tabId);
    this.publish({
      event: "tab.closed",
      data: { type: "tab_closed", workspace_id: workspaceId, tab_id: tabId },
    });
    if (workspaceClosed) {
      this.publish({
        event: "workspace.closed",
        data: { type: "workspace_closed", workspace_id: workspaceId },
      });
    }
    return herdrOk();
  }

  private async getPaneLayout(
    params: Record<string, unknown>,
  ): Promise<{ type: "pane_layout"; layout: PaneLayout }> {
    const proj = await this.snapshot();
    const requestedPaneId = asString(params.pane_id);
    const pane = requestedPaneId
      ? proj.panes.find(
          (p) =>
            p.pane_id === requestedPaneId || p.terminal_id === requestedPaneId,
        )
      : (proj.panes.find((p) => p.focused) ?? proj.panes[0]);
    if (!pane) {
      throw new Error(
        `pane_not_found: pane not found: ${requestedPaneId ?? ""}`,
      );
    }
    const layout = this.layoutForTab(proj, pane.tab_id, pane.pane_id);
    if (!layout) {
      throw new Error(`layout unavailable for tab: ${pane.tab_id}`);
    }
    return { type: "pane_layout", layout };
  }

  private async splitPane(
    params: Record<string, unknown>,
    timeoutMs: number,
    display?: HcDisplayFacts,
  ): Promise<{ type: "pane_info"; pane: Pane }> {
    const projBefore = await this.snapshot();
    const targetId =
      asString(params.target_pane_id) ??
      asString(params.pane_id) ??
      projBefore.panes.find((p) => p.focused)?.pane_id;
    const target = projBefore.panes.find(
      (p) => p.pane_id === targetId || p.terminal_id === targetId,
    );
    if (!target) {
      throw new Error(`pane_not_found: pane not found: ${targetId ?? ""}`);
    }

    const direction = asString(params.direction) ?? "right";
    const ratio = asNumber(params.ratio);
    const newPaneId = shortId("p");
    const containerId = shortId("c");
    const cwd = asString(params.cwd) ?? target.foreground_cwd ?? target.cwd;

    const created = await this.spawnTerminal(
      { ...params, ...(cwd ? { cwd } : {}) },
      { "herdr.space": target.workspace_id, "herdr.tab": target.tab_id },
      timeoutMs,
      display,
    );
    const localTid = localAddress(created.address, this.machine);

    await this.mutateDoc((doc) => {
      if (target.workspace_id === STANDALONE_SPACE_ID) {
        const spaceId = shortId("s");
        const tabId = shortId("tab");
        const baseNode = createTerminalBlock(
          target.pane_id,
          localAddress(target.terminal_id, this.machine),
        );
        const split = splitNodeInTree({
          root: baseNode,
          targetPaneId: target.pane_id,
          direction,
          newPaneId,
          newTerminalId: localTid,
          containerId,
          ratio,
        });
        doc.spaces.push({
          id: spaceId,
          name: basename(cwd ?? "") || "Workspace",
          folder: cwd ?? "",
          tabs: [{ id: tabId, name: "main", root: split.root }],
        });
        return { doc, result: undefined };
      }

      for (const space of doc.spaces) {
        for (const tab of space.tabs) {
          if (tab.id !== target.tab_id) continue;
          const res = splitNodeInTree({
            root: tab.root,
            targetPaneId: target.pane_id,
            direction,
            newPaneId,
            newTerminalId: localTid,
            containerId,
            ratio,
          });
          if (!res.inserted) {
            throw new Error(
              `pane_not_found: pane not found: ${target.pane_id}`,
            );
          }
          tab.root = res.root;
          return { doc, result: undefined };
        }
      }
      throw new Error(`tab not found: ${target.tab_id}`);
    });

    const proj = await this.snapshot(true);
    const pane = proj.panes.find((p) => p.pane_id === newPaneId)!;
    this.focus.paneByTab.set(pane.tab_id, pane.pane_id);
    this.focus.zoomedByTab.delete(pane.tab_id);

    this.publish({
      event: "pane.created",
      data: {
        type: "pane_created",
        workspace_id: pane.workspace_id,
        tab_id: pane.tab_id,
        pane_id: pane.pane_id,
        pane,
      },
    });
    this.publish({
      event: "layout.updated",
      data: {
        type: "layout_updated",
        workspace_id: pane.workspace_id,
        tab_id: pane.tab_id,
      },
    });
    return { type: "pane_info", pane };
  }

  private async closePane(
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<HerdrOk> {
    const paneId = asString(params.pane_id);
    if (!paneId) throw new Error("pane_id required");
    const proj = await this.snapshot();
    const pane = proj.panes.find(
      (p) => p.pane_id === paneId || p.terminal_id === paneId,
    );
    if (!pane) throw new Error(`pane_not_found: pane not found: ${paneId}`);

    let tabClosed = false;
    let workspaceClosed = false;

    if (pane.workspace_id !== STANDALONE_SPACE_ID) {
      await this.mutateDoc((doc) => {
        for (let sIdx = 0; sIdx < doc.spaces.length; sIdx++) {
          const space = doc.spaces[sIdx]!;
          for (let tIdx = 0; tIdx < space.tabs.length; tIdx++) {
            const tab = space.tabs[tIdx]!;
            const res = removeNodeFromTree(tab.root, pane.pane_id);
            if (!res.removed) continue;
            if (res.root) {
              tab.root = res.root;
            } else {
              space.tabs.splice(tIdx, 1);
              tabClosed = true;
              if (space.tabs.length === 0) {
                doc.spaces.splice(sIdx, 1);
                workspaceClosed = true;
              }
            }
            return { doc, result: undefined };
          }
        }
        return { doc, result: undefined, changed: false };
      });
    }

    await this.killAndRemoveTerminal(pane.terminal_id, timeoutMs);

    this.publish({
      event: "pane.closed",
      data: {
        type: "pane_closed",
        workspace_id: pane.workspace_id,
        tab_id: pane.tab_id,
        pane_id: pane.pane_id,
        terminal_id: pane.terminal_id,
      },
    });
    if (tabClosed) {
      this.publish({
        event: "tab.closed",
        data: {
          type: "tab_closed",
          workspace_id: pane.workspace_id,
          tab_id: pane.tab_id,
        },
      });
    }
    if (workspaceClosed) {
      this.publish({
        event: "workspace.closed",
        data: { type: "workspace_closed", workspace_id: pane.workspace_id },
      });
    } else {
      this.publish({
        event: "layout.updated",
        data: {
          type: "layout_updated",
          workspace_id: pane.workspace_id,
          tab_id: pane.tab_id,
        },
      });
    }
    return herdrOk();
  }

  private schedulePrune(pane: {
    pane_id: string;
    workspace_id: string;
    tab_id: string;
  }): void {
    if (pane.workspace_id === STANDALONE_SPACE_ID || this.disposed) return;
    clearTimeout(this.pendingPrunes.get(pane.pane_id));
    const timer = setTimeout(() => {
      this.pendingPrunes.delete(pane.pane_id);
      if (this.disposed) return;
      void this.pruneExitedPane(pane).catch(() => undefined);
    }, this.prunePaneDelayMs);
    timer.unref?.();
    this.pendingPrunes.set(pane.pane_id, timer);
  }

  private async pruneExitedPane(pane: {
    pane_id: string;
    workspace_id: string;
    tab_id: string;
  }): Promise<void> {
    if (pane.workspace_id === STANDALONE_SPACE_ID) return;
    let removed = false;
    let tabClosed = false;
    let workspaceClosed = false;
    await this.mutateDoc((doc) => {
      for (let sIdx = 0; sIdx < doc.spaces.length; sIdx++) {
        const space = doc.spaces[sIdx]!;
        for (let tIdx = 0; tIdx < space.tabs.length; tIdx++) {
          const tab = space.tabs[tIdx]!;
          const res = removeNodeFromTree(tab.root, pane.pane_id);
          if (!res.removed) continue;
          removed = true;
          if (res.root) {
            tab.root = res.root;
          } else {
            space.tabs.splice(tIdx, 1);
            tabClosed = true;
            if (space.tabs.length === 0) {
              doc.spaces.splice(sIdx, 1);
              workspaceClosed = true;
            }
          }
          return { doc, result: undefined };
        }
      }
      return { doc, result: undefined, changed: false };
    });
    if (!removed) return;
    if (tabClosed) {
      this.publish({
        event: "tab.closed",
        data: {
          type: "tab_closed",
          workspace_id: pane.workspace_id,
          tab_id: pane.tab_id,
        },
      });
    }
    if (workspaceClosed) {
      this.publish({
        event: "workspace.closed",
        data: { type: "workspace_closed", workspace_id: pane.workspace_id },
      });
    } else {
      this.publish({
        event: "layout.updated",
        data: {
          type: "layout_updated",
          workspace_id: pane.workspace_id,
          tab_id: pane.tab_id,
        },
      });
    }
  }

  private async resizePane(params: Record<string, unknown>): Promise<{
    type: "pane_resize";
    resize: {
      changed: boolean;
      reason?: string;
      layout: PaneLayout;
      pane_id: string;
      focused_pane_id: string;
    };
  }> {
    const direction = asString(params.direction) ?? "right";
    const amount = asNumber(params.amount) ?? 5;
    const { layout: before } = await this.getPaneLayout(params);
    const paneId = asString(params.pane_id) ?? before.focused_pane_id;

    const changed = await this.mutateDoc((doc) => {
      for (const space of doc.spaces) {
        for (const tab of space.tabs) {
          if (tab.id !== before.tab_id) continue;
          const res = resizePaneInTree(tab.root, paneId, direction, amount);
          if (res.resized) {
            tab.root = res.root;
            return { doc, result: true };
          }
          return { doc, result: false, changed: false };
        }
      }
      return { doc, result: false, changed: false };
    });

    const after = await this.getPaneLayout({ pane_id: paneId });
    if (changed) {
      this.publish({
        event: "layout.updated",
        data: {
          type: "layout_updated",
          workspace_id: after.layout.workspace_id,
          tab_id: after.layout.tab_id,
        },
      });
    }
    return {
      type: "pane_resize",
      resize: {
        changed,
        ...(changed ? {} : { reason: "no_split_in_direction" }),
        layout: after.layout,
        pane_id: paneId,
        focused_pane_id: after.layout.focused_pane_id,
      },
    };
  }

  /**
   * Move a pane beside another one, or into a workspace: alone in its tab it
   * takes the tab along, out of a split it gets a tab of its own. Only the
   * layout changes; a workspace left without tabs goes, as when closing its
   * last pane.
   */
  private async movePane(params: Record<string, unknown>): Promise<{
    type: "pane_move";
    move_result: { changed: boolean; pane: Pane; target_layout: PaneLayout };
  }> {
    const paneId = asString(params.pane_id);
    const destination = (params.destination ?? {}) as Record<string, unknown>;
    const targetPaneId = asString(destination.target_pane_id);
    const workspaceId = asString(destination.workspace_id);
    if (!paneId) throw new Error("pane_id required");
    const beside = destination.type === "tab";
    if (beside ? !targetPaneId : !workspaceId)
      throw new Error("target_pane_id or workspace_id required");
    if (workspaceId === STANDALONE_SPACE_ID)
      throw new Error("sessions cannot move into Terminals");
    const prev = await this.snapshot(true);
    const pane = prev.panes.find((p) => p.pane_id === paneId);
    if (!pane) throw new Error(`pane_not_found: pane not found: ${paneId}`);
    const terminalId = localAddress(pane.terminal_id, this.machine);

    const changed = await this.mutateDoc((doc) => {
      if (beside && targetPaneId === paneId)
        return { doc, result: false, changed: false };
      const from = doc.spaces.find((space) =>
        space.tabs.some((tab) =>
          collectTerminalBlocks(tab.root).some((b) => b.paneId === paneId),
        ),
      );
      if (!from && pane.workspace_id !== STANDALONE_SPACE_ID)
        throw new Error(`pane_not_found: pane not found: ${paneId}`);
      const to = doc.spaces.find((space) => space.id === workspaceId);
      if (!beside && !to)
        throw new Error(`workspace not found: ${workspaceId}`);
      const at = from?.tabs.findIndex((tab) =>
        collectTerminalBlocks(tab.root).some((b) => b.paneId === paneId),
      );
      const tab = from && at !== undefined ? from.tabs[at] : undefined;
      const rest = tab ? removeNodeFromTree(tab.root, paneId).root : null;
      if (!beside && from === to && !rest)
        return { doc, result: false, changed: false };
      if (tab && rest) tab.root = rest;
      else if (from && at !== undefined) from.tabs.splice(at, 1);

      if (to && !beside) {
        const label = `Tab ${to.tabs.length + 1}`;
        to.tabs.push(
          tab && !rest
            ? { ...tab, name: /^(Tab )?\d*$/.test(tab.name) ? label : tab.name }
            : {
                id: shortId("tab"),
                name: label,
                root: createTerminalBlock(paneId, terminalId),
              },
        );
      } else {
        const down = destination.split === "down";
        const before = destination.position === "before";
        let inserted = false;
        for (const target of doc.spaces.flatMap((space) => space.tabs)) {
          const split = splitNodeInTree({
            root: target.root,
            targetPaneId: targetPaneId!,
            direction: down
              ? before
                ? "up"
                : "down"
              : before
                ? "left"
                : "right",
            newPaneId: paneId,
            newTerminalId: terminalId,
            containerId: shortId("c"),
          });
          if (!split.inserted) continue;
          target.root = split.root;
          inserted = true;
          break;
        }
        if (!inserted)
          throw new Error(`pane_not_found: pane not found: ${targetPaneId}`);
      }
      doc.spaces = doc.spaces.filter(
        (space) => space !== from || space.tabs.length > 0,
      );
      return { doc, result: true };
    });

    if (changed && this.focus.zoomedByTab.get(pane.tab_id) === paneId)
      this.focus.zoomedByTab.delete(pane.tab_id);
    const next = await this.snapshot(true);
    if (changed) this.emitTopologyDiff(prev, next);
    const { layout } = await this.getPaneLayout({ pane_id: paneId });
    return {
      type: "pane_move",
      move_result: {
        changed,
        pane: next.panes.find((p) => p.pane_id === paneId) ?? pane,
        target_layout: layout,
      },
    };
  }

  /**
   * Type text, then keys, as a person at the terminal would: right away,
   * bracketed when the program asked for it, and never pressing Enter that
   * was not requested. hc's `terminal.send` is for agents: it always presses
   * Enter, and only after the person's draft is sent or a quiet period.
   */
  private async sendPaneInput(
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<HerdrOk> {
    const paneId = asString(params.pane_id);
    if (!paneId) throw new Error("pane_id required");
    const terminalId = await this.resolveTerminalId(paneId);
    const text = typeof params.text === "string" ? params.text : "";
    const keys = Array.isArray(params.keys)
      ? params.keys.filter((k): k is string => typeof k === "string")
      : [];
    if (!text && keys.length === 0) return herdrOk();
    const { paste, literal, requireBracketedPaste } =
      validateTerminalWriteInput(text, keys.length, {
        paste: params.paste !== false,
        literal: params.literal === true,
        requireBracketedPaste: params.require_bracketed_paste === true,
      });
    for (const spec of keys) {
      if (/(?:^|\+)f2[1-4]$/i.test(spec.trim())) {
        throw new Error(`unsupported key: ${spec}`);
      }
    }
    await this.runSerializedTerminalInput(terminalId, async () => {
      if (
        this.directInput &&
        (await this.directInput(terminalId, text, keys, {
          alreadySerialized: true,
          paste,
          requireBracketedPaste,
          literal,
        }))
      ) {
        return;
      }
      if (
        await this.typeThroughBriefViewer(terminalId, text, keys, {
          paste,
          requireBracketedPaste,
          literal,
        })
      ) {
        return;
      }
      let textSent = false;
      if (text) {
        // A key without a stream encoding: write text first, fence to core,
        // then pause before hc presses it.
        await this.typeThroughBriefViewer(terminalId, text, [], {
          paste,
          requireBracketedPaste,
          literal,
        });
        textSent = true;
        if (keys.length > 0) {
          try {
            await this.client.call("terminal.get", { terminal: terminalId });
            if (this.pasteEnterDelayMs > 0) {
              await Bun.sleep(this.pasteEnterDelayMs);
            }
            if (requireBracketedPaste) {
              await this.typeThroughBriefViewer(terminalId, "", [], {
                paste: true,
                requireBracketedPaste: true,
              });
            }
          } catch (error) {
            throw new Error(
              `[partial_submission] terminal closed before submit key: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            );
          }
        }
      } else if (requireBracketedPaste) {
        // Keys-only request with `require_bracketed_paste`: verify live mode
        // 2004 before sending any fallback keys.
        await this.typeThroughBriefViewer(terminalId, "", [], {
          paste: true,
          requireBracketedPaste: true,
        });
      }
      if (keys.length > 0) {
        try {
          await this.client.call(
            "terminal.keys",
            { terminal: terminalId, keys: keys.map(normalizeHcKey) },
            timeoutMs,
          );
        } catch (error) {
          if (textSent) {
            throw new Error(
              `[partial_submission] submit key failed: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            );
          }
          throw error;
        }
      }
    });
    return herdrOk();
  }

  /**
   * With no viewer attached here, type through a short passive attach at the
   * terminal's own grid once its paint has restated the program's modes.
   * False, having typed nothing, when a key has no stream encoding.
   */
  private async typeThroughBriefViewer(
    terminalId: string,
    text: string,
    keys: readonly string[],
    options?: {
      paste?: boolean;
      requireBracketedPaste?: boolean;
      literal?: boolean;
    },
  ): Promise<boolean> {
    const { paste, literal, requireBracketedPaste } =
      validateTerminalWriteInput(text, keys.length, options);
    if (!(await this.waitForStitchClear(terminalId))) {
      throw new Error(
        "[terminal_busy] terminal history read is still restoring",
      );
    }
    const parsed: TerminalKey[] = [];
    for (const spec of keys) {
      const key = namedKeyToTerminalKey(spec);
      if (!key) return false;
      parsed.push(key);
    }
    const term = (await this.client.call("terminal.get", {
      terminal: terminalId,
    })) as HcTerminal;
    const modeSync = new ModeSyncTracker();
    const credit = new StreamCredit();
    let firstPaint = true;
    const waitForReady = async (timeoutMs: number): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (!modeSync.isReady) {
        if (stream.closed) return false;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        const readyPromise = modeSync.ready;
        await Promise.race([readyPromise, Bun.sleep(remaining)]);
        if (!modeSync.isReady && modeSync.ready === readyPromise) {
          await Bun.sleep(0);
        }
      }
      return !stream.closed && modeSync.isReady;
    };
    const stream = await this.client.attachTerminal(terminalId, {
      cols: term.cols || 80,
      rows: term.rows || 24,
      resumed: true,
      handlers: {
        onData: (bytes) => {
          if (bytes.byteLength === 0) return;
          // Return credit for every consumed byte (buffered until bound below)
          // so styled initial paints larger than 256 KiB never stall before ?9001.
          credit.grant(bytes.byteLength);
          const wasFirst = firstPaint;
          firstPaint = false;
          modeSync.feed(bytes, wasFirst);
        },
        onClose: () => modeSync.wake(),
      },
    });
    credit.bind(stream);
    try {
      // Fail closed before writing any bytes if the attach paint never stated
      // the terminal's keyboard/paste modes.
      if (!(await waitForReady(1500))) {
        if (stream.closed) throw new Error("terminal closed");
        throw new Error("terminal mode sync timed out");
      }
      const initialMode = modeSync.keyboardMode.snapshot();
      if (requireBracketedPaste && !initialMode.bracketedPaste) {
        throw new Error(
          "[bracketed_paste_required] bracketed paste mode is not active",
        );
      }
      for (const key of parsed) {
        if (!encodeTerminalKey(key, initialMode)) {
          return false;
        }
      }
      let textSent = false;
      if (text) {
        if (stream.closed || !modeSync.isReady) {
          throw new Error("terminal mode sync interrupted");
        }
        const liveMode = modeSync.keyboardMode.snapshot();
        if (requireBracketedPaste && !liveMode.bracketedPaste) {
          throw new Error(
            "[bracketed_paste_required] bracketed paste mode is not active",
          );
        }
        const payload = paste
          ? encodePaste(text, liveMode.bracketedPaste, literal)
          : text;
        stream.sendData(payload);
        textSent = true;
      }
      if (textSent && parsed.length > 0) {
        try {
          await this.client.call("terminal.get", { terminal: terminalId });
          if (this.pasteEnterDelayMs > 0) {
            await Bun.sleep(this.pasteEnterDelayMs);
          }
          if (stream.closed) {
            throw new Error("terminal closed");
          }
          if (!modeSync.isReady && !(await waitForReady(350))) {
            throw new Error("terminal modes unsynced");
          }
        } catch (error) {
          throw new Error(
            `[partial_submission] terminal closed before submit key: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
        }
      }
      if (parsed.length > 0) {
        const keyMode = modeSync.keyboardMode.snapshot();
        if (requireBracketedPaste && !keyMode.bracketedPaste) {
          if (textSent) {
            throw new Error(
              "[partial_submission] bracketed paste mode ended before submit key",
            );
          }
          throw new Error(
            "[bracketed_paste_required] bracketed paste mode is not active",
          );
        }
        const encoded = encodeTerminalKeys(parsed, keyMode);
        if (encoded.byteLength === 0) {
          if (textSent) {
            throw new Error("[partial_submission] submit key has no encoding");
          }
          return false;
        }
        if (stream.closed) {
          if (textSent) {
            throw new Error(
              "[partial_submission] terminal closed before submit key",
            );
          }
          throw new Error("terminal closed");
        }
        try {
          stream.sendData(encoded);
        } catch (error) {
          if (textSent) {
            throw new Error(
              `[partial_submission] submit key write failed: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            );
          }
          throw error;
        }
      }
    } finally {
      stream.close();
    }
    return true;
  }

  private async killAndRemoveTerminal(
    terminalId: string,
    timeoutMs: number,
  ): Promise<void> {
    const terminal = this.terminals.get(terminalId);
    await this.client
      .call("terminal.kill", { terminal: terminalId }, timeoutMs)
      .catch(() => undefined);
    await this.client
      .call("terminal.rm", { terminal: terminalId }, timeoutMs)
      .catch(() => undefined);
    if (terminal) this.emit("terminal-ended", terminalId, terminal.created_ms);
    this.terminals.delete(terminalId);
  }

  /** Run a git command via `hc`'s `machine.exec` (works locally & remotely). */
  private async execGit(
    cwd: string,
    args: string[],
    timeoutMs = 15_000,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const res = (await this.client.call(
      "machine.exec",
      {
        ...this.onParam,
        argv: ["git", ...args],
        cwd,
      },
      timeoutMs,
    )) as HcExecResult;
    return {
      code: res.code ?? (res.timed_out ? 124 : 1),
      stdout: decodeBase64(res.stdout ?? ""),
      stderr: decodeBase64(res.stderr ?? ""),
    };
  }

  private async resolveWorkspaceCwd(
    params: Record<string, unknown>,
  ): Promise<string> {
    const direct = asString(params.cwd) ?? asString(params.repo_root);
    if (direct) return direct;
    const workspaceId = asString(params.workspace_id);
    const proj = await this.snapshot();
    const ws = workspaceId
      ? proj.workspaces.find((w) => w.workspace_id === workspaceId)
      : (proj.workspaces.find((w) => w.focused) ?? proj.workspaces[0]);
    if (!ws?.cwd) {
      throw new Error(`workspace cwd unavailable: ${workspaceId ?? ""}`);
    }
    return ws.cwd;
  }

  private async listWorktrees(
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<{
    type: "worktree_list";
    worktrees: Array<Record<string, unknown>>;
  }> {
    let cwd: string;
    try {
      cwd = await this.resolveWorkspaceCwd(params);
    } catch {
      return { type: "worktree_list", worktrees: [] };
    }
    const res = await this.execGit(
      cwd,
      ["worktree", "list", "--porcelain"],
      timeoutMs,
    );
    if (res.code !== 0) {
      return { type: "worktree_list", worktrees: [] };
    }
    const worktrees: Array<Record<string, unknown>> = [];
    let current: Record<string, unknown> | null = null;
    for (const rawLine of res.stdout.split("\n")) {
      const line = rawLine.trim();
      if (!line) {
        if (current) worktrees.push(current);
        current = null;
        continue;
      }
      if (line.startsWith("worktree ")) {
        if (current) worktrees.push(current);
        const checkoutPath = line.slice("worktree ".length).trim();
        current = {
          checkout_path: checkoutPath,
          path: checkoutPath,
          is_linked_worktree: worktrees.length > 0,
        };
      } else if (current && line.startsWith("branch ")) {
        current.branch = line
          .slice("branch ".length)
          .replace(/^refs\/heads\//, "");
      } else if (current && line.startsWith("HEAD ")) {
        current.head = line.slice("HEAD ".length).trim();
      } else if (current && line === "detached") {
        current.detached = true;
      }
    }
    if (current) worktrees.push(current);
    return { type: "worktree_list", worktrees };
  }

  /** A worktree is filed with the workspace it was opened from. */
  private sourceGroup(params: Record<string, unknown>): unknown {
    return this.docCache.doc.spaces.find(
      (space) => space.id === params.workspace_id,
    )?.group;
  }

  private async createWorktree(
    params: Record<string, unknown>,
    timeoutMs: number,
    display?: HcDisplayFacts,
  ): Promise<Record<string, unknown>> {
    const cwd = await this.resolveWorkspaceCwd(params);
    const topRes = await this.execGit(
      cwd,
      ["rev-parse", "--show-toplevel"],
      timeoutMs,
    );
    if (topRes.code !== 0) {
      throw new Error(topRes.stderr.trim() || "not a git repository");
    }
    const repoRoot = topRes.stdout.trim();
    const branch = asString(params.branch) ?? asString(params.name);
    if (!branch) throw new Error("branch required");
    const safeName = branch.replace(/[^A-Za-z0-9._-]+/g, "-");
    const targetPath =
      asString(params.path) ??
      resolve(dirname(repoRoot), `${basename(repoRoot)}-${safeName}`);
    const baseRef = asString(params.base_ref) ?? asString(params.start_point);
    const gitArgs = ["worktree", "add", "-b", branch, targetPath];
    if (baseRef) gitArgs.push(baseRef);
    const addRes = await this.execGit(repoRoot, gitArgs, timeoutMs);
    if (addRes.code !== 0) {
      throw new Error(addRes.stderr.trim() || "git worktree add failed");
    }
    const created = await this.createWorkspace(
      {
        cwd: targetPath,
        label: asString(params.label) ?? branch,
        group: this.sourceGroup(params),
      },
      timeoutMs,
      display,
    );
    this.publish({
      event: "worktree.created",
      data: {
        type: "worktree_created",
        workspace_id: created.workspace.workspace_id,
        checkout_path: targetPath,
        branch,
      },
    });
    return {
      ok: true,
      checkout_path: targetPath,
      branch,
      ...created,
    };
  }

  private async openWorktree(
    params: Record<string, unknown>,
    timeoutMs: number,
    display?: HcDisplayFacts,
  ): Promise<Record<string, unknown>> {
    const path = asString(params.path) ?? asString(params.checkout_path);
    if (!path) throw new Error("path required");
    const created = await this.createWorkspace(
      {
        cwd: path,
        label: asString(params.label) ?? basename(path),
        group: this.sourceGroup(params),
      },
      timeoutMs,
      display,
    );
    this.publish({
      event: "worktree.opened",
      data: {
        type: "worktree_opened",
        workspace_id: created.workspace.workspace_id,
        checkout_path: path,
      },
    });
    return { ok: true, checkout_path: path, ...created };
  }

  private async removeWorktree(
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<HerdrOk> {
    const workspaceId = asString(params.workspace_id);
    const checkoutPath =
      asString(params.path) ??
      asString(params.checkout_path) ??
      (workspaceId
        ? await this.resolveWorkspaceCwd({ workspace_id: workspaceId })
        : undefined);
    if (!checkoutPath) throw new Error("path or workspace_id required");

    const commonRes = await this.execGit(
      checkoutPath,
      ["rev-parse", "--git-common-dir"],
      timeoutMs,
    );
    const repoDir =
      commonRes.code === 0
        ? resolve(checkoutPath, commonRes.stdout.trim(), "..")
        : dirname(checkoutPath);

    if (workspaceId) {
      await this.closeWorkspace({ workspace_id: workspaceId }, timeoutMs).catch(
        () => undefined,
      );
    }

    const args = ["worktree", "remove"];
    if (params.force === true) args.push("--force");
    args.push(checkoutPath);
    const removeRes = await this.execGit(repoDir, args, timeoutMs);
    if (removeRes.code !== 0) {
      throw new Error(removeRes.stderr.trim() || "git worktree remove failed");
    }
    this.publish({
      event: "worktree.removed",
      data: {
        type: "worktree_removed",
        ...(workspaceId ? { workspace_id: workspaceId } : {}),
        checkout_path: checkoutPath,
      },
    });
    return herdrOk();
  }
}

/**
 * Translate Thyra/browser key names into `herdr-core`'s `terminal.keys` syntax
 * (`enter`, `esc`, `tab`, `up`, `ctrl+c`, `alt+x`, `shift+tab`, `f5`, ...).
 */
export function normalizeHcKey(raw: string): string {
  const lower = raw.trim().toLowerCase();
  const aliases: Record<string, string> = {
    return: "enter",
    escape: "esc",
    arrowup: "up",
    arrowdown: "down",
    arrowleft: "left",
    arrowright: "right",
    pageup: "page_up",
    pagedown: "page_down",
    " ": "space",
    backtab: "shift+tab",
  };
  return aliases[lower] ?? lower;
}
