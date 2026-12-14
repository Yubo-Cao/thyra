import {
  STREAM_ENCODINGS,
  type StreamEncoding,
  type TerminalHistoryResult,
} from "../../../shared/protocol/generated";
import {
  EndpointCreationDeadline,
  parseEndpointCreationSource,
  type EndpointCreationSource,
} from "./endpoint-creation";
import type { SocketData } from "./socket-data";
import type { SafeSend } from "./client-registry";
import type { FrameData } from "./frame-codec";
import { decodeBinaryAck, type BinaryAck } from "./terminal-binary";
import type { ServerWebSocket } from "bun";
import {
  CONNECTION_CHANGED_DURING_REQUEST,
  serializeConnectionEnvelope,
} from "../connections/protocol";
import { type Logger, silentLogger } from "../utils/logger";
import { NO_TERMINAL_ATTACHED_MESSAGE } from "../utils/rpc-logging";
import {
  type CallPaneView,
  cropFrame,
  EndpointTerminalSession,
  type ObservedPaneGeometry,
} from "./endpoint-terminal-session";
import type { OwnShellClients } from "./own-shell-clients";
import type { EndpointHostTheme, HostRgb } from "./endpoint-client";
import { frameToAnsiParts } from "./frame-to-ansi";
import {
  type FrameBase,
  type StreamOptions,
  TerminalFrameStream,
  frameIntervalFromParams,
} from "./terminal-frame-stream";
import {
  type DisplayOwnership,
  type SocketIdentity,
  validDisplayPaneId,
} from "./display-ownership";
import { isTerminalClipboardPayload } from "./terminal-clipboard";
import { optionalNumber, optionalString } from "../utils/rpc-params";
import {
  type TerminalFrameParts,
  terminalFrameText,
} from "../../../shared/terminalFrame";
import {
  parseTerminalKeys,
  type TerminalKey,
} from "../../../shared/terminalKey";

type TerminalSession = {
  terminalId: string | null;
  cols: number;
  rows: number;
};

type SharedTerminalSession = {
  thin: EndpointTerminalSession;
  connecting: Promise<void> | null;
  terminalId: string;
  cols: number;
  rows: number;
  viewers: Set<ServerWebSocket<unknown>>;
  frames: number;
  bytes: number;
  resumeBases?: Map<number, { key: string; base: FrameBase }>;
  replayFrame?: (
    viewer: ServerWebSocket<unknown>,
    viewport: TerminalViewport,
  ) => void;
  firstFrameLogged: boolean;
  lastFrameLogAt: number;
  /** Last error Herdr reported on the stream, e.g. a takeover notice. */
  lastError: string | null;
  /** Viewers were already told this terminal is replaced or gone. */
  retired: boolean;
  /** The viewer whose terminal colors this stream reports to Herdr. */
  themeViewer: ServerWebSocket<unknown> | null;
  hostTheme: EndpointHostTheme | null;
  /**
   * The first eligible viewer sizes the stream until it leaves or another
   * viewer explicitly takes the display. Input claims do not move the size.
   */
  sizer?: ServerWebSocket<unknown> | null;
  /** Promote the adopted surface on the first resize after a display transfer. */
  displayTransferred?: boolean;
  /** Order of shell joins and viewport changes, never input or focus. */
  sizeOrder: number;
  /** A mirrored pane presents its actual crop until its shell can size the tab. */
  mirrored?: boolean;
  deferredSize?: { cols: number; rows: number };
  /**
   * When the last viewer left. The stream stays open in the background so a
   * viewer switching back is served its live screen without reconnecting.
   */
  idleSince: number | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
};

/** Identifiers confirmed by one row of Herdr's pane.list. */
export type PaneTerminal = {
  paneId?: string;
  terminalId?: string;
  workspaceId?: string;
};

/**
 * What became of a terminal a viewer holds. A live handoff to a new Herdr
 * server keeps pane ids but gives every pane a new terminal id.
 */
type TerminalFate =
  | { kind: "live" }
  | { kind: "replaced"; paneId: string; terminalId: string }
  | { kind: "gone"; paneId: string | null }
  | { kind: "unknown" };

type RetiredFate = Extract<TerminalFate, { kind: "replaced" | "gone" }>;

type RetiredTerminal = {
  paneId: string | null;
  replacement: string | null;
  at: number;
};

/**
 * A browser's viewport of one terminal. A follower does not size the shared
 * stream (it is not the pane's display owner, or asked to preserve the size)
 * and always receives frames at the shared size.
 */
type TerminalViewport = { cols: number; rows: number; follow?: boolean };

type ClipboardTarget = {
  ws: ServerWebSocket<unknown>;
  terminalId: string;
  inputAt: number;
  session: SharedTerminalSession;
};

const CLIPBOARD_INPUT_WINDOW_MS = 30_000;
// Herdr's pane.read returns at most 1000 lines.
const TERMINAL_HISTORY_MAX_LINES = 1000;
// How long an attach to a replaced or vanished terminal is answered from
// memory instead of opening another endpoint connection for it.
const RETIRED_TERMINAL_TTL_MS = 10 * 60_000;
const RETIRED_TERMINAL_LIMIT = 512;
// Pane and display-size facts outlive their stream so a later attach can use
// them. Herdr does not tell the bridge when a terminal goes away unviewed, so
// the oldest facts without a live stream are forgotten past this many.
export const TERMINAL_FACT_LIMIT = 512;
// Larger than any real display; a frame is cols x rows cells per repaint.
export const TERMINAL_MAX_COLS = 1000;
export const TERMINAL_MAX_ROWS = 1000;
// While Herdr is unreachable (a handoff in progress), a closed stream waits
// this long in total for its pane's terminal to resolve before viewers retry.
const TERMINAL_RECOVERY_DELAYS_MS = [0, 250, 500, 1_000, 2_000, 4_000];
// How long a stream nobody views stays open, and how many such streams.
export const WARM_BACKGROUND_TTL_MS = 10 * 60_000;
export const MAX_WARM_BACKGROUND_TERMINALS = 24;
const UNKNOWN_TERMINAL_ERROR = /^no pane found for terminal /;
const STANDARD_BASE64_RE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const HEX_COLOR = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i;

/**
 * A browser-supplied terminal dimension as a whole number of cells within
 * bounds. Frames are indexed by these, so a fraction must never reach them.
 */
function terminalDimension(
  params: Record<string, unknown>,
  name: string,
  fallback: number,
  max: number,
): number {
  const value = optionalNumber(params, name) ?? fallback;
  return Math.max(1, Math.min(max, Math.trunc(value)));
}

function parseHexColor(value: unknown): HostRgb | null {
  const match = typeof value === "string" ? HEX_COLOR.exec(value) : null;
  return match
    ? {
        r: Number.parseInt(match[1], 16),
        g: Number.parseInt(match[2], 16),
        b: Number.parseInt(match[3], 16),
      }
    : null;
}

/** Validate a browser `terminal.host_theme` request. */
export function parseHostTheme(
  params: Record<string, unknown>,
): EndpointHostTheme | null {
  const appearance = params.appearance;
  const foreground = parseHexColor(params.foreground);
  const background = parseHexColor(params.background);
  if (
    (appearance !== "light" && appearance !== "dark") ||
    !foreground ||
    !background
  )
    return null;
  const palette: [number, HostRgb][] = [];
  if (Array.isArray(params.palette)) {
    for (const [index, value] of params.palette.slice(0, 16).entries()) {
      const color = parseHexColor(value);
      if (color) palette.push([index, color]);
    }
  }
  return { appearance, foreground, background, palette };
}

export function createTerminalBridge(args: {
  connectionId?: string;
  connectionGeneration?: number;
  logger?: Logger;
  formatError?: (error: unknown) => string;
  clientSocketPath: string;
  callPaneView?: CallPaneView;
  /** Resolve a terminal id to its owning pane id (control-socket pane.list). */
  lookupPaneId: (terminalId: string) => Promise<string | null>;
  /**
   * Every pane's current terminal (control-socket pane.list); rejects while
   * Herdr is unreachable. Used to follow panes across a live handoff.
   */
  listPaneTerminals?: () => Promise<PaneTerminal[]>;
  onWorkspaceGone?: (workspaceId: string) => void;
  onForgetPane?: (paneId: string) => void;
  /** Test seam: waits between pane lookups while Herdr is unreachable. */
  recoveryDelaysMs?: readonly number[];
  surfaceCodecsEnabled?: () => Promise<boolean>;
  /** Endpoint shells this bridge opens are hidden from collaboration presence. */
  ownShellClients?: OwnShellClients;
  validateCreationSource?: (source: EndpointCreationSource) => Promise<void>;
  createEmptyWorkspace?: (
    params: Record<string, unknown>,
    isCurrent: () => boolean,
    deadline: EndpointCreationDeadline,
  ) => Promise<unknown>;
  safeSend: SafeSend;
  // Discard a frame held under backpressure once it is the wrong size. Without
  // this, a resize leaves the old-sized frame queued and it paints a short
  // surface into the new pane.
  dropCoalesced?: (ws: ServerWebSocket<unknown>, coalesceKey: string) => void;
  clientLabel: (ws: ServerWebSocket<unknown>) => string;
  markRpcError: (
    ws: ServerWebSocket<unknown>,
    id: string | null | undefined,
    detail?: string,
  ) => void;
  /** Current Herdr grid when the first viewer opens in View mode. */
  readPaneSize?: (paneId: string) => Promise<{
    cols: number;
    rows: number;
    surface: { cols: number; rows: number };
  }>;
  /** Display owners: which device's viewport sizes each pane. */
  displayOwnership?: DisplayOwnership;
  /** The bridge-assigned participant and device of a browser socket. */
  socketIdentity?: (ws: ServerWebSocket<unknown>) => SocketIdentity | null;
  /** A pane's scrollback as ANSI text, read without sending it input. */
  readPaneHistory?: (
    paneId: string,
    lines: number,
  ) => Promise<TerminalHistoryResult>;
  /** A pane's last lines as plain text, read without sending it input. */
  readPaneText?: (
    paneId: string,
    lines: number,
  ) => Promise<TerminalHistoryResult>;
  onPaneInput?: (paneId: string) => void;
  onPaneAlternateScreen?: (paneId: string, active: boolean) => void;
  /** How long an unviewed stream stays open; 0 closes it with its last viewer. */
  warmBackgroundTtlMs?: number;
  /** At most this many unviewed streams stay open; the oldest close first. */
  maxWarmBackgroundTerminals?: number;
}) {
  const logger = args.logger ?? silentLogger;
  const warmTtlMs = Math.max(
    0,
    args.warmBackgroundTtlMs ?? WARM_BACKGROUND_TTL_MS,
  );
  const maxWarm = Math.max(
    0,
    args.maxWarmBackgroundTerminals ?? MAX_WARM_BACKGROUND_TERMINALS,
  );
  const terminals = new Map<ServerWebSocket<unknown>, TerminalSession>();
  const terminalViewers = new Map<
    ServerWebSocket<unknown>,
    Map<string, TerminalViewport>
  >();
  // Pane of each terminal, for display-owner checks before a stream exists.
  const knownPanes = new Map<string, string>();
  // The last size a sizing viewer gave each terminal, so a stream opened for
  // a follower starts at the displaying device's size, not the follower's.
  const displaySizes = new Map<
    string,
    { cols: number; rows: number; surface?: { cols: number; rows: number } }
  >();
  // The last observed surface geometry per terminal, so reattaching against
  // servers without `scoped_tab_geometry` still starts on the exact tab size.
  const observedGeometries = new Map<string, ObservedPaneGeometry>();
  const sharedTerminals = new Map<string, SharedTerminalSession>();
  let sizeOrder = 0;
  // Streams nobody views that stay open in the background, oldest first.
  const warmTerminals = new Set<SharedTerminalSession>();
  /** Record a terminal fact as the newest, forgetting the oldest idle ones. */
  function rememberFact<T>(facts: Map<string, T>, terminalId: string, fact: T) {
    facts.delete(terminalId);
    facts.set(terminalId, fact);
    if (facts.size <= TERMINAL_FACT_LIMIT) return;
    for (const id of facts.keys()) {
      if (facts.size <= TERMINAL_FACT_LIMIT) break;
      if (!sharedTerminals.has(id)) facts.delete(id);
    }
  }
  /** Forget facts about terminals Herdr no longer lists and nobody streams. */
  function pruneFacts(live: ReadonlySet<string>) {
    for (const facts of [knownPanes, displaySizes, observedGeometries])
      for (const id of facts.keys())
        if (!live.has(id) && !sharedTerminals.has(id)) facts.delete(id);
  }
  // Terminals Herdr no longer has (live handoff, closed pane), so viewers that
  // still ask for them learn the replacement instead of retrying forever.
  const retiredTerminals = new Map<string, RetiredTerminal>();
  // Each browser's terminal colors. Herdr answers color queries from one host
  // theme. The sizing browser drives it, so a phone in dark mode can type
  // without forcing a repaint on a light desktop.
  const hostThemes = new Map<ServerWebSocket<unknown>, EndpointHostTheme>();
  // Viewers that attached with `frame_delta` get endpoint frames as row updates.
  const frameStreams = new Map<
    ServerWebSocket<unknown>,
    Map<string, TerminalFrameStream>
  >();
  const attachmentTokens = new Map<
    ServerWebSocket<unknown>,
    Map<
      string,
      {
        canSize: () => boolean;
        passive: boolean;
        pending?: boolean;
        resizeIntent?: object;
        releaseMic?: () => void;
      }
    >
  >();
  // Different panes have different endpoint lanes. Preserve each browser's
  // selection order across them, and discard superseded queued selections.
  const focusIntents = new Map<ServerWebSocket<unknown>, object>();
  const focusChains = new Map<ServerWebSocket<unknown>, Promise<void>>();
  let clipboardTarget: ClipboardTarget | null = null;
  let lifecycleRevision = 0;
  let surfaceSettingsRevision = 0;
  let disposed = false;
  const terminalCoalesceKey = (terminalId: string) =>
    `terminal:${JSON.stringify([
      args.connectionId ?? null,
      args.connectionGeneration ?? null,
      terminalId,
    ])}`;

  const serialize = (message: Record<string, unknown>) =>
    args.connectionId
      ? serializeConnectionEnvelope(
          args.connectionId,
          message,
          args.connectionGeneration,
        )
      : JSON.stringify(message);
  const formatError =
    args.formatError ??
    ((error: unknown) =>
      (error instanceof Error ? error.message : String(error))
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, "?")
        .trim()
        .slice(0, 300));

  function isCurrent(revision: number) {
    return !disposed && lifecycleRevision === revision;
  }

  function paneOfTerminal(terminalId: string): string | null {
    const shared = sharedTerminals.get(terminalId);
    if (shared?.thin.currentPaneId) return shared.thin.currentPaneId;
    return knownPanes.get(terminalId) ?? null;
  }

  function clearIdle(shared: SharedTerminalSession) {
    if (shared.idleTimer) clearTimeout(shared.idleTimer);
    shared.idleTimer = null;
    shared.idleSince = null;
    warmTerminals.delete(shared);
  }

  /** Close a stream and forget it, whether or not anyone still views it. */
  function closeShared(shared: SharedTerminalSession) {
    clearIdle(shared);
    if (sharedTerminals.get(shared.terminalId) === shared)
      sharedTerminals.delete(shared.terminalId);
    shared.thin.close();
  }

  function evictWarmTerminal(shared: SharedTerminalSession) {
    if (!warmTerminals.has(shared) || shared.viewers.size > 0) return;
    logger.debug("warm terminal closed", {
      connection: args.connectionId ?? "legacy-default",
      terminal: shared.terminalId,
      idle_ms: Date.now() - (shared.idleSince ?? Date.now()),
    });
    closeShared(shared);
  }

  /**
   * The last viewer left: keep the stream open, unsized and unthemed, so a
   * viewer switching back gets its current screen at once. Frames keep
   * updating the replay frame; nothing is sent. A stream still connecting
   * closes instead: finishing its handshake would focus a pane nobody is
   * looking at any more.
   */
  function parkWarm(shared: SharedTerminalSession): boolean {
    if (
      disposed ||
      warmTtlMs <= 0 ||
      maxWarm <= 0 ||
      shared.retired ||
      shared.connecting ||
      shared.thin.isClosed ||
      sharedTerminals.get(shared.terminalId) !== shared
    )
      return false;
    clearIdle(shared);
    shared.sizer = null;
    shared.deferredSize = undefined;
    shared.themeViewer = null;
    shared.idleSince = Date.now();
    shared.idleTimer = setTimeout(() => evictWarmTerminal(shared), warmTtlMs);
    shared.idleTimer.unref?.();
    warmTerminals.add(shared);
    for (const oldest of warmTerminals) {
      if (warmTerminals.size <= maxWarm) break;
      evictWarmTerminal(oldest);
    }
    return true;
  }

  function fateFromList(
    terminalId: string,
    paneId: string | null,
    panes: PaneTerminal[],
  ): TerminalFate {
    if (panes.some((pane) => pane.terminalId === terminalId))
      return { kind: "live" };
    if (paneId) {
      const current = panes.find(
        (pane) => pane.paneId === paneId && pane.terminalId,
      );
      if (current?.terminalId)
        return { kind: "replaced", paneId, terminalId: current.terminalId };
      if (panes.some((pane) => pane.paneId === paneId))
        return { kind: "unknown" };
    }
    return { kind: "gone", paneId };
  }

  async function resolveTerminalFate(
    terminalId: string,
    paneId: string | null,
  ): Promise<TerminalFate> {
    if (!args.listPaneTerminals) return { kind: "unknown" };
    try {
      return fateFromList(terminalId, paneId, await args.listPaneTerminals());
    } catch {
      return { kind: "unknown" };
    }
  }

  function retiredFate(terminalId: string): RetiredFate | null {
    const retired = retiredTerminals.get(terminalId);
    if (!retired) return null;
    if (Date.now() - retired.at > RETIRED_TERMINAL_TTL_MS) {
      retiredTerminals.delete(terminalId);
      return null;
    }
    return retired.replacement && retired.paneId
      ? {
          kind: "replaced",
          paneId: retired.paneId,
          terminalId: retired.replacement,
        }
      : { kind: "gone", paneId: retired.paneId };
  }

  /** Remember a replaced or vanished terminal and move its pane facts. */
  function retireTerminal(terminalId: string, fate: RetiredFate) {
    retiredTerminals.delete(terminalId);
    retiredTerminals.set(terminalId, {
      paneId: fate.paneId,
      replacement: fate.kind === "replaced" ? fate.terminalId : null,
      at: Date.now(),
    });
    while (retiredTerminals.size > RETIRED_TERMINAL_LIMIT) {
      const oldest = retiredTerminals.keys().next().value;
      if (oldest === undefined) break;
      retiredTerminals.delete(oldest);
    }
    const warm = sharedTerminals.get(terminalId);
    if (warm && warm.viewers.size === 0) {
      warm.retired = true;
      closeShared(warm);
    }
    knownPanes.delete(terminalId);
    observedGeometries.delete(terminalId);
    const size = displaySizes.get(terminalId);
    displaySizes.delete(terminalId);
    if (fate.kind === "replaced") {
      rememberFact(knownPanes, fate.terminalId, fate.paneId);
      if (size && !displaySizes.has(fate.terminalId))
        rememberFact(displaySizes, fate.terminalId, size);
    }
    logger.info(
      fate.kind === "replaced"
        ? "terminal replaced by Herdr"
        : "terminal gone from Herdr",
      {
        connection: args.connectionId ?? "legacy-default",
        terminal: terminalId,
        pane: fate.paneId ?? "unknown",
        ...(fate.kind === "replaced" ? { replacement: fate.terminalId } : {}),
      },
    );
  }

  /**
   * Tell viewers their terminal was replaced (same pane, new terminal id) or
   * is gone, so they re-resolve the pane instead of re-attaching the old id.
   */
  function terminalFatePayload(terminalId: string, fate: RetiredFate) {
    return serialize({
      terminal_closed: {
        terminal_id: terminalId,
        reason:
          fate.kind === "replaced" ? "terminal_replaced" : "terminal_gone",
        ...(fate.paneId ? { pane_id: fate.paneId } : {}),
        ...(fate.kind === "replaced"
          ? { replacement_terminal_id: fate.terminalId }
          : {}),
      },
    });
  }

  /** Move a terminal's viewers off it, telling each what happened to it. */
  function retireViewers(
    terminalId: string,
    fate: RetiredFate,
    viewers: Iterable<ServerWebSocket<unknown>>,
  ) {
    const payload = terminalFatePayload(terminalId, fate);
    for (const viewer of Array.from(viewers)) {
      if (!terminalViewers.get(viewer)?.has(terminalId)) continue;
      detachTerminalViewer(viewer, terminalId);
      args.safeSend(viewer, payload, "terminal-closed");
    }
  }

  // A burst of exits and the corresponding missing surfaces share one read.
  // Hints arriving during a read need a fresh snapshot after it completes.
  type Hints = {
    forgotten: Set<string>;
    exits: Map<string, string | undefined>;
    workspaces: Set<string>;
    missing: boolean;
  };
  function newHints(): Hints {
    return {
      forgotten: new Set(),
      exits: new Map(),
      workspaces: new Set(),
      missing: false,
    };
  }
  let pending = newHints();
  let trailing: ReturnType<typeof setTimeout> | undefined;
  const retries = new Set<ReturnType<typeof setTimeout>>();
  let reconciling: Promise<void> | undefined;

  let pendingReason: string | undefined;
  function scheduleReconcile(reason: string) {
    if (disposed || pendingReason) return;
    pendingReason = reason;
    // Batch events decoded from the same socket read without delaying an exit.
    if (!trailing && !reconciling) queueMicrotask(flushHints);
    else if (!trailing) armTrailing();
  }

  function armTrailing() {
    trailing = setTimeout(flushHints, 50);
    trailing.unref?.();
  }

  async function flushHints() {
    // Keep collecting hints until a fresh snapshot can start.
    while (reconciling) await reconciling;
    trailing = undefined;
    if (disposed || !pendingReason) return;
    const reason = pendingReason;
    const hints = pending;
    pendingReason = undefined;
    pending = newHints();
    armTrailing();
    await reconcileTerminals(reason, hints);
  }

  function paneRemoved(
    paneId: string | undefined,
    reason: string,
    workspaceId?: string,
  ) {
    if (disposed) return;
    if (paneId && !pending.forgotten.has(paneId)) {
      pending.forgotten.add(paneId);
      forgetPane(paneId);
    }
    if (reason === "pane.exited" || reason === "pane_exited") {
      if (paneId) pending.exits.set(paneId, workspaceId);
      if (workspaceId) pending.workspaces.add(workspaceId);
    }
    scheduleReconcile(reason);
  }

  function retry(hints: Hints, delay: number, attempt = 0) {
    const timer = setTimeout(() => {
      retries.delete(timer);
      void reconcileTerminals("pane recheck", hints, attempt);
    }, delay);
    timer.unref?.();
    retries.add(timer);
  }

  async function reconcileTerminals(
    reason: string,
    hints = newHints(),
    attempt = 0,
  ) {
    while (reconciling) await reconciling;
    if (disposed || !args.listPaneTerminals) return;
    reconciling = reconcile(
      reason,
      hints,
      attempt,
      args.listPaneTerminals,
    ).finally(() => {
      reconciling = undefined;
    });
    await reconciling;
  }

  async function reconcile(
    reason: string,
    hints: Hints,
    attempt: number,
    list: () => Promise<PaneTerminal[]>,
  ) {
    const revision = lifecycleRevision;
    // Never apply an older snapshot to terminals first opened during the read.
    const candidates = new Set(sharedTerminals.keys());
    for (const viewed of terminalViewers.values())
      for (const id of viewed.keys()) candidates.add(id);
    let panes: PaneTerminal[];
    try {
      panes = await list();
    } catch (error) {
      const delay = [250, 1000][attempt];
      if (isCurrent(revision) && hints.missing && delay !== undefined)
        retry(hints, delay, attempt + 1);
      logger.warn("terminal reconciliation failed", {
        connection: args.connectionId ?? "legacy-default",
        reason,
        error: formatError(error),
      });
      return;
    }
    if (!isCurrent(revision)) return;
    const held = new Map<string, ServerWebSocket<unknown>[]>();
    for (const [ws, viewed] of terminalViewers)
      for (const terminalId of viewed.keys())
        held.set(terminalId, [...(held.get(terminalId) ?? []), ws]);
    for (const [terminalId, viewers] of held) {
      if (!candidates.has(terminalId)) continue;
      const fate = fateFromList(terminalId, paneOfTerminal(terminalId), panes);
      if (fate.kind !== "replaced" && fate.kind !== "gone") continue;
      if (
        fate.kind === "gone" &&
        fate.paneId &&
        !hints.forgotten.has(fate.paneId)
      ) {
        hints.forgotten.add(fate.paneId);
        forgetPane(fate.paneId);
      }
      const shared = sharedTerminals.get(terminalId);
      retireTerminal(terminalId, fate);
      if (shared) {
        shared.retired = true;
        closeShared(shared);
      }
      retireViewers(terminalId, fate, viewers);
    }
    const live = new Set<string>();
    const incomplete = new Set<string>();
    for (const pane of panes) {
      if (pane.terminalId) live.add(pane.terminalId);
      else if (pane.paneId) incomplete.add(pane.paneId);
    }
    if (incomplete.size)
      for (const [id, pane] of knownPanes)
        if (incomplete.has(pane)) live.add(id);
    for (const shared of Array.from(warmTerminals))
      if (candidates.has(shared.terminalId) && !live.has(shared.terminalId))
        closeShared(shared);
    pruneFacts(live);
    if (hints.forgotten.size)
      for (const shared of sharedTerminals.values())
        if (shared.mirrored) syncSplitShells(shared);

    // A hidden sibling of a zoomed pane is still live. Never refocus it.
    const recheck = newHints();
    for (const [paneId, workspace] of hints.exits) {
      if (!panes.some((pane) => pane.paneId === paneId)) continue;
      recheck.forgotten.add(paneId);
      if (workspace) recheck.workspaces.add(workspace);
    }
    if (recheck.forgotten.size) retry(recheck, 250);
    for (const workspace of hints.workspaces)
      if (
        !panes.some(
          (pane) => !pane.workspaceId || pane.workspaceId === workspace,
        )
      )
        args.onWorkspaceGone?.(workspace);
  }

  /** A pane closed: close its unviewed streams and forget their facts. */
  function forgetPane(paneId: string) {
    args.onForgetPane?.(paneId);
    args.displayOwnership?.forgetPane(paneId);
    for (const shared of Array.from(warmTerminals))
      if (paneOfTerminal(shared.terminalId) === paneId) closeShared(shared);
    for (const [terminalId, known] of knownPanes) {
      if (known !== paneId || sharedTerminals.has(terminalId)) continue;
      knownPanes.delete(terminalId);
      displaySizes.delete(terminalId);
      observedGeometries.delete(terminalId);
    }
  }

  /**
   * A stream closed under live viewers. If Herdr replaced or dropped its
   * terminal, say so; otherwise (a takeover, a dropped socket) viewers
   * re-attach as before. While Herdr is unreachable, wait a bounded time.
   */
  async function recoverClosedStream(
    shared: SharedTerminalSession,
    viewers: ServerWebSocket<unknown>[],
    paneId: string | null,
    revision: number,
  ) {
    const terminalId = shared.terminalId;
    let fate: TerminalFate = { kind: "unknown" };
    for (const delay of args.recoveryDelaysMs ?? TERMINAL_RECOVERY_DELAYS_MS) {
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      if (!isCurrent(revision)) return;
      fate =
        retiredFate(terminalId) ??
        (await resolveTerminalFate(terminalId, paneId));
      if (!isCurrent(revision)) return;
      if (fate.kind !== "unknown") break;
    }
    // Skip viewers that detached or already joined a newer stream.
    const current = sharedTerminals.get(terminalId);
    const waiting = viewers.filter(
      (viewer) =>
        terminalViewers.get(viewer)?.has(terminalId) &&
        !current?.viewers.has(viewer),
    );
    if (waiting.length === 0) return;
    if (fate.kind === "replaced" || fate.kind === "gone") {
      if (!retiredTerminals.has(terminalId)) retireTerminal(terminalId, fate);
      retireViewers(terminalId, fate, waiting);
      return;
    }
    notifyStreamClosed(shared, waiting);
  }

  function notifyStreamClosed(
    shared: SharedTerminalSession,
    viewers: ServerWebSocket<unknown>[],
  ) {
    logger.warn("terminal stream closed with live viewers", {
      connection: args.connectionId ?? "legacy-default",
      terminal: shared.terminalId,
      viewers: viewers.length,
    });
    const closedPayload = serialize({
      terminal_closed: {
        terminal_id: shared.terminalId,
        reason: shared.lastError ?? "stream_closed",
      },
    });
    for (const viewer of viewers) {
      args.safeSend(viewer, closedPayload, "terminal-closed");
    }
  }

  /** The pane a terminal belongs to, for display-owner checks. */
  async function paneIdOf(terminalId: string): Promise<string | null> {
    const shared = sharedTerminals.get(terminalId);
    if (shared?.thin.currentPaneId) return shared.thin.currentPaneId;
    const known = knownPanes.get(terminalId);
    if (known) return known;
    const paneId = (await args.lookupPaneId(terminalId)) ?? null;
    if (paneId) rememberFact(knownPanes, terminalId, paneId);
    return paneId;
  }

  function controller(
    ws: ServerWebSocket<unknown>,
    who: SocketIdentity,
    paneId: string,
  ) {
    return {
      ...who,
      socket: ws,
      canInherit: () => {
        for (const [id, token] of attachmentTokens.get(ws) ?? [])
          if (paneOfTerminal(id) === paneId && token.canSize()) return true;
        return false;
      },
    };
  }

  /**
   * Selecting a sizing viewer is separate from claiming input. A live
   * sizer keeps precedence even if another window of the same person types.
   * An explicit display takes precedence over that default.
   */
  function mayLead(
    ws: ServerWebSocket<unknown>,
    shared: SharedTerminalSession,
  ): boolean {
    const id = shared.terminalId;
    const token = attachmentTokens.get(ws)?.get(id);
    if (!token?.canSize()) return false;
    const display = args.displayOwnership;
    const pane = paneOfTerminal(id);
    if (pane && display?.owner(pane))
      return display.permits(pane, args.socketIdentity?.(ws) ?? null, ws);
    if (token.passive) return false;
    const sizer = shared.sizer;
    return (
      !sizer ||
      sizer === ws ||
      !shared.viewers.has(sizer) ||
      !attachmentTokens.get(sizer)?.get(id)?.canSize()
    );
  }

  // A pin applies to the whole visible split. Among equal kinds of claims,
  // prefer the latest display choice, then the latest live sizing viewport.
  function outranks(pane: string, other: string) {
    const display = args.displayOwnership;
    if (!display) return false;
    if (display.pinned(pane) !== display.pinned(other))
      return display.pinned(pane);
    return display.priority(pane) > display.priority(other);
  }

  function tabGeometrySource(shared: SharedTerminalSession) {
    const pane = shared.thin.currentPaneId;
    if (!pane || !shared.thin.hasSiblings) return shared;
    let source = shared;
    let sourcePane = pane;
    let order =
      shared.sizer && mayLead(shared.sizer, shared) ? shared.sizeOrder : -1;
    for (const candidate of sharedTerminals.values()) {
      if (candidate === shared || candidate.connecting) continue;
      const sibling = candidate.thin.currentPaneId;
      if (
        !sibling ||
        sibling === pane ||
        !shared.thin.showsPane(sibling) ||
        !candidate.thin.showsPane(pane)
      )
        continue;
      if (
        !outranks(sibling, sourcePane) &&
        (outranks(sourcePane, sibling) ||
          candidate.sizeOrder <= order ||
          !candidate.sizer ||
          !mayLead(candidate.sizer, candidate))
      )
        continue;
      source = candidate;
      sourcePane = sibling;
      order = candidate.sizeOrder;
    }
    return source;
  }

  function knownSplitSource(pane: string) {
    for (const sibling of sharedTerminals.values()) {
      if (
        !sibling.connecting &&
        sibling.thin.currentPaneId !== pane &&
        sibling.thin.showsPane(pane)
      )
        return tabGeometrySource(sibling);
    }
  }

  function syncSplitShells(shared: SharedTerminalSession) {
    if (disposed || shared.thin.isClosed) return;
    const source = tabGeometrySource(shared);
    const pane = source.thin.currentPaneId;
    if (!pane || !source.thin.showsPane(pane)) return;
    if (source.mirrored) {
      source.mirrored = false;
      const wanted = source.deferredSize;
      source.deferredSize = undefined;
      if (wanted && source.sizer && mayLead(source.sizer, source)) {
        source.replayFrame = undefined;
        source.cols = wanted.cols;
        source.rows = wanted.rows;
        source.thin.resize(wanted.cols, wanted.rows, "promote split");
      }
      for (const viewer of source.viewers)
        setViewport(viewer, source, viewer !== source.sizer);
    }
    if (!source.thin.hasSiblings) return;
    const { cols, rows } = source.thin.clientSurface;
    for (const sibling of sharedTerminals.values()) {
      const id = sibling.thin.currentPaneId;
      if (
        sibling === source ||
        !id ||
        !source.thin.showsPane(id) ||
        !sibling.thin.showsPane(pane) ||
        tabGeometrySource(sibling) !== source
      )
        continue;
      const current = sibling.thin.clientSurface;
      if (!sibling.mirrored || current.cols !== cols || current.rows !== rows)
        sibling.thin.mirrorSurface(cols, rows);
      if (!sibling.mirrored) {
        sibling.mirrored = true;
        for (const viewer of sibling.viewers)
          setViewport(viewer, sibling, true);
      }
    }
  }

  /** Focus and semantic input can both promote a whole tab in Herdr. */
  function drivesGeometry(
    ws: ServerWebSocket<unknown>,
    shared: SharedTerminalSession,
  ): boolean {
    return (
      shared.sizer === ws &&
      mayLead(ws, shared) &&
      tabGeometrySource(shared) === shared
    );
  }

  /**
   * Change a viewport and drop frames for the old one. A same-size transfer
   * may never produce a new surface: replay the changed follow flag now.
   */
  function setViewport(
    viewer: ServerWebSocket<unknown>,
    shared: SharedTerminalSession,
    follow: boolean,
    resized = false,
  ) {
    const id = shared.terminalId;
    const viewed = terminalViewers.get(viewer);
    const previous = viewed?.get(id);
    if (!viewed || !previous) return;
    if (shared.mirrored) follow = true;
    if (
      !resized &&
      !!previous.follow === follow &&
      previous.cols === shared.cols &&
      previous.rows === shared.rows
    )
      return;
    const viewport = {
      cols: shared.cols,
      rows: shared.rows,
      ...(follow ? { follow: true } : {}),
    };
    viewed.set(id, viewport);
    frameStreams.get(viewer)?.get(id)?.discardViewport();
    args.dropCoalesced?.(viewer, terminalCoalesceKey(id));
    if (!resized) shared.replayFrame?.(viewer, viewport);
  }

  /** Attach and resize must make exactly the same handoff, even at equal sizes. */
  function sizeShared(
    shared: SharedTerminalSession,
    ws: ServerWebSocket<unknown>,
    cols: number,
    rows: number,
    surface?: { cols: number; rows: number },
    reason = "terminal.resize",
  ) {
    const resized = shared.cols !== cols || shared.rows !== rows;
    const transferred = shared.sizer !== ws;
    if (resized) shared.sizeOrder = ++sizeOrder;
    shared.sizer = ws;
    if (tabGeometrySource(shared) !== shared) {
      shared.deferredSize = resized ? { cols, rows } : undefined;
      rememberFact(displaySizes, shared.terminalId, { cols, rows, surface });
      syncSplitShells(shared);
      setViewport(ws, shared, true);
      return;
    }
    shared.deferredSize = undefined;
    if (resized) {
      shared.thin.resize(cols, rows, reason);
      shared.replayFrame = undefined;
      shared.cols = cols;
      shared.rows = rows;
      logger.debug("terminal resized", {
        connection: args.connectionId ?? "legacy-default",
        client: args.clientLabel(ws),
        terminal: shared.terminalId,
        size: `${cols}x${rows}`,
      });
    }
    syncSplitShells(shared);
    setViewport(ws, shared, false, resized);
    if (!resized && !transferred) return;
    rememberFact(displaySizes, shared.terminalId, { cols, rows, surface });
    for (const viewer of shared.viewers) {
      if (viewer === ws) continue;
      const viewport = terminalViewers.get(viewer)?.get(shared.terminalId);
      if (viewport?.follow || !mayLead(viewer, shared))
        setViewport(viewer, shared, true, resized);
      else if (resized)
        args.dropCoalesced?.(viewer, terminalCoalesceKey(shared.terminalId));
    }
  }

  /** Only a writable, non-passive attachment can inherit a live stream. */
  function handOffSize(shared: SharedTerminalSession) {
    const previous = shared.sizer;
    shared.sizer = null;
    if (disposed) return;
    const next = Array.from(shared.viewers)
      .reverse()
      .find((viewer) => mayLead(viewer, shared));
    if (previous !== next) shared.deferredSize = undefined;
    shared.sizer = next ?? null;
    for (const viewer of shared.viewers)
      setViewport(viewer, shared, viewer !== next);
  }

  // A take, withdrawal or lease expiry can change both ends of a quiet
  // stream. Replay the follow flags even when the grid itself did not change.
  const stopDisplayChanges = args.displayOwnership?.subscribe((pane) => {
    for (const shared of sharedTerminals.values()) {
      if (paneOfTerminal(shared.terminalId) !== pane) continue;
      // Once display control is negotiated, never fall back to the
      // legacy first-writable-viewer rule when that ownership expires.
      for (const viewer of shared.viewers) {
        const token = attachmentTokens.get(viewer)?.get(shared.terminalId);
        if (token) token.passive = true;
      }
      const previous = shared.sizer;
      handOffSize(shared);
      if (shared.sizer !== previous) shared.displayTransferred = !!shared.sizer;
    }
  });

  function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KiB`;
    return `${(bytes / 1024 / 1024).toFixed(1)}MiB`;
  }

  function forwardClipboard(data: string, terminalId?: string) {
    if (disposed) return;
    if (!isTerminalClipboardPayload(data)) {
      logger.warn("dropped invalid terminal clipboard payload", {
        connection: args.connectionId ?? "legacy-default",
      });
      return;
    }

    const now = Date.now();
    const recentTarget =
      clipboardTarget &&
      now - clipboardTarget.inputAt <= CLIPBOARD_INPUT_WINDOW_MS &&
      !clipboardTarget.session.thin.isClosed &&
      sharedTerminals.get(clipboardTarget.terminalId) ===
        clipboardTarget.session &&
      terminalViewers
        .get(clipboardTarget.ws)
        ?.has(clipboardTarget.terminalId) &&
      (!terminalId || clipboardTarget.terminalId === terminalId)
        ? clipboardTarget
        : null;
    if (!recentTarget) {
      logger.warn("dropped terminal clipboard without recent input", {
        connection: args.connectionId ?? "legacy-default",
        terminal: terminalId,
      });
      return;
    }
    const targetTerminalId = recentTarget.terminalId;
    const target = recentTarget.ws;

    const payload = serialize({
      terminal_clipboard: {
        terminal_id: targetTerminalId,
        data,
      },
    });
    logger.debug("terminal clipboard", {
      connection: args.connectionId ?? "legacy-default",
      terminal: targetTerminalId,
      payload: formatBytes(data.length),
      target: args.clientLabel(target),
    });
    args.safeSend(target, payload, "terminal-clipboard");
  }

  /**
   * Report `ws`'s colors on this stream from now on. When the appearance
   * flips, one blur/refocus lets apps that only re-read colors on focus
   * (Codex) follow; Claude Code and others get Herdr's ?997 report.
   */
  function reportViewerTheme(
    shared: SharedTerminalSession,
    ws: ServerWebSocket<unknown>,
    nudge = true,
  ): boolean {
    shared.themeViewer = ws;
    const theme = hostThemes.get(ws);
    if (!theme || theme === shared.hostTheme) return false;
    const appearanceChanged = shared.hostTheme?.appearance !== theme.appearance;
    shared.hostTheme = theme;
    shared.thin.setHostTheme(theme);
    if (!appearanceChanged || !nudge || shared.thin.isClosed) return false;
    shared.thin.nudgeFocus();
    return true;
  }

  // Scoped to the lifetime of the warm Herdr session. A new runtime or
  // terminal never inherits these screens, even if it reuses a terminal id.
  function resumeKey(ws: ServerWebSocket<unknown>) {
    const data = ws.data as SocketData | undefined;
    return data?.clientSession
      ? JSON.stringify([data.principal.key, data.clientSession])
      : null;
  }

  function rememberScreen(
    shared: SharedTerminalSession,
    ws: ServerWebSocket<unknown>,
    stream: TerminalFrameStream,
  ) {
    const key = resumeKey(ws);
    if (!key) return;
    const cache = (shared.resumeBases ??= new Map());
    const bases = stream.bases();
    // Keep the last confirmed frame even when all four window slots filled
    // before disconnect. The most recent unconfirmed screens come next.
    if (bases.length > 4) bases.splice(1, bases.length - 4);
    for (const base of bases) {
      if (
        base.parts.rows.reduce(
          (n, row) => n + row.length,
          base.parts.tail.length,
        ) >
        64 * 1024
      )
        continue;
      cache.set(base.seq, { key, base });
      if (cache.size > 4) cache.delete(cache.keys().next().value!);
    }
  }

  function resumeScreen(
    shared: SharedTerminalSession,
    ws: ServerWebSocket<unknown>,
    seq: number,
  ) {
    const key = resumeKey(ws);
    if (!key) return;
    const cached = shared.resumeBases?.get(seq);
    if (cached?.key === key) return cached.base;
    // A phone can reopen before TCP has noticed the old socket is gone.
    for (const viewer of shared.viewers) {
      if (resumeKey(viewer) !== key) continue;
      const base = frameStreams
        .get(viewer)
        ?.get(shared.terminalId)
        ?.bases()
        .find((b) => b.seq === seq);
      if (base) return base;
    }
  }

  function detachTerminalViewer(
    ws: ServerWebSocket<unknown>,
    terminalId?: string | null,
    expectedSession?: SharedTerminalSession | null,
  ) {
    const current = terminals.get(ws);
    const viewed = terminalViewers.get(ws);
    const terminalIds = terminalId
      ? [terminalId]
      : Array.from(
          viewed?.keys() ?? (current?.terminalId ? [current.terminalId] : []),
        );
    for (const id of terminalIds) {
      args.dropCoalesced?.(ws, terminalCoalesceKey(id));
      const stream = frameStreams.get(ws)?.get(id);
      const session = sharedTerminals.get(id);
      if (stream && session?.viewers.has(ws))
        rememberScreen(session, ws, stream);
      stream?.dispose();
      frameStreams.get(ws)?.delete(id);
      attachmentTokens.get(ws)?.get(id)?.releaseMic?.();
      attachmentTokens.get(ws)?.delete(id);
      if (clipboardTarget?.ws === ws && clipboardTarget.terminalId === id) {
        clipboardTarget = null;
      }
      const shared = sharedTerminals.get(id);
      if (
        shared &&
        (expectedSession === undefined || shared === expectedSession)
      ) {
        shared.viewers.delete(ws);
        if (shared.viewers.size === 0) {
          if (!parkWarm(shared)) {
            clearIdle(shared);
            shared.thin.close();
            if (sharedTerminals.get(id) === shared) sharedTerminals.delete(id);
          }
        } else {
          if (shared.sizer === ws) handOffSize(shared);
          if (shared.themeViewer === ws) {
            const next = Array.from(shared.viewers).find(
              (viewer) =>
                hostThemes.has(viewer) && drivesGeometry(viewer, shared),
            );
            if (next) reportViewerTheme(shared, next);
            else shared.themeViewer = null;
          }
        }
      }
      viewed?.delete(id);
    }
    if (!viewed || viewed.size === 0) {
      terminalViewers.delete(ws);
      frameStreams.delete(ws);
      attachmentTokens.delete(ws);
      terminals.delete(ws);
      if (clipboardTarget?.ws === ws) clipboardTarget = null;
      return;
    }
    if (current?.terminalId && !viewed.has(current.terminalId)) {
      terminals.set(ws, {
        terminalId: Array.from(viewed.keys())[viewed.size - 1] ?? null,
        cols: current.cols,
        rows: current.rows,
      });
    }
  }

  async function getSharedTerminal(
    terminalId: string,
    cols: number,
    rows: number,
    isAttachCurrent: () => boolean,
    surfaceSize?: { cols: number; rows: number },
    initialPaneIdHint?: string,
    preserveSize = false,
  ): Promise<SharedTerminalSession> {
    if (disposed) throw new Error("terminal bridge disposed");
    const creationRevision = lifecycleRevision;
    // Resolve before checking the map so concurrent attaches for the same
    // terminal cannot double-create while the first resolution is in flight.
    const settingsRevision = surfaceSettingsRevision;
    const surfaceCodecsEnabled = await (args.surfaceCodecsEnabled?.() ?? true);
    if (!isCurrent(creationRevision))
      throw new Error("terminal bridge disposed");
    if (!isAttachCurrent()) throw new Error("terminal attachment changed");
    if (settingsRevision !== surfaceSettingsRevision)
      return getSharedTerminal(
        terminalId,
        cols,
        rows,
        isAttachCurrent,
        surfaceSize,
        initialPaneIdHint,
        preserveSize,
      );
    const existing = sharedTerminals.get(terminalId);
    if (existing && !existing.thin.isClosed) return existing;
    if (existing) {
      for (const viewer of existing.viewers)
        args.dropCoalesced?.(viewer, terminalCoalesceKey(terminalId));
      clearIdle(existing);
      existing.thin.close();
      sharedTerminals.delete(terminalId);
    }

    const thin = new EndpointTerminalSession(
      args.clientSocketPath,
      terminalId,
      args.lookupPaneId,
      logger,
      undefined,
      surfaceCodecsEnabled,
      args.ownShellClients,
      {
        callPaneView: args.callPaneView,
        shouldFocusOnConnect: (pane) => {
          const display = args.displayOwnership;
          if (!display?.active()) return true;
          for (const sibling of sharedTerminals.values()) {
            const id = sibling.thin.currentPaneId;
            if (id && outranks(id, pane) && sibling.thin.showsPane(pane))
              return false;
          }
          return true;
        },
      },
    );
    const shared: SharedTerminalSession = {
      thin,
      connecting: null,
      terminalId,
      sizeOrder: ++sizeOrder,
      cols,
      rows,
      viewers: new Set(),
      frames: 0,
      bytes: 0,
      firstFrameLogged: false,
      lastFrameLogAt: 0,
      lastError: null,
      retired: false,
      themeViewer: null,
      hostTheme: null,
      idleSince: null,
      idleTimer: null,
    };
    sharedTerminals.set(terminalId, shared);
    logger.debug("terminal stream connecting", {
      connection: args.connectionId ?? "legacy-default",
      terminal: terminalId,
      size: `${cols}x${rows}`,
      socket: args.clientSocketPath,
    });

    thin.on("pane_missing", () => {
      if (sharedTerminals.get(terminalId) !== shared) return;
      pending.missing = true;
      scheduleReconcile("pane_missing");
    });
    thin.on("surface_geometry", () => {
      if (thin.hasSiblings || shared.mirrored) syncSplitShells(shared);
    });
    thin.on("terminal", (t) => {
      const paneId = knownPanes.get(terminalId);
      if (paneId)
        args.onPaneAlternateScreen?.(paneId, thin.alternateScreenActive);
      const observed = thin.lastObservedGeometry;
      if (observed) rememberFact(observedGeometries, terminalId, observed);
      if (!isCurrent(creationRevision)) return;
      if (
        ((preserveSize && shared.frames === 0) || shared.mirrored) &&
        observed
      ) {
        // The surface is authoritative, including split borders and alternate
        // screens where a scrollbar column may be absent.
        const changed =
          shared.cols !== observed.innerCols ||
          shared.rows !== observed.innerRows;
        shared.cols = observed.innerCols;
        shared.rows = observed.innerRows;
        if (changed)
          for (const viewer of shared.viewers)
            setViewport(viewer, shared, viewer !== shared.sizer, true);
      }
      shared.frames += 1;
      shared.bytes += t.bytes.length;
      const now = Date.now();
      if (!shared.firstFrameLogged || now - shared.lastFrameLogAt >= 30_000) {
        logger.debug("terminal frame", {
          connection: args.connectionId ?? "legacy-default",
          terminal: terminalId,
          size: `${t.width}x${t.height}`,
          full: t.full,
          frames: shared.frames,
          bytes: formatBytes(shared.bytes),
          viewers: shared.viewers.size,
        });
        shared.firstFrameLogged = true;
        shared.lastFrameLogAt = now;
      }
      const payloads = new Map<string, string>();
      // One ANSI encode per distinct size. The session already encoded the
      // whole pane, which is what every viewer it fits receives.
      const parts = new Map<string, TerminalFrameParts>();
      const cropped = new Map<string, FrameData>();
      if (t.frame && t.parts) parts.set(`${t.width}x${t.height}`, t.parts);
      const partsFor = (key: string, viewport: TerminalViewport) => {
        let frameParts = parts.get(key);
        if (!frameParts) {
          frameParts = frameToAnsiParts(t.frame, viewport);
          parts.set(key, frameParts);
        }
        return frameParts;
      };
      const sendFrame = (
        viewer: ServerWebSocket<unknown>,
        viewport: TerminalViewport,
      ) => {
        // An attach may overlap an owner broadcast, a cached replay or
        // another socket's cold connect. Only expose its final viewport.
        if (attachmentTokens.get(viewer)?.get(terminalId)?.pending) return;
        const width = t.frame ? Math.min(t.width, viewport.cols) : t.width;
        const height = t.frame ? Math.min(t.height, viewport.rows) : t.height;
        const key = `${width}x${height}`;
        const stream = frameStreams.get(viewer)?.get(terminalId);
        if (stream && t.frame && t.full) {
          let data = t.frame;
          if (width !== data.width || height !== data.height) {
            data =
              cropped.get(key) ??
              cropFrame(data, { x: 0, y: 0, width, height });
            cropped.set(key, data);
          }
          stream.offer(
            partsFor(key, viewport),
            {
              ...(t.graphics ? { graphics: t.graphics } : {}),
              ...(viewport.follow ? { follow: true } : {}),
              width,
              height,
              full: t.full,
              ...(t.linkFrame ? { link_frame: t.linkFrame } : {}),
              ...(typeof t.mouseReporting === "boolean"
                ? { mouse_reporting: t.mouseReporting }
                : {}),
              ...(t.history &&
              width === t.history.cols &&
              height === t.history.rows
                ? { history: t.history }
                : {}),
            },
            data,
          );
          return;
        }
        const payloadKey = viewport.follow ? `${key}:follow` : key;
        let payload = payloads.get(payloadKey);
        if (!payload) {
          const bytes =
            t.frame && (width !== t.width || height !== t.height)
              ? terminalFrameText(partsFor(key, viewport))
              : t.bytes;
          payload = serialize({
            terminal: {
              terminal_id: terminalId,
              ...(t.graphics ? { graphics: t.graphics } : {}),
              width,
              height,
              full: t.full,
              ...(t.linkFrame ? { link_frame: t.linkFrame } : {}),
              ...(typeof t.mouseReporting === "boolean"
                ? { mouse_reporting: t.mouseReporting }
                : {}),
              ...(t.history &&
              width === t.history.cols &&
              height === t.history.rows
                ? { history: t.history }
                : {}),
              bytes: Buffer.from(bytes).toString("base64"),
              ...(viewport.follow ? { follow: true } : {}),
            },
          });
          payloads.set(payloadKey, payload);
        }
        // Endpoint streams always repaint the full surface, so a held frame
        // may be replaced by a newer one.
        if (
          !args.safeSend(
            viewer,
            payload,
            "terminal-frame",
            t.full ? terminalCoalesceKey(terminalId) : undefined,
          )
        )
          detachTerminalViewer(viewer, terminalId, shared);
      };
      shared.replayFrame = sendFrame;
      for (const viewer of Array.from(shared.viewers)) {
        const viewport = terminalViewers.get(viewer)?.get(terminalId);
        if (!viewport) {
          shared.viewers.delete(viewer);
          continue;
        }
        // A frame one viewer cannot be sent must still reach the others, and
        // must not throw into the stream that delivered it.
        try {
          sendFrame(viewer, viewport);
        } catch (error) {
          logger.warn("terminal frame not sent", {
            connection: args.connectionId ?? "legacy-default",
            terminal: terminalId,
            client: args.clientLabel(viewer),
            size: `${viewport.cols}x${viewport.rows}`,
            error: formatError(error),
          });
        }
      }
    });
    // Bind to the receiving session, NOT the producing PTY: Herdr 0.9.0 sends
    // clipboard to its foreground shell without source attribution. The global
    // recent input owner must still match this session; never broadcast.
    thin.on("clipboard", ({ data }) => {
      if (
        isCurrent(creationRevision) &&
        !thin.isClosed &&
        sharedTerminals.get(terminalId) === shared
      ) {
        forwardClipboard(data, terminalId);
      }
    });
    thin.on("welcome", (w) => {
      logger.debug("terminal stream welcome", {
        connection: args.connectionId ?? "legacy-default",
        terminal: terminalId,
        version: w.version,
        encoding: w.encoding,
        error: w.error ? formatError(w.error) : undefined,
      });
    });
    thin.on("error", (error) => {
      shared.lastError = formatError(error);
      // An unviewed stream failing affects nobody; it is reopened on demand.
      (shared.viewers.size > 0 ? logger.warn : logger.debug).call(
        logger,
        "terminal stream error",
        {
          connection: args.connectionId ?? "legacy-default",
          terminal: formatError(terminalId),
          error: formatError(error),
        },
      );
    });
    thin.on("close", () => {
      clearIdle(shared);
      if (clipboardTarget?.session === shared) clipboardTarget = null;
      logger.debug("terminal stream closed", {
        connection: args.connectionId ?? "legacy-default",
        terminal: terminalId,
        frames: shared.frames,
        bytes: formatBytes(shared.bytes),
      });
      // A delayed close must leave replacement viewers alone, but still notify
      // viewers waiting on this old stream so they can reattach too.
      const current = sharedTerminals.get(terminalId);
      const viewers = Array.from(shared.viewers).filter(
        (viewer) => current === shared || !current?.viewers.has(viewer),
      );
      for (const viewer of viewers)
        args.dropCoalesced?.(viewer, terminalCoalesceKey(terminalId));
      if (current === shared) sharedTerminals.delete(terminalId);
      // Herdr closes a stream whose terminal another client takes over, and
      // the stream can also die with the server. Viewers only see
      // silence otherwise, so tell them to re-attach instead of leaving a
      // blank terminal behind.
      if (
        isCurrent(creationRevision) &&
        viewers.length > 0 &&
        !shared.retired
      ) {
        // A stream also dies when Herdr hands off to a new server, which
        // renumbers every terminal: check before viewers re-attach.
        if (
          shared.lastError !== "terminal_configuration_changed" &&
          args.listPaneTerminals
        )
          void recoverClosedStream(
            shared,
            viewers,
            thin.currentPaneId ?? knownPanes.get(terminalId) ?? null,
            creationRevision,
          );
        else notifyStreamClosed(shared, viewers);
      }
    });
    const terminalReady = thin
      .connect(cols, rows, surfaceSize, initialPaneIdHint, preserveSize)
      .then(() => {
        if (!isCurrent(creationRevision)) {
          thin.close();
          throw new Error("terminal bridge disposed");
        }
      });
    shared.connecting = terminalReady
      .then(() => undefined)
      .catch((e) => {
        if (sharedTerminals.get(terminalId)?.thin === thin) {
          sharedTerminals.delete(terminalId);
        }
        throw e;
      })
      .finally(() => {
        if (sharedTerminals.get(terminalId)?.thin === thin) {
          const current = sharedTerminals.get(terminalId);
          if (current) current.connecting = null;
        }
      });
    return shared;
  }

  /**
   * A check that this socket still views the same attachment of `shared`,
   * run once here and again by the caller at each side-effect boundary.
   */
  function ownedTerminalValidator(
    ws: ServerWebSocket<unknown>,
    terminalId: string,
    shared: SharedTerminalSession,
    requestIsCurrent: () => boolean,
  ): () => void {
    const token = attachmentTokens.get(ws)?.get(terminalId);
    const revision = lifecycleRevision;
    const validate = () => {
      if (
        !requestIsCurrent() ||
        !isCurrent(revision) ||
        !token ||
        attachmentTokens.get(ws)?.get(terminalId) !== token ||
        !terminalViewers.get(ws)?.has(terminalId) ||
        sharedTerminals.get(terminalId) !== shared ||
        shared.thin.isClosed
      ) {
        throw new Error(
          "Source terminal attachment changed; retry after it reconnects.",
        );
      }
    };
    validate();
    return validate;
  }

  async function waitForOwnedTerminal(
    ws: ServerWebSocket<unknown>,
    terminalId: string,
    shared: SharedTerminalSession,
    requestIsCurrent: () => boolean,
  ): Promise<() => void> {
    const validate = ownedTerminalValidator(
      ws,
      terminalId,
      shared,
      requestIsCurrent,
    );
    if (shared.connecting) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          shared.connecting,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(
                    "Source terminal is still connecting; retry when ready.",
                  ),
                ),
              20_000,
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    validate();
    return validate;
  }

  async function createFromTerminal(
    ws: ServerWebSocket<unknown>,
    method: "tab.create" | "workspace.create",
    params: Record<string, unknown>,
    requestIsCurrent: () => boolean,
  ) {
    const deadline = new EndpointCreationDeadline();
    return deadline.wait(
      (async () => {
        deadline.assertBeforeDispatch();
        if (method === "workspace.create" && params.browser_source === null) {
          if (!args.createEmptyWorkspace)
            throw new Error("Empty-session creation is unavailable.");
          return args.createEmptyWorkspace(
            params,
            () => !disposed && requestIsCurrent(),
            deadline,
          );
        }
        const source = parseEndpointCreationSource(params.browser_source);
        if (
          method === "tab.create" &&
          params.workspace_id !== source.workspace_id
        ) {
          throw new Error(
            "Creation source does not belong to the requested workspace.",
          );
        }
        const shared = sharedTerminals.get(source.terminal_id);
        if (!shared) {
          throw new Error(
            "Open the source terminal tab and wait for it to connect before creating.",
          );
        }
        const validateAttachment = await waitForOwnedTerminal(
          ws,
          source.terminal_id,
          shared,
          requestIsCurrent,
        );
        const creationParams = { ...params };
        delete creationParams.browser_source;
        const result = await shared.thin.create(
          method,
          {
            ...creationParams,
            ...(method === "workspace.create"
              ? { source_workspace_id: source.workspace_id }
              : {}),
            focus: false,
          },
          source.pane_id,
          async () => {
            validateAttachment();
            if (!args.validateCreationSource)
              throw new Error("Creation source validation is unavailable.");
            await args.validateCreationSource(source);
            validateAttachment();
          },
          deadline,
        );
        return result;
      })(),
    );
  }

  /** Serialize explicit selections and display transfers across the tab. */
  async function focusViewer(
    ws: ServerWebSocket<unknown>,
    shared: SharedTerminalSession,
    requestIsCurrent: () => boolean,
  ) {
    const { terminalId, thin } = shared;
    // A selection on a follower still supersedes an older queued focus.
    const intent = {};
    let focused = false;
    const token = attachmentTokens.get(ws)?.get(terminalId);
    focusIntents.set(ws, intent);
    const run = async () => {
      if (focusIntents.get(ws) !== intent) return;
      const validateAttachment = await waitForOwnedTerminal(
        ws,
        terminalId,
        shared,
        () =>
          requestIsCurrent() &&
          attachmentTokens.get(ws)?.get(terminalId) === token,
      );
      // Route the cursor through the sizing shell. Focusing the sibling's
      // own socket instead would resize the whole tab to that socket.
      const source = tabGeometrySource(shared);
      await source.thin.focus(() => {
        validateAttachment();
        if (
          focusIntents.get(ws) !== intent ||
          shared.sizer !== ws ||
          !mayLead(ws, shared) ||
          tabGeometrySource(shared) !== source
        )
          return false;
        if (source === shared) reportViewerTheme(shared, ws);
        focused = true;
        return true;
      }, thin.currentPaneId ?? undefined);
      if (focused) syncSplitShells(shared);
    };
    const previous = focusChains.get(ws) ?? Promise.resolve();
    const task = previous.then(run, run);
    focusChains.set(ws, task);
    try {
      await task;
    } finally {
      if (focusChains.get(ws) === task) focusChains.delete(ws);
      if (focusIntents.get(ws) === intent) focusIntents.delete(ws);
    }
    return focused;
  }

  function ensureFrameStream(ws: ServerWebSocket<unknown>, terminalId: string) {
    const streams =
      frameStreams.get(ws) ?? new Map<string, TerminalFrameStream>();
    const existing = streams.get(terminalId);
    if (existing) return existing;
    // A held legacy repaint must not arrive after the first sequenced frame.
    args.dropCoalesced?.(ws, terminalCoalesceKey(terminalId));
    const sendBinary = args.safeSend.binary;
    const wireEncodings = (
      ws.data as
        | { wireEncodings?: ReadonlySet<"zstd" | "br" | "deflate"> }
        | undefined
    )?.wireEncodings;
    const stream = new TerminalFrameStream(
      (terminal) => {
        const payload = serialize({
          terminal: {
            terminal_id: terminalId,
            ...terminal,
          },
        });
        if (args.safeSend(ws, payload, "terminal-frame"))
          return Buffer.byteLength(payload);
        detachTerminalViewer(ws, terminalId);
        return null;
      },
      sendBinary
        ? {
            connectionId: args.connectionId ?? "",
            terminalId,
            encodings: wireEncodings,
            sendBinary: (bytes) => {
              if (sendBinary(ws, bytes, "terminal-frame")) return true;
              detachTerminalViewer(ws, terminalId);
              return false;
            },
          }
        : undefined,
    );
    streams.set(terminalId, stream);
    frameStreams.set(ws, streams);
    return stream;
  }

  async function handleTerminalRpc(
    ws: ServerWebSocket<unknown>,
    id: string,
    method: string,
    params: Record<string, unknown>,
    requestIsCurrent: () => boolean = () => true,
    /** Narrow a result to what this socket may see (display owners). */
    viewResult: (result: unknown) => unknown = (result) => result,
    /** Live workspace and single-writer check from terminal.attach authorization. */
    canSizeTerminal: () => boolean = () => true,
    retainMic?: () => () => void,
  ) {
    const fail = (message: string) => {
      const effectiveMessage = requestIsCurrent()
        ? message
        : CONNECTION_CHANGED_DURING_REQUEST;
      args.markRpcError(ws, id, effectiveMessage);
      return args.safeSend(
        ws,
        serialize({ id, error: { message: effectiveMessage } }),
        `${method}-error`,
      );
    };
    const reply = (result: unknown) =>
      requestIsCurrent()
        ? args.safeSend(
            ws,
            serialize({ id, result: viewResult(result) }),
            method,
          )
        : fail(CONNECTION_CHANGED_DURING_REQUEST);
    try {
      if (!requestIsCurrent()) return fail(CONNECTION_CHANGED_DURING_REQUEST);
      if (disposed) return fail("terminal bridge disposed");
      const operationRevision = lifecycleRevision;
      if (method === "terminal.display") {
        // Pin a pane to this device's screen, take the display here, or give
        // it back. The owner's viewport alone sizes the pane.
        const display = args.displayOwnership;
        const who = args.socketIdentity?.(ws) ?? null;
        if (!display || !who)
          return fail("display ownership is unavailable on this connection");
        const paneId = validDisplayPaneId(params.pane_id);
        if (!paneId) return fail("pane_id required");
        const action = params.action;
        const attached = Array.from(sharedTerminals.values()).find(
          (shared) =>
            shared.thin.currentPaneId === paneId && shared.viewers.has(ws),
        );
        const previous = attached && tabGeometrySource(attached);
        if (
          params.automatic !== undefined &&
          typeof params.automatic !== "boolean"
        )
          return fail("automatic must be a boolean");
        if (action === "pin" || action === "take" || action === "join") {
          display.claim(
            paneId,
            controller(ws, who, paneId),
            action === "pin",
            action === "join"
              ? "join"
              : action === "take" && params.automatic
                ? "automatic"
                : "explicit",
          );
          // One explicit Take control overrides the visible tab's pins.
          // Do not claim ownership of another pane on the caller's behalf.
          if (
            action === "take" &&
            !params.automatic &&
            attached?.sizer === ws &&
            attached.thin.hasSiblings
          ) {
            for (const sibling of sharedTerminals.values()) {
              const id = sibling.thin.currentPaneId;
              if (
                id &&
                id !== paneId &&
                display.pinned(id) &&
                attached.thin.showsPane(id) &&
                sibling.thin.showsPane(paneId)
              )
                display.unpin(id);
            }
          }
        } else if (action === "release") {
          if (params.automatic === true)
            return reply({ display_owners: display.list() });
          // A released page remains attached for viewing and typing only.
          for (const [id, token] of attachmentTokens.get(ws) ?? [])
            if (paneOfTerminal(id) === paneId) token.passive = true;
          if (
            !display.release(paneId, { ...who, socket: ws }) &&
            attached?.sizer === ws
          )
            handOffSize(attached);
        } else return fail("action must be pin, take, join, or release");
        // An existing sizer already has the requested viewport and thus may
        // send no resize. Promote it now only if the split's controller moved.
        if (attached) {
          syncSplitShells(attached);
          const source = tabGeometrySource(attached);
          if (source !== previous && source.sizer) {
            // Release can move the tab to a sibling. Only its current
            // sizing shell may promote the surface, never the released page.
            if (action === "release") {
              const next = source.sizer;
              await source.thin.focus(
                () =>
                  requestIsCurrent() &&
                  tabGeometrySource(attached) === source &&
                  drivesGeometry(next, source),
                paneId,
              );
            } else if (attached.sizer === ws) {
              await focusViewer(ws, attached, requestIsCurrent);
            }
          }
        }
        logger.debug("pane display owner", {
          connection: args.connectionId ?? "legacy-default",
          client: args.clientLabel(ws),
          pane: paneId,
          action,
        });
        return reply({ display_owners: display.list() });
      }

      if (method === "terminal.preview_text") {
        // Text preview for a device typing into a pane it does not display.
        if (!args.readPaneText)
          return fail("text preview is unavailable on this connection");
        const paneId = validDisplayPaneId(params.pane_id);
        if (!paneId) return fail("pane_id required");
        const lines = params.lines === undefined ? 60 : params.lines;
        if (
          typeof lines !== "number" ||
          !Number.isInteger(lines) ||
          lines < 1 ||
          lines > 200
        )
          return fail("lines must be an integer from 1 to 200");
        const result = await args.readPaneText(paneId, lines);
        if (!isCurrent(operationRevision))
          return fail("terminal bridge disposed");
        return reply(result);
      }

      if (method === "terminal.history") {
        // Scrollback for a viewer to browse locally: Herdr's scroll position
        // is shared by everyone watching the pane, so viewers never move it.
        if (!args.readPaneHistory)
          return fail("terminal history is unavailable on this connection");
        const paneId = validDisplayPaneId(params.pane_id);
        if (!paneId) return fail("pane_id required");
        const lines =
          params.lines === undefined
            ? TERMINAL_HISTORY_MAX_LINES
            : params.lines;
        if (
          typeof lines !== "number" ||
          !Number.isInteger(lines) ||
          lines < 1 ||
          lines > TERMINAL_HISTORY_MAX_LINES
        )
          return fail(
            `lines must be an integer from 1 to ${TERMINAL_HISTORY_MAX_LINES}`,
          );
        const result = await args.readPaneHistory(paneId, lines);
        if (!isCurrent(operationRevision))
          return fail("terminal bridge disposed");
        return reply(result);
      }

      const options: StreamOptions = {};
      if (method === "terminal.attach" || method === "terminal.stream") {
        for (const key of ["delta_v2", "binary", "adaptive"] as const) {
          const value = params[key];
          if (value === undefined) continue;
          if (typeof value !== "boolean")
            return fail(`${key} must be a boolean`);
          options[key === "delta_v2" ? "deltaV2" : key] = value;
        }
        const bytes = params.chunk_bytes;
        if (bytes !== undefined) {
          if (
            typeof bytes !== "number" ||
            !Number.isInteger(bytes) ||
            bytes < 0 ||
            bytes > 65536
          )
            return fail("chunk_bytes must be an integer from 0 to 65536");
          options.chunkBytes = bytes;
        }
      }
      const advanced = !!(
        options.binary ||
        options.deltaV2 ||
        options.chunkBytes ||
        options.adaptive
      );
      let encoding: StreamEncoding | undefined;
      if (
        (method === "terminal.attach" || method === "terminal.stream") &&
        params.encoding !== undefined
      ) {
        encoding = STREAM_ENCODINGS.find(
          (candidate) => candidate === params.encoding,
        );
        if (!encoding) return fail("encoding must be rows or ansi");
      }
      if (method === "terminal.attach") {
        const inline = params.host_theme;
        const theme =
          inline && typeof inline === "object" && !Array.isArray(inline)
            ? parseHostTheme(inline as Record<string, unknown>)
            : null;
        if (inline !== undefined && !theme)
          return fail("valid host theme colors required");
        const terminalId = optionalString(params, "terminal_id") ?? "";
        let cols = terminalDimension(params, "cols", 100, TERMINAL_MAX_COLS);
        let rows = terminalDimension(params, "rows", 30, TERMINAL_MAX_ROWS);
        if (!terminalId) return fail("terminal_id required");
        // Herdr replaced or dropped this terminal (live handoff, closed
        // pane): answer from memory rather than open another endpoint.
        const retired = retiredFate(terminalId);
        if (retired) {
          args.safeSend(
            ws,
            terminalFatePayload(terminalId, retired),
            "terminal-closed",
          );
          return fail(`terminal ${terminalId} is no longer in Herdr`);
        }
        const frameInterval =
          params.min_frame_interval_ms === undefined
            ? undefined
            : frameIntervalFromParams(params.min_frame_interval_ms);
        if (frameInterval === null)
          return fail(
            "min_frame_interval_ms must be an integer from 0 to 10000",
          );
        let surfaceSize: { cols: number; rows: number } | undefined;
        if (
          params.surface_cols !== undefined ||
          params.surface_rows !== undefined
        ) {
          const surfaceCols = params.surface_cols;
          const surfaceRows = params.surface_rows;
          if (
            typeof surfaceCols !== "number" ||
            typeof surfaceRows !== "number" ||
            !Number.isInteger(surfaceCols) ||
            !Number.isInteger(surfaceRows) ||
            surfaceCols < 1 ||
            surfaceCols > 65_535 ||
            surfaceRows < 1 ||
            surfaceRows > 65_535
          )
            return fail(
              "surface_cols and surface_rows must be integers between 1 and 65535",
            );
          surfaceSize = { cols: surfaceCols, rows: surfaceRows };
        }
        const hint = validDisplayPaneId(optionalString(params, "pane_id"));
        const reportUnknownTerminal = async () => {
          const known = knownPanes.get(terminalId);
          const fate =
            retiredFate(terminalId) ??
            (await resolveTerminalFate(terminalId, known ?? hint));
          if (
            !isCurrent(operationRevision) ||
            !requestIsCurrent() ||
            (fate.kind !== "replaced" && fate.kind !== "gone")
          )
            return;
          // An untrusted hint must not seed shared pane or retirement facts.
          if ((known || !hint) && !retiredTerminals.has(terminalId))
            retireTerminal(terminalId, fate);
          args.safeSend(
            ws,
            terminalFatePayload(terminalId, fate),
            "terminal-closed",
          );
        };
        const intent = params.display;
        if (intent !== undefined && intent !== "take" && intent !== "join")
          return fail("display must be take or join");
        const display = args.displayOwnership;
        // Resolve the terminal server-side. The supplied pane_id is only
        // a geometry hint, never authority to claim a different pane.
        const resolvePane =
          intent ||
          display?.active() ||
          params.preserve_size === true ||
          !canSizeTerminal();
        const pane = resolvePane ? await paneIdOf(terminalId) : null;
        if (!requestIsCurrent()) return fail(CONNECTION_CHANGED_DURING_REQUEST);
        const who = args.socketIdentity?.(ws) ?? null;
        const eligible = canSizeTerminal() && params.preserve_size !== true;
        if (intent && eligible && display && who && pane) {
          const prior = attachmentTokens.get(ws)?.get(terminalId);
          if (prior) prior.pending = true;
          display.claim(
            pane,
            controller(ws, who, pane),
            false,
            intent === "take" ? "automatic" : "join",
          );
        }
        const managed = !!intent || !!(pane && display?.owner(pane));
        const preserveSize =
          !eligible ||
          (managed &&
            (!pane ||
              !display?.owner(pane) ||
              !display.permits(pane, who, ws)));
        // A scoped hello for a follower must not ask Herdr to solve a
        // separate geometry. This also covers an automatic take under a pin.
        const sibling =
          pane && !sharedTerminals.has(terminalId)
            ? knownSplitSource(pane)
            : undefined;
        const sourcePane = sibling?.thin.currentPaneId;
        const split =
          pane && sourcePane && (preserveSize || outranks(sourcePane, pane))
            ? sibling
            : undefined;
        let remembered = split
          ? { cols, rows, surface: split.thin.clientSurface }
          : preserveSize
            ? displaySizes.get(terminalId)
            : undefined;
        if (
          preserveSize &&
          !remembered &&
          !sharedTerminals.has(terminalId) &&
          args.readPaneSize
        ) {
          if (!pane) {
            await reportUnknownTerminal();
            return fail("unknown terminal pane");
          }
          remembered = await args.readPaneSize(pane);
          if (!requestIsCurrent())
            return fail(CONNECTION_CHANGED_DURING_REQUEST);
        }
        const currentShared = sharedTerminals.get(terminalId);
        if (preserveSize && currentShared && !currentShared.thin.isClosed) {
          cols = currentShared.cols;
          rows = currentShared.rows;
        } else if (remembered) {
          // No stream yet: open it at the display owner's last size rather
          // than this follower's, which would resize the pane for everyone.
          cols = remembered.cols;
          rows = remembered.rows;
        }
        if (remembered) surfaceSize = remembered.surface;
        const observed = observedGeometries.get(terminalId);
        if (
          !remembered &&
          surfaceSize &&
          observed &&
          observed.innerCols === cols &&
          observed.innerRows === rows &&
          Math.abs(observed.surfaceCols - surfaceSize.cols) <= 4 &&
          Math.abs(observed.surfaceRows - surfaceSize.rows) <= 4
        ) {
          surfaceSize = {
            cols: observed.surfaceCols,
            rows: observed.surfaceRows,
          };
        }
        const initialPaneIdHint =
          knownPanes.get(terminalId) ?? hint ?? undefined;

        const existingShared = sharedTerminals.get(terminalId);
        const sharedMode =
          existingShared && !existingShared.thin.isClosed ? "reused" : "new";
        const viewed = terminalViewers.get(ws) ?? new Map();
        const sequenced =
          params.frame_delta === true || encoding !== undefined || advanced;
        const needsInitialFrame = !viewed.has(terminalId) || sequenced;
        if (theme) hostThemes.set(ws, theme);
        terminals.set(ws, { terminalId, cols, rows });
        viewed.set(terminalId, {
          cols,
          rows,
          ...(preserveSize ? { follow: true } : {}),
        });
        terminalViewers.set(ws, viewed);
        if (sequenced) {
          const base =
            existingShared &&
            !existingShared.thin.isClosed &&
            typeof params.resume_seq === "number"
              ? resumeScreen(existingShared, ws, params.resume_seq)
              : undefined;
          const stream = ensureFrameStream(ws, terminalId);
          stream.discardViewport(encoding ?? "rows");
          stream.configure({
            paused: false,
            minIntervalMs: frameInterval ?? 0,
            deltaV2: options.deltaV2 ?? false,
            chunkBytes: options.chunkBytes ?? 0,
            binary: options.binary ?? false,
            adaptive: options.adaptive ?? false,
          });
          if (base) stream.resume(base);
        } else {
          const streams = frameStreams.get(ws);
          streams?.get(terminalId)?.dispose();
          streams?.delete(terminalId);
        }
        const tokens = attachmentTokens.get(ws) ?? new Map();
        const token = {
          canSize: canSizeTerminal,
          // A client may deliberately ask to watch even when allowed to size.
          passive: managed || params.preserve_size === true,
          pending: !!intent,
        };
        tokens.get(terminalId)?.releaseMic?.();
        tokens.set(terminalId, token);
        attachmentTokens.set(ws, tokens);
        const ownsAttempt = () =>
          attachmentTokens.get(ws)?.get(terminalId) === token;
        const attemptIsCurrent = () =>
          ownsAttempt() && requestIsCurrent() && isCurrent(operationRevision);
        let shared: SharedTerminalSession | null = null;
        try {
          shared = await getSharedTerminal(
            terminalId,
            cols,
            rows,
            attemptIsCurrent,
            surfaceSize,
            initialPaneIdHint,
            preserveSize || !!split,
          );
          if (attemptIsCurrent()) {
            clearIdle(shared);
            shared.viewers.add(ws);
            // The first frame can arrive before connect settles. Concurrent
            // joiners must already follow the opening viewer at that point.
            if (shared.connecting) {
              if (preserveSize || !mayLead(ws, shared))
                setViewport(ws, shared, true);
              else if (!shared.sizer)
                sizeShared(shared, ws, shared.cols, shared.rows, surfaceSize);
            }
            // Before the welcome when the stream is new, so Herdr never
            // promotes this client without colors.
            if (!shared.themeViewer || !shared.viewers.has(shared.themeViewer))
              reportViewerTheme(shared, ws, false);
          }
          await shared.connecting;
          const validate = () => {
            if (!isCurrent(operationRevision))
              throw new Error("terminal bridge disposed");
            if (
              !attemptIsCurrent() ||
              sharedTerminals.get(terminalId) !== shared ||
              shared.thin.isClosed
            )
              throw new Error("terminal attachment changed");
          };
          validate();
          // Recheck after connection readiness: another viewer may have created
          // or resized this stream while our attach awaited protocol discovery.
          if (shared.thin.currentPaneId)
            rememberFact(knownPanes, terminalId, shared.thin.currentPaneId);
          if (preserveSize || !mayLead(ws, shared)) {
            cols = shared.cols;
            rows = shared.rows;
            terminalViewers
              .get(ws)
              ?.set(terminalId, { cols, rows, follow: true });
            if (shared.sizer === ws) handOffSize(shared);
          } else {
            sizeShared(
              shared,
              ws,
              cols,
              rows,
              surfaceSize,
              intent ? `attach.${intent}` : "attach",
            );
          }
          if (
            intent === "take" &&
            sharedMode === "reused" &&
            shared.sizer === ws
          ) {
            // A warm stream has already run its connect-time pane.focus.
            // Promote the new geometry only after requesting the new grid.
            await focusViewer(ws, shared, attemptIsCurrent);
            validate();
          }
          syncSplitShells(shared);
          if (theme && drivesGeometry(ws, shared))
            reportViewerTheme(shared, ws);
          token.pending = false;
          if (intent || (sharedMode === "reused" && needsInitialFrame)) {
            shared.replayFrame?.(
              ws,
              terminalViewers.get(ws)?.get(terminalId) ?? { cols, rows },
            );
          }
          validate();
          if (retainMic && canSizeTerminal())
            tokens.get(terminalId)!.releaseMic = retainMic();
          logger.debug("terminal attached", {
            connection: args.connectionId ?? "legacy-default",
            client: args.clientLabel(ws),
            terminal: terminalId,
            viewers: shared.viewers.size,
            size: `${cols}x${rows}`,
            shared: sharedMode,
          });
          return reply({
            ok: true,
            endpoint: shared.thin.negotiation,
            ...(intent ? { controls_display: drivesGeometry(ws, shared) } : {}),
          });
        } catch (e) {
          // A superseded attach must not detach its replacement's viewer.
          const owned = ownsAttempt();
          if (owned) detachTerminalViewer(ws, terminalId, shared);
          // The endpoint does not know this terminal: find its pane's
          // current terminal so the viewer follows it instead of retrying.
          if (
            owned &&
            e instanceof Error &&
            UNKNOWN_TERMINAL_ERROR.test(e.message)
          ) {
            await reportUnknownTerminal();
          }
          throw e;
        }
      }

      const session = terminals.get(ws);
      const requestedTerminalId =
        typeof params.terminal_id === "string" && params.terminal_id
          ? params.terminal_id
          : session?.terminalId;
      const ownsRequestedTerminal = requestedTerminalId
        ? terminalViewers.get(ws)?.has(requestedTerminalId) === true
        : false;
      const shared =
        requestedTerminalId && ownsRequestedTerminal
          ? sharedTerminals.get(requestedTerminalId)
          : null;
      const thin = shared?.thin;
      if (method === "terminal.detach") {
        detachTerminalViewer(ws, requestedTerminalId ?? null);
        logger.debug("terminal detached", {
          connection: args.connectionId ?? "legacy-default",
          client: args.clientLabel(ws),
          terminal: requestedTerminalId ?? "none",
          viewers:
            requestedTerminalId && sharedTerminals.has(requestedTerminalId)
              ? sharedTerminals.get(requestedTerminalId)?.viewers.size
              : 0,
        });
        return reply({ ok: true });
      }
      if (method === "terminal.focus") {
        if (!thin || thin.isClosed || !shared || !requestedTerminalId) {
          return fail(NO_TERMINAL_ATTACHED_MESSAGE);
        }
        const focused = await focusViewer(ws, shared, requestIsCurrent);
        return reply(focused ? { ok: true } : { ok: true, skipped: true });
      }
      if (method === "terminal.link.resolve") {
        if (!thin || !shared || !requestedTerminalId)
          return fail(NO_TERMINAL_ATTACHED_MESSAGE);
        const { frame, row, col } = params;
        const viewport = terminalViewers.get(ws)?.get(requestedTerminalId);
        if (
          typeof frame !== "string" ||
          typeof row !== "number" ||
          typeof col !== "number" ||
          !Number.isInteger(row) ||
          !Number.isInteger(col) ||
          row < 0 ||
          col < 0 ||
          !viewport ||
          row >= viewport.rows ||
          col >= viewport.cols
        )
          return fail("Valid terminal link frame and cell required");
        const validate = await waitForOwnedTerminal(
          ws,
          requestedTerminalId,
          shared,
          requestIsCurrent,
        );
        const result = await thin.resolveLink(frame, row, col);
        validate();
        return reply({
          ...result,
          regions: result.regions
            .filter((r) => r.row < viewport.rows && r.start_col < viewport.cols)
            .map((r) => ({
              ...r,
              end_col: Math.min(r.end_col, viewport.cols - 1),
            })),
        });
      }
      if (method === "terminal.host_theme") {
        const theme = parseHostTheme(params);
        if (!theme) return fail("valid host theme colors required");
        hostThemes.set(ws, theme);
        let nudged = false;
        for (const shared of sharedTerminals.values()) {
          if (!shared.viewers.has(ws) || !drivesGeometry(ws, shared)) continue;
          nudged = reportViewerTheme(shared, ws, !nudged) || nudged;
        }
        return reply({ ok: true });
      }
      if (method === "terminal.frame_ack") {
        // The request form of the one-way acknowledgement, for pages that
        // predate it and for resync requests.
        return reply({
          ok: acknowledgeFrame(ws, requestedTerminalId, params),
        });
      }
      if (method === "terminal.stream") {
        // Thin this browser's frames, e.g. a phone previewing a pane that
        // another device displays. Other viewers keep their full rate.
        let stream = requestedTerminalId
          ? frameStreams.get(ws)?.get(requestedTerminalId)
          : undefined;
        const interval =
          params.min_frame_interval_ms === undefined
            ? undefined
            : frameIntervalFromParams(params.min_frame_interval_ms);
        if (interval === null)
          return fail(
            "min_frame_interval_ms must be an integer from 0 to 10000",
          );
        if (params.paused !== undefined && typeof params.paused !== "boolean")
          return fail("paused must be a boolean");
        if (params.resync !== undefined && typeof params.resync !== "boolean")
          return fail("resync must be a boolean");
        const upgrading = !stream;
        if (!stream) {
          if ((!encoding && !advanced) || !shared || !requestedTerminalId)
            return reply({ ok: false });
          stream = ensureFrameStream(ws, requestedTerminalId);
        }
        // Resuming sends only changed rows; `resync` asks for a full frame
        // from a viewer that discarded its screen while paused.
        stream.configure({
          ...options,
          encoding,
          minIntervalMs: interval,
          paused: params.paused as boolean | undefined,
          resync: params.resync === true,
        });
        if (upgrading && requestedTerminalId) {
          const viewport = terminalViewers.get(ws)?.get(requestedTerminalId);
          if (viewport) shared?.replayFrame?.(ws, viewport);
        }
        return reply({ ok: true, ...stream.settings });
      }
      if (method === "terminal.input" || method === "terminal.key") {
        if (!thin || thin.isClosed || !shared || !requestedTerminalId) {
          return fail(NO_TERMINAL_ATTACHED_MESSAGE);
        }
        let input: Buffer | null = null;
        let keys: TerminalKey[] | null = null;
        if (method === "terminal.key") {
          keys = parseTerminalKeys(params.keys);
          if (!keys) return fail("invalid terminal keys");
        } else {
          const b64 = optionalString(params, "data") ?? "";
          if (!b64 || !STANDARD_BASE64_RE.test(b64)) {
            return fail("invalid terminal input");
          }
          input = Buffer.from(b64, "base64");
          if (input.length === 0) return fail("terminal input required");
        }
        const validateAttachment = shared.connecting
          ? await waitForOwnedTerminal(
              ws,
              requestedTerminalId,
              shared,
              requestIsCurrent,
            )
          : ownedTerminalValidator(
              ws,
              requestedTerminalId,
              shared,
              requestIsCurrent,
            );
        validateAttachment();
        frameStreams.get(ws)?.get(requestedTerminalId)?.noteInput();
        const claimsGeometry = drivesGeometry(ws, shared);
        clipboardTarget = {
          ws,
          terminalId: requestedTerminalId,
          inputAt: Date.now(),
          session: shared,
        };
        const inputPane = knownPanes.get(requestedTerminalId);
        if (inputPane) args.onPaneInput?.(inputPane);
        // A theme nudge is a blur/refocus pair that also claims geometry.
        if (claimsGeometry) reportViewerTheme(shared, ws);
        if (keys) thin.keys(keys, claimsGeometry);
        else thin.input(input!, claimsGeometry);
        return reply({ ok: true });
      }
      if (method === "terminal.resize") {
        if (!thin || !shared || !requestedTerminalId)
          return fail(NO_TERMINAL_ATTACHED_MESSAGE);
        const cols = terminalDimension(params, "cols", 100, TERMINAL_MAX_COLS);
        const rows = terminalDimension(params, "rows", 30, TERMINAL_MAX_ROWS);
        const validate = await waitForOwnedTerminal(
          ws,
          requestedTerminalId,
          shared,
          requestIsCurrent,
        );
        validate();
        // Coalesce concurrent viewport changes for this attachment. Even
        // a return to the existing grid supersedes a pending resize.
        const token = attachmentTokens.get(ws)?.get(requestedTerminalId);
        if (token && mayLead(ws, shared)) {
          const intent = {};
          token.resizeIntent = intent;
          if (cols !== shared.cols || rows !== shared.rows) {
            await Bun.sleep(16);
            validate();
            if (token.resizeIntent !== intent) return reply({ ok: true });
          }
        }
        if (!mayLead(ws, shared)) {
          setViewport(ws, shared, true);
          if (shared.sizer === ws) handOffSize(shared);
          const pane = paneOfTerminal(requestedTerminalId);
          const reason =
            pane && args.displayOwnership?.owner(pane)
              ? "display_owner"
              : "follow";
          return reply({ ok: true, skipped: true, reason });
        }
        // A resize updates this endpoint's desired surface, but Herdr
        // resizes the PTYs only from the tab's current controller. A
        // sibling split may still hold it when the display moves here.
        const pane = paneOfTerminal(requestedTerminalId);
        const previous = tabGeometrySource(shared);
        const takeDisplay =
          (shared.displayTransferred || shared.sizer !== ws) &&
          (shared.cols !== cols || shared.rows !== rows || thin.hasSiblings) &&
          pane &&
          args.displayOwnership?.owner(pane);
        shared.displayTransferred = false;
        sizeShared(shared, ws, cols, rows);
        if (takeDisplay || previous !== tabGeometrySource(shared))
          await focusViewer(ws, shared, requestIsCurrent);
        return reply({ ok: true });
      }
      if (method === "terminal.scroll") {
        if (!thin || !shared || !requestedTerminalId)
          return fail(NO_TERMINAL_ATTACHED_MESSAGE);
        const direction = params.direction === "up" ? "up" : "down";
        const lines = optionalNumber(params, "lines") ?? 3;
        const column = typeof params.column === "number" ? params.column : null;
        const row = typeof params.row === "number" ? params.row : null;
        if (params.source === "page-key") {
          // The endpoint speaks shell.input.semantic.v1 (Herdr >= 0.9.0),
          // which routes PageUp/PageDown by PTY modes.
          const validateAttachment = await waitForOwnedTerminal(
            ws,
            requestedTerminalId,
            shared,
            requestIsCurrent,
          );
          validateAttachment();
          const inputPane = knownPanes.get(requestedTerminalId);
          if (inputPane) args.onPaneInput?.(inputPane);
          // Herdr chooses application input versus shell scrollback from the
          // actual PTY modes. pane.scroll always means history and bypasses nano.
          thin.input(
            Buffer.from(direction === "up" ? "\x1b[5~" : "\x1b[6~"),
            drivesGeometry(ws, shared),
          );
          return reply({ ok: true });
        }
        // Explicit half-page shortcuts use pane.scroll; wheel input reaches
        // mouse-aware apps as pane input.
        const source = params.source === "history" ? "page-key" : "wheel";
        if (thin.isClosed) return fail(NO_TERMINAL_ATTACHED_MESSAGE);
        thin.scroll(
          direction,
          lines,
          column,
          row,
          source,
          drivesGeometry(ws, shared),
        );
        return reply({ ok: true });
      }
      return fail(`unknown terminal method: ${method}`);
    } catch (e) {
      return fail((e as Error).message);
    }
  }

  /**
   * Releases room in a viewer's frame window (`seq`) or restarts its stream
   * from a full frame (`resync`). False when the socket has no such stream.
   */
  function acknowledgeFrame(
    ws: ServerWebSocket<unknown>,
    terminalId: string | null | undefined,
    params: Record<string, unknown>,
  ): boolean {
    const stream = terminalId
      ? frameStreams.get(ws)?.get(terminalId)
      : undefined;
    if (!stream) return false;
    if (params.resync === true) stream.resync();
    else if (typeof params.seq === "number") stream.ack(params.seq);
    return true;
  }

  function handleBinaryAck(
    ws: ServerWebSocket<unknown>,
    bytes: Uint8Array | BinaryAck,
  ): boolean {
    const ack = bytes instanceof Uint8Array ? decodeBinaryAck(bytes) : bytes;
    if (
      !ack ||
      disposed ||
      ack.connection_id !== (args.connectionId ?? "") ||
      (ack.connection_generation !== undefined &&
        ack.connection_generation !== args.connectionGeneration) ||
      !terminalViewers.get(ws)?.has(ack.terminal_id)
    )
      return false;
    return acknowledgeFrame(ws, ack.terminal_id, ack);
  }

  /**
   * Composer, paste, and key RPCs address a pane, not a terminal stream, but
   * they are input from this browser all the same: let a copy the pane app
   * makes in response (OSC 52) come back to it.
   */
  function notePaneInput(ws: ServerWebSocket<unknown>, paneId: string) {
    for (const terminalId of terminalViewers.get(ws)?.keys() ?? []) {
      const session = sharedTerminals.get(terminalId);
      if (session && paneOfTerminal(terminalId) === paneId) {
        frameStreams.get(ws)?.get(terminalId)?.noteInput();
        clipboardTarget = { ws, terminalId, inputAt: Date.now(), session };
        return;
      }
    }
  }

  function cleanupWs(ws: ServerWebSocket<unknown>) {
    focusIntents.delete(ws);
    focusChains.delete(ws);
    hostThemes.delete(ws);
    detachTerminalViewer(ws);
    args.displayOwnership?.forgetSocket(ws);
  }

  function viewedTerminals(ws: ServerWebSocket<unknown>): string[] {
    return Array.from(terminalViewers.get(ws)?.keys() ?? []);
  }

  function endpointAvailability() {
    return Object.fromEntries(
      Array.from(sharedTerminals, ([id, session]) => [
        id,
        session.thin.negotiation,
      ]),
    );
  }

  function statusTerminals() {
    return Array.from(sharedTerminals.values()).map((session) => ({
      terminal_id: session.terminalId,
      viewers: session.viewers.size,
    }));
  }

  function refreshSurfaceCodecs() {
    if (disposed) return;
    surfaceSettingsRevision += 1;
    for (const shared of sharedTerminals.values()) {
      shared.lastError = "terminal_configuration_changed";
      shared.thin.close();
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(trailing);
    for (const timer of retries) clearTimeout(timer);
    retries.clear();
    stopDisplayChanges?.();
    lifecycleRevision += 1;
    for (const ws of terminalViewers.keys()) detachTerminalViewer(ws);
    for (const shared of Array.from(sharedTerminals.values())) {
      clearIdle(shared);
      shared.thin.close();
    }
    sharedTerminals.clear();
    warmTerminals.clear();
    terminalViewers.clear();
    attachmentTokens.clear();
    focusIntents.clear();
    focusChains.clear();
    terminals.clear();
    knownPanes.clear();
    displaySizes.clear();
    retiredTerminals.clear();
  }

  return {
    /** The terminal a socket's terminal RPCs default to (its last attach). */
    currentTerminalId: (ws: ServerWebSocket<unknown>): string | null =>
      terminals.get(ws)?.terminalId ?? null,
    createFromTerminal,
    endpointAvailability,
    handleTerminalRpc,
    acknowledgeFrame,
    handleBinaryAck,
    cleanupWs,
    notePaneInput,
    viewedTerminals,
    statusTerminals,
    refreshSurfaceCodecs,
    reconcileTerminals,
    paneRemoved,
    forgetPane,
    dispose,
  };
}
