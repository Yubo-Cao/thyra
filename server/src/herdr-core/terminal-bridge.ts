import type { ServerWebSocket } from "bun";
import type {
  EndpointWelcome,
  TerminalHistoryData,
  Events,
} from "../../../shared/protocol/generated";
import {
  parseTerminalKeys,
  type TerminalKey,
} from "../../../shared/terminalKey";
import type { SafeSend } from "../bridge/client-registry";
import type { WireEncoding } from "../../../shared/wireCodec";
import { encodeBinaryFrame } from "../bridge/terminal-binary";
import {
  appendHistory,
  compressAdaptivePayload,
  MAX_BINARY_OUTPUT,
} from "../bridge/terminal-dict-lz";
import { optionalNumber, optionalString } from "../utils/rpc-params";
import type { Logger } from "../utils/logger";
import type { AppearancePortal } from "./appearance-portal";
import type { HerdrCoreClient, HcTerminalStream } from "./client";
import {
  type DisplayController,
  type DisplayOwnership,
  type SocketIdentity,
  validDisplayPaneId,
} from "./display-ownership";
import { normalizeHcKey } from "./rpc-adapter";
import {
  encodeMouseWheel,
  encodePaste,
  encodeTerminalKey,
  encodeTerminalKeys,
  validateTerminalWriteInput,
  KeyboardModeTracker,
  legacySingleKeyToTerminalKey,
  ModeSyncTracker,
  namedKeyToTerminalKey,
  TerminalStitchTracker,
} from "./terminal-key-encoder";
import type { HcDisplayFacts, HcReadResult } from "./types";
import { ClipboardScanner } from "./clipboard-scanner";
import { GrokThemeSync, observeGrok } from "./grok-theme-sync";
import { framePacing, StreamCredit, ViewerCredit } from "./viewer-credit";

const MAX_TERMINAL_COLS = 1000;
const MAX_TERMINAL_ROWS = 500;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const MAX_HISTORY_LINES = 1000;
const MAX_PREVIEW_LINES = 200;
const MAX_ATTACH_HISTORY_LINES = 10_000;
/** Output this soon after a viewer's keystroke is its echo: send it at once. */
const INPUT_BOOST_MS = 300;
/**
 * Scroll wheel redraws can take longer than keystroke echoes and pipeline
 * several batches during high-RTT flings: allow a small bounded window of
 * unpaced frames so TUI smooth scroll does not stall a full extra RTT.
 */
const SCROLL_BOOST_MS = 900;
const SCROLL_BOOST_MAX_FRAMES = 4;
/**
 * How long a program gets to answer input before the page is told that the
 * screen reflects it, as in mosh.
 */
const ECHO_SETTLE_MS = 50;
/** Input this close together shares one `terminal.input_echo`. */
const ECHO_BATCH_MS = 20;
/** Sent frames may wait this long (or eight round trips) for acknowledgement. */
const ACK_TIMEOUT_MS = 10_000;
/** Delays before retrying a repaint whose replacement stream failed to open. */
const RESTREAM_RETRIES = [500, 2_000, 5_000];
/** Wheel notches or cursor keys one scroll request may send, as before herdr-core. */
const ALTERNATE_SCROLL_MAX_LINES = 8;
/**
 * How long after a SIZE_CONTROL marker to decide who sizes the terminal:
 * one change reaches each of this bridge's streams as its own marker.
 */
const CONTROL_CHECK_MS = 30;
/** How long `herdr-core` may take to confirm the viewer this bridge made lead. */
const LEAD_CONFIRM_MS = 5_000;

export type HostRgb = { r: number; g: number; b: number };
export interface ParsedHostTheme {
  appearance: "dark" | "light";
  foreground: HostRgb;
  background: HostRgb;
  cursor?: HostRgb;
  palette: Array<[number, HostRgb]>;
}

const HEX_RGB_PATTERN = /^#([0-9a-fA-F]{6})$/;

function parseHexRgb(value: unknown): HostRgb | null {
  if (typeof value !== "string") return null;
  const match = HEX_RGB_PATTERN.exec(value.trim());
  if (!match) return null;
  const hex = match[1]!;
  return {
    r: Number.parseInt(hex.slice(0, 2), 16),
    g: Number.parseInt(hex.slice(2, 4), 16),
    b: Number.parseInt(hex.slice(4, 6), 16),
  };
}

export function parseHostTheme(
  params: Record<string, unknown>,
): ParsedHostTheme | null {
  const appearance = params.appearance;
  if (appearance !== "dark" && appearance !== "light") return null;
  const foreground = parseHexRgb(params.foreground);
  const background = parseHexRgb(params.background);
  if (!foreground || !background) return null;
  const cursor = parseHexRgb(params.cursor) ?? undefined;
  const palette: Array<[number, HostRgb]> = [];
  if (Array.isArray(params.palette)) {
    const limit = Math.min(params.palette.length, 256);
    for (let i = 0; i < limit; i++) {
      const rgb = parseHexRgb(params.palette[i]);
      if (rgb) palette.push([i, rgb]);
    }
  }
  return {
    appearance,
    foreground,
    background,
    ...(cursor ? { cursor } : {}),
    palette,
  };
}

function rgbToHex({ r, g, b }: HostRgb): string {
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

function toHcDisplayFacts(theme: ParsedHostTheme): HcDisplayFacts {
  const palette: Record<number, string> = {};
  for (const [idx, rgb] of theme.palette) {
    palette[idx] = rgbToHex(rgb);
  }
  return {
    appearance: theme.appearance,
    fg: rgbToHex(theme.foreground),
    bg: rgbToHex(theme.background),
    ...(theme.cursor ? { cursor: rgbToHex(theme.cursor) } : {}),
    ...(theme.palette.length > 0 ? { palette } : {}),
  };
}

/** Up to `count` lines from the end, ignoring trailing blank lines. */
function lastLines(text: string, count: number): string {
  const rows = text.split("\n");
  while (rows.length > 0 && rows[rows.length - 1]!.trim() === "") rows.pop();
  return rows.slice(-count).join("\n");
}

function clampDim(
  value: number | undefined,
  fallback: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(value)));
}

export type PaneTerminal = {
  paneId?: string;
  terminalId?: string;
  workspaceId?: string;
};

interface ViewerAttachment {
  ws: ServerWebSocket<unknown>;
  terminalId: string;
  paneId: string | null;
  stream: HcTerminalStream;
  /** The grid this viewer's frames report: the shared grid, or the observed size. */
  cols: number;
  rows: number;
  /** This viewer's own viewport, applied while it sizes the terminal. */
  wantCols: number;
  wantRows: number;
  /**
   * The size last sent on this stream. `herdr-core` applies any writable
   * viewer's RESIZE at once and re-applies it when that viewer types or
   * focuses, so every follower keeps the shared grid here.
   */
  hcCols: number;
  hcRows: number;
  /** Frames carry `follow: true`: another viewer sizes the terminal. */
  follow: boolean;
  /** The grid and follow flag of the last frame this viewer was sent. */
  reported?: { cols: number; rows: number; follow: boolean };
  /** Attached with `observe`: `herdr-core` ignores its input and size. */
  observe: boolean;
  /** Never sizes without a display claim (View, `preserve_size`, negotiated). */
  passive: boolean;
  /** `herdr-core` last said (SIZE_CONTROL) that this viewer's size counts. */
  coreLeads: boolean;
  /** It stopped counting since the last control check. */
  lostLead?: boolean;
  /** Asked to lead (a RESIZE) at this time, not confirmed by a marker yet. */
  leadAskedAt?: number;
  /** Attach order: without a display owner the latest eligible viewer sizes. */
  order: number;
  /** Arrival sequence of this attachment on its socket (for detach ordering). */
  attachSeq: number;
  /** Main-screen history lines each full paint seeds the viewer's scrollback with. */
  historyLines: number;
  /** Host display facts, kept to open a replacement stream. */
  displayFacts?: HcDisplayFacts;
  authorized: () => boolean;
  grok: boolean;
  busy: boolean;
  /** Active stream generation; bytes of replaced streams are dropped. */
  streamGeneration: number;
  /** Monotonic allocator for candidate replacement streams. */
  nextStreamGeneration: number;
  restreaming?: Promise<void>;
  /** Consecutive failed restreams, to retry a missed repaint with backoff. */
  restreamFailures?: number;
  restreamRetry?: ReturnType<typeof setTimeout>;
  canSize: boolean;
  binary: boolean;
  paused: boolean;
  mouseReporting: boolean;
  alternateScreen: boolean;
  modeSync: ModeSyncTracker;
  keyboardMode: KeyboardModeTracker;
  clipboard: ClipboardScanner;
  frameSeq: number;
  hasSentFirstPaint: boolean;
  /** CREDIT paced by the page's frame acknowledgements. */
  credit: ViewerCredit;
  /**
   * The rolling ThyraDictLZ history after the last binary frame, which the
   * page rebuilds from the same frames. Undefined resets it on the next one.
   */
  dictHistory?: Uint8Array;
  /** Stream output that arrived in this event-loop turn, sent as one frame. */
  outbox?: {
    chunks: Uint8Array[];
    bytes: number;
    full: boolean;
    lane: StreamCredit;
  };
  /** Output was dropped while paused, so resuming needs a fresh paint. */
  missedWhilePaused: boolean;
  /** The page asked for RTT-paced frames (`adaptive`). */
  adaptive: boolean;
  /** The newest numbered input, and the newest one confirmed. */
  inputSeq?: number;
  echoedSeq?: number;
  echoTimer?: ReturnType<typeof setTimeout>;
  /** When this viewer last typed, so its echo is not paced. */
  lastInputAt?: number;
  /** When this viewer last scrolled, so pipelined TUI redraws stay smooth. */
  lastScrollAt?: number;
  lastFrameAt?: number;
  /** A flush is queued (microtask or timer) for the outbox. */
  flushArmed?: boolean;
  flushTimer?: ReturnType<typeof setTimeout>;
  /** Fires when sent frames go unacknowledged too long. */
  ackWatchdog?: ReturnType<typeof setTimeout>;
  /** The watchdog repainted; it waits for an acknowledgement to rearm. */
  ackLost?: boolean;
  /** Detached: queued output is dropped. */
  detached?: boolean;
  releaseMic?: () => void;
}

/** The page's negotiated outer codecs (`?enc=`), if any. */
function wireEncodingsOf(
  ws: ServerWebSocket<unknown>,
): ReadonlySet<WireEncoding> | undefined {
  const data = ws.data as { wireEncodings?: ReadonlySet<WireEncoding> } | null;
  return data && typeof data === "object" ? data.wireEncodings : undefined;
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Direct `herdr-core` terminal streaming bridge.
 *
 * Streams raw VT bytes straight from `hc`'s framed `terminal.attach` channel
 * to Web (`restty` / `libghostty-vt`) and Apple (`ThyraKit`) clients using
 * Thyra's `ByteFrame` / `BinaryFrame` wire envelopes, driven natively by `hc`'s
 * in-band `SIZE_CONTROL` and `CREDIT` flow control.
 */
/**
 * Methods a herdr-core terminal endpoint serves: the terminal stream methods
 * handled here, plus the pane/tab/workspace controls the rpc-adapter
 * implements. `pane.scroll` and `pane.link.resolve` are deliberately absent:
 * the adapter only stubs them.
 */
const HERDR_CORE_ENDPOINT_METHODS = [
  "terminal.attach",
  "terminal.detach",
  "terminal.input",
  "terminal.key",
  "terminal.resize",
  "terminal.focus",
  "terminal.host_theme",
  "terminal.history",
  "terminal.preview_text",
  "pane.focus",
  "tab.create",
  "workspace.create",
] as const;

export function createHerdrCoreTerminalBridge(args: {
  connectionId: string;
  connectionGeneration: number;
  client: HerdrCoreClient;
  remote?: boolean;
  resolveTerminalId: (paneOrTerminalId: string) => Promise<string>;
  lookupPaneId?: (terminalId: string) => Promise<string | null>;
  logger: Logger;
  safeSend: SafeSend;
  clientLabel: (ws: ServerWebSocket<unknown>) => string;
  markRpcError: (
    ws: ServerWebSocket<unknown>,
    id: string | null | undefined,
    detail?: string,
  ) => void;
  onPaneInput?: (paneId: string) => void;
  onPaneAlternateScreen?: (paneId: string, active: boolean) => void;
  onForgetPane?: (paneId: string) => void;
  onWorkspaceGone?: (workspaceId: string) => void;
  /** Which device sizes each pane (see docs/ARCHITECTURE.md). */
  displayOwnership?: DisplayOwnership;
  /** Per-terminal XDG appearance portal for live, non-intrusive TUI theming. */
  appearancePortal?: AppearancePortal;
  socketIdentity?: (ws: ServerWebSocket<unknown>) => SocketIdentity | null;
  /** How long sent frames may go unacknowledged before a repaint (tests). */
  ackTimeoutMs?: number;
  /**
   * Quiet gap between pasted text and trailing submit keys in `writeInput`
   * so TUIs (Cursor, Codex, Claude Code) close their paste state before Enter.
   */
  pasteEnterDelayMs?: number;
}) {
  // Each WebSocket may attach multiple terminals simultaneously (e.g. splits).
  const bySocket = new Map<
    ServerWebSocket<unknown>,
    Map<string, ViewerAttachment>
  >();
  const themes = new WeakMap<
    ServerWebSocket<unknown>,
    { seq: number; facts: HcDisplayFacts }
  >();
  const displayFor = (ws: ServerWebSocket<unknown>) => themes.get(ws)?.facts;
  const grokSync = new Map<string, GrokThemeSync>();
  // Per-socket monotonic RPC arrival sequence so a detach or newer attach
  // arriving while an earlier attach is awaiting authorize / resolveTerminalId /
  // lookupPaneId / openStream always wins over the stale attach.
  const MAX_DETACH_TOMBSTONES_PER_SOCKET = 256;
  const socketCleanupGen = new WeakMap<ServerWebSocket<unknown>, number>();
  const socketOpSeq = new Map<ServerWebSocket<unknown>, number>();
  // Insertion-ordered by ascending arrival sequence so minInFlight is O(1).
  const inFlightAttaches = new Map<
    ServerWebSocket<unknown>,
    Map<number, { requestedId?: string; resolvedId?: string }>
  >();
  const nextSocketOpSeq = (ws: ServerWebSocket<unknown>): number => {
    const seq = (socketOpSeq.get(ws) ?? 0) + 1;
    socketOpSeq.set(ws, seq);
    return seq;
  };
  const socketDetachAllSeq = new Map<ServerWebSocket<unknown>, number>();
  const socketAttachEpoch = new Map<
    ServerWebSocket<unknown>,
    Map<string, number>
  >();
  // Insertion-ordered by ascending detachSeq and hard-capped per socket so
  // pruning is O(1) amortized and slow attaches cannot grow memory unboundedly.
  const socketDetachTombstones = new Map<
    ServerWebSocket<unknown>,
    Map<string, number>
  >();
  const hasOlderInFlightAttach = (
    ws: ServerWebSocket<unknown>,
    seq: number,
  ): boolean => {
    const active = inFlightAttaches.get(ws);
    if (!active || active.size === 0) return false;
    const oldest = active.keys().next().value;
    return oldest !== undefined && oldest < seq;
  };
  const olderInFlightAttachMayTarget = (
    ws: ServerWebSocket<unknown>,
    tid: string,
    seq: number,
  ): boolean => {
    const active = inFlightAttaches.get(ws);
    if (!active || active.size === 0) return false;
    for (const [activeSeq, target] of active) {
      if (activeSeq >= seq) break;
      if (
        target.resolvedId === undefined ||
        target.requestedId === tid ||
        target.resolvedId === tid
      ) {
        return true;
      }
    }
    return false;
  };
  const currentSocketDetachSeq = (
    ws: ServerWebSocket<unknown>,
    tid: string,
  ): number =>
    Math.max(
      socketDetachAllSeq.get(ws) ?? 0,
      socketDetachTombstones.get(ws)?.get(tid) ?? 0,
    );
  const recordSocketDetachTombstone = (
    ws: ServerWebSocket<unknown>,
    tid: string,
    detachSeq: number,
  ) => {
    if (!olderInFlightAttachMayTarget(ws, tid, detachSeq)) return;
    let map = socketDetachTombstones.get(ws);
    if (!map) {
      map = new Map();
      socketDetachTombstones.set(ws, map);
    }
    const existing = map.get(tid) ?? 0;
    if (detachSeq <= existing) return;
    // Re-insert so map order stays strictly ascending by detachSeq.
    map.delete(tid);
    map.set(tid, detachSeq);
    while (map.size > MAX_DETACH_TOMBSTONES_PER_SOCKET) {
      const oldest = map.entries().next().value;
      if (!oldest) break;
      const [oldTid, oldSeq] = oldest;
      map.delete(oldTid);
      // Fail closed on overflow: no older attach can resurrect an evicted detach.
      socketDetachAllSeq.set(
        ws,
        Math.max(socketDetachAllSeq.get(ws) ?? 0, oldSeq),
      );
    }
  };
  const pruneSocketAttachEpochs = (
    ws: ServerWebSocket<unknown>,
    releasedTarget?: { seq: number; resolvedId?: string },
  ) => {
    const active = inFlightAttaches.get(ws);
    const minInFlight =
      active && active.size > 0
        ? (active.keys().next().value ?? Infinity)
        : Infinity;
    if (minInFlight === Infinity) {
      inFlightAttaches.delete(ws);
      socketDetachAllSeq.delete(ws);
      socketDetachTombstones.delete(ws);
    } else {
      const tombstones = socketDetachTombstones.get(ws);
      if (tombstones) {
        // Ascending by detachSeq: stop at the first entry still needed.
        for (const [tid, epoch] of tombstones) {
          if (epoch >= minInFlight) break;
          tombstones.delete(tid);
        }
        if (tombstones.size === 0) socketDetachTombstones.delete(ws);
      }
    }
    const epochs = socketAttachEpoch.get(ws);
    if (!epochs) return;
    const attached = bySocket.get(ws);
    if (releasedTarget?.resolvedId) {
      const tid = releasedTarget.resolvedId;
      if (!attached?.has(tid) && epochs.get(tid) === releasedTarget.seq) {
        epochs.delete(tid);
      }
    } else if (minInFlight === Infinity) {
      for (const tid of epochs.keys()) {
        if (!attached?.has(tid)) epochs.delete(tid);
      }
    }
    if (epochs.size === 0) socketAttachEpoch.delete(ws);
  };
  const reserveTerminalOp = (
    ws: ServerWebSocket<unknown>,
    kind: "attach" | "detach",
    requestedId?: string,
  ): { seq: number; wsGen: number; release(): void } => {
    const seq = nextSocketOpSeq(ws);
    const wsGen = socketCleanupGen.get(ws) ?? 0;
    const target: { requestedId?: string; resolvedId?: string } | undefined =
      kind === "attach" ? { requestedId } : undefined;
    if (target) {
      let map = inFlightAttaches.get(ws);
      if (!map) {
        map = new Map();
        inFlightAttaches.set(ws, map);
      }
      map.set(seq, target);
    }
    let released = false;
    return {
      seq,
      wsGen,
      release() {
        if (released) return;
        released = true;
        if (target) {
          inFlightAttaches.get(ws)?.delete(seq);
          pruneSocketAttachEpochs(ws, { seq, resolvedId: target.resolvedId });
        }
      },
    };
  };
  const currentSocketAttachEpoch = (
    ws: ServerWebSocket<unknown>,
    terminalId: string,
  ): number | undefined => socketAttachEpoch.get(ws)?.get(terminalId);
  const advanceSocketAttachEpoch = (
    ws: ServerWebSocket<unknown>,
    terminalId: string,
    seq: number,
  ): boolean => {
    if (seq < currentSocketDetachSeq(ws, terminalId)) return false;
    let map = socketAttachEpoch.get(ws);
    if (!map) {
      map = new Map();
      socketAttachEpoch.set(ws, map);
    }
    const current = map.get(terminalId) ?? 0;
    if (seq < current) return false;
    map.set(terminalId, seq);
    return true;
  };
  const attachSeqStillCurrent = (
    ws: ServerWebSocket<unknown>,
    terminalId: string,
    requestedId: string,
    attachSeq: number,
  ): boolean =>
    attachSeq >= currentSocketDetachSeq(ws, terminalId) &&
    currentSocketAttachEpoch(ws, terminalId) === attachSeq &&
    (requestedId === terminalId ||
      attachSeq >= currentSocketDetachSeq(ws, requestedId));
  const lastTerminalBySocket = new Map<ServerWebSocket<unknown>, string>();
  const allAttachments = new Set<ViewerAttachment>();
  /** Per-terminal serial input queue shared by direct writes, keystrokes and scroll. */
  const inputQueues = new Map<string, Promise<void>>();
  /**
   * Coordinates invasive full-screen history-stitch `terminal.read` operations
   * with live input writes; cleared immediately by core's post-stitch recovery
   * repaint (`CAN ESC ... ?9001[hl]`) or after the restore window ends.
   */
  const stitchTracker = new TerminalStitchTracker();
  const beginStitch = (terminalId: string) => stitchTracker.begin(terminalId);
  const endStitch = (
    terminalId: string,
    succeeded: boolean,
    durationMs?: number,
  ) => stitchTracker.end(terminalId, succeeded, durationMs);
  const markStitchUnresolved = (terminalId: string, durationMs?: number) =>
    stitchTracker.mark(terminalId, durationMs);
  const clearStitchUnresolved = (terminalId: string, force = false) =>
    stitchTracker.clear(terminalId, force);
  const waitForStitchClear = (terminalId: string, waitMs = 250) =>
    stitchTracker.wait(terminalId, waitMs);
  const pasteEnterDelayMs = Math.max(0, args.pasteEnterDelayMs ?? 200);
  const serializeTerminalInput = async <T>(
    terminalId: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const prev = inputQueues.get(terminalId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    inputQueues.set(terminalId, tail);
    try {
      return await run;
    } finally {
      if (inputQueues.get(terminalId) === tail) {
        inputQueues.delete(terminalId);
      }
    }
  };
  /** The credit lane of each opened stream. */
  const streamLanes = new WeakMap<HcTerminalStream, StreamCredit>();
  /** The viewer whose viewport sizes each terminal. */
  const sizers = new Map<string, ViewerAttachment>();
  /**
   * Each terminal's grid: the one this bridge applied, or the size
   * `herdr-core` reports when another of its viewers sizes the terminal.
   */
  const grids = new Map<string, { cols: number; rows: number }>();
  /** The size `herdr-core` last reported for each terminal. */
  const coreSizes = new Map<string, { cols: number; rows: number }>();
  /** Pending checks for which viewer `herdr-core` follows. */
  const controlChecks = new Map<string, ReturnType<typeof setTimeout>>();
  let attachOrder = 0;
  let disposed = false;

  const endpointWelcome = (extra: string[] = []): EndpointWelcome => ({
    generation: 1,
    serverVersion: args.client.helloInfo?.version ?? "herdr-core",
    methods: [...HERDR_CORE_ENDPOINT_METHODS],
    capabilities: ["herdr-core", ...extra],
  });

  const identityOf = (ws: ServerWebSocket<unknown>) =>
    args.socketIdentity?.(ws) ?? null;

  const attachmentsOf = (terminalId: string) =>
    [...allAttachments].filter((entry) => entry.terminalId === terminalId);

  /** The terminal's current grid in `herdr-core`, or null if unknown. */
  const terminalGrid = async (terminalId: string) => {
    const facts = (await args.client
      .call("terminal.get", { terminal: terminalId })
      .catch(() => null)) as { cols?: unknown; rows?: unknown } | null;
    const cols = facts?.cols;
    const rows = facts?.rows;
    return typeof cols === "number" &&
      typeof rows === "number" &&
      cols > 0 &&
      rows > 0
      ? { cols, rows }
      : null;
  };

  /**
   * Whether this viewer may size its terminal. A display owner decides for
   * its pane; without one, the current sizer keeps the grid until it leaves
   * and only a viewer that never negotiated display can inherit it.
   */
  function mayLead(
    entry: ViewerAttachment,
    replacing?: ViewerAttachment,
  ): boolean {
    if (!entry.canSize || entry.observe) return false;
    const display = args.displayOwnership;
    if (entry.paneId && display?.owner(entry.paneId))
      return display.permits(entry.paneId, identityOf(entry.ws), entry.ws);
    if (entry.passive) return false;
    const sizer = sizers.get(entry.terminalId);
    return (
      !sizer ||
      sizer === entry ||
      sizer === replacing ||
      !allAttachments.has(sizer)
    );
  }

  function controller(
    ws: ServerWebSocket<unknown>,
    who: SocketIdentity,
    paneId: string,
  ) {
    return {
      ...who,
      socket: ws,
      canInherit: () =>
        [...(bySocket.get(ws)?.values() ?? [])].some(
          (entry) => entry.paneId === paneId && entry.canSize && !entry.observe,
        ),
    };
  }

  function pushPortalAppearance(entry: ViewerAttachment) {
    const appearance = entry.displayFacts?.appearance;
    if (!appearance) return;
    const sizer = sizers.get(entry.terminalId);
    if (sizer && sizer !== entry) return;
    args.appearancePortal?.setAppearance(entry.terminalId, appearance);
  }

  function syncGrok(entry: ViewerAttachment) {
    const { terminalId: id, stream } = entry;
    const appearance = entry.displayFacts?.appearance;
    pushPortalAppearance(entry);
    // When Grok is live-connected to this terminal's XDG appearance portal,
    // `SettingChanged` already updated it with zero terminal input.
    if (args.appearancePortal?.hasSubscriber(id)) {
      grokSync.get(id)?.cancel();
      return;
    }
    const current = () =>
      !disposed &&
      sizers.get(id) === entry &&
      !entry.detached &&
      !entry.follow &&
      !entry.observe &&
      entry.stream === stream &&
      !stream.closed &&
      entry.authorized() &&
      mayLead(entry) &&
      entry.grok &&
      entry.alternateScreen &&
      entry.displayFacts?.appearance === appearance;
    if (!appearance || !current()) return;
    const sync = grokSync.get(id) ?? new GrokThemeSync();
    grokSync.set(id, sync);
    sync.request({
      appearance,
      current,
      remote: !!args.remote || id.includes("/"),
      inspect: () =>
        entry.paused ||
        entry.busy ||
        attachmentsOf(id).some(
          (viewer) =>
            performance.now() - (viewer.lastInputAt ?? -Infinity) < 400,
        )
          ? Promise.resolve(null)
          : observeGrok(args.client, id, entry.cols, entry.rows),
      write: (command, valid) =>
        serializeTerminalInput(id, async () => {
          if (
            !(await waitForStitchClear(id)) ||
            !valid() ||
            entry.paused ||
            entry.busy ||
            !entry.modeSync.isReady ||
            !entry.keyboardMode.modes().alternateScreen ||
            entry.lostLead ||
            (stream.sizeControl && !entry.coreLeads)
          )
            return false;
          stream.sendData(command);
          return true;
        }),
    });
  }

  function agentChanged(paneId: string, agent: unknown, status: unknown) {
    for (const entry of allAttachments) {
      if (entry.paneId !== paneId) continue;
      const wasGrok = entry.grok;
      const wasBusy = entry.busy;
      entry.grok = agent === "grok";
      entry.busy = status === "working" || status === "blocked";
      if (sizers.get(entry.terminalId) !== entry) continue;
      const sync = grokSync.get(entry.terminalId);
      if (!entry.grok) sync?.cancel();
      else if (!wasGrok || (wasBusy && !entry.busy && sync?.pendingAppearance))
        syncGrok(entry);
    }
  }

  /**
   * Keep a follower stream's size at the grid without making it the viewer
   * `herdr-core` follows: its later keystrokes then never move the grid.
   */
  function holdSize(entry: ViewerAttachment, cols: number, rows: number) {
    if (entry.observe || (entry.hcCols === cols && entry.hcRows === rows))
      return;
    entry.hcCols = cols;
    entry.hcRows = rows;
    entry.stream?.sendFacts({ size: { cols, rows } });
  }

  /** Apply a grid on the sizer, then keep every follower stream at it. */
  function applyGrid(terminalId: string, cols: number, rows: number) {
    grids.set(terminalId, { cols, rows });
    const sizer = sizers.get(terminalId);
    // The sizer resizes first, so a follower that typed last no longer
    // leads when its own size changes below.
    if (sizer && !sizer.observe) {
      if (sizer.paneId)
        args.displayOwnership?.sized(sizer.paneId, { cols, rows });
      sizer.cols = cols;
      sizer.rows = rows;
      if (sizer.hcCols !== cols || sizer.hcRows !== rows) {
        sizer.hcCols = cols;
        sizer.hcRows = rows;
        sizer.leadAskedAt = performance.now();
        sizer.stream.sendResize(cols, rows);
      } else if (
        !sizer.coreLeads &&
        !sizer.lostLead &&
        sizer.leadAskedAt === undefined
      ) {
        // Same grid dimensions during a handoff: promote this stream in
        // `herdr-core` once and arm `leadAskedAt` so `checkControl` waits for it.
        sizer.leadAskedAt = performance.now();
        sizer.stream.sendFocus(true);
      }
    }
    for (const entry of attachmentsOf(terminalId)) {
      if (entry === sizer || entry.observe) continue;
      entry.cols = cols;
      entry.rows = rows;
      holdSize(entry, cols, rows);
    }
  }

  /**
   * `herdr-core` reported a viewer's SIZE_CONTROL. Followers' frames carry
   * the terminal's real size, and a check runs once the burst is read: the
   * markers of one change reach each of this bridge's streams in turn.
   */
  function noteSizeControl(
    entry: ViewerAttachment,
    size: { cols: number; rows: number; leads: boolean },
    initial: boolean,
  ) {
    if (
      !initial &&
      entry.coreLeads &&
      !size.leads &&
      !attachmentsOf(entry.terminalId).some(
        (other) => other !== entry && other.coreLeads,
      )
    ) {
      entry.lostLead = true;
    }
    entry.coreLeads = size.leads;
    if (size.leads) {
      entry.leadAskedAt = undefined;
      for (const other of attachmentsOf(entry.terminalId)) {
        if (other !== entry) other.lostLead = false;
      }
    }
    if (size.cols <= 0 || size.rows <= 0) return;
    const terminalId = entry.terminalId;
    coreSizes.set(terminalId, { cols: size.cols, rows: size.rows });
    // A cold viewer learns the terminal's grid from its first marker.
    if (initial && !grids.has(terminalId))
      grids.set(terminalId, { cols: size.cols, rows: size.rows });
    if (sizers.get(terminalId) !== entry && !entry.observe) {
      if (entry.cols !== size.cols || entry.rows !== size.rows) {
        // Output queued before the marker belongs to the old grid.
        flushOutbox(entry);
        entry.cols = size.cols;
        entry.rows = size.rows;
        announce(entry);
      }
    }
    if (!initial) scheduleControlCheck(terminalId);
  }

  function scheduleControlCheck(terminalId: string) {
    clearTimeout(controlChecks.get(terminalId));
    controlChecks.set(
      terminalId,
      setTimeout(() => {
        controlChecks.delete(terminalId);
        checkControl(terminalId);
      }, CONTROL_CHECK_MS),
    );
  }

  /**
   * Another `herdr-core` viewer (herdr-app, another bridge) took the
   * terminal by typing, focusing or resizing there: none of this bridge's
   * streams leads and the grid moved or a stream lost the lead. Every page
   * here follows that grid, and no display owner here sizes it again until
   * a page takes control.
   */
  function checkControl(terminalId: string) {
    if (disposed) return;
    const entries = attachmentsOf(terminalId);
    // A handoff between this bridge's own viewers: the old leader's marker
    // can arrive well before the new one's on a busy host.
    const askedAt = sizers.get(terminalId)?.leadAskedAt;
    if (
      askedAt !== undefined &&
      performance.now() - askedAt < LEAD_CONFIRM_MS
    ) {
      scheduleControlCheck(terminalId);
      return;
    }
    const lost = entries.some((entry) => entry.lostLead);
    for (const entry of entries) entry.lostLead = false;
    const size = coreSizes.get(terminalId);
    if (!entries.length || !size || entries.some((entry) => entry.coreLeads))
      return;
    const grid = grids.get(terminalId);
    const moved = !grid || grid.cols !== size.cols || grid.rows !== size.rows;
    if (!lost && !moved) return;
    args.logger.debug("another viewer sizes the terminal", {
      terminal: terminalId,
      cols: size.cols,
      rows: size.rows,
    });
    sizers.delete(terminalId);
    grids.set(terminalId, { ...size });
    const panes = new Set<string>();
    for (const entry of entries) {
      // A page without display claims must not take it straight back.
      entry.passive = true;
      if (!entry.observe) {
        flushOutbox(entry);
        entry.cols = size.cols;
        entry.rows = size.rows;
        holdSize(entry, size.cols, size.rows);
      }
      if (entry.paneId) panes.add(entry.paneId);
    }
    const display = args.displayOwnership;
    for (const paneId of panes)
      if (display?.owner(paneId)) display.forgetPane(paneId);
    settle(terminalId);
  }

  /**
   * A changed grid or follow flag reaches even a quiet stream as an empty
   * frame, so a mirror rescales without waiting for output.
   */
  function announce(entry: ViewerAttachment) {
    // Queued output belongs before the new metadata.
    flushOutbox(entry);
    const last = entry.reported;
    if (
      entry.frameSeq === 0 ||
      !last ||
      (last.cols === entry.cols &&
        last.rows === entry.rows &&
        last.follow === entry.follow)
    )
      return;
    emitFrame(entry, new Uint8Array(0), false);
  }

  /** Set each viewer's follow flag and announce what changed. */
  function settle(terminalId: string) {
    const sizer = sizers.get(terminalId);
    const entries = attachmentsOf(terminalId);
    for (const entry of entries) {
      const previouslyFollowing = entry.follow;
      entry.follow = entry !== sizer;
      if (previouslyFollowing && !entry.follow) syncGrok(entry);
      announce(entry);
    }
    if (sizer) pushPortalAppearance(sizer);
    else if (entries.length === 1) pushPortalAppearance(entries[0]!);
    if (!sizer) grokSync.get(terminalId)?.cancel();
  }

  /** Pick the terminal's sizer, apply its viewport and replay follow flags. */
  function reconcile(terminalId: string) {
    if (disposed) return;
    let sizer = sizers.get(terminalId);
    if (sizer && (!allAttachments.has(sizer) || !mayLead(sizer))) {
      sizers.delete(terminalId);
      sizer = undefined;
    }
    const entries = attachmentsOf(terminalId);
    sizer ??= entries
      .filter((entry) => mayLead(entry))
      .sort((a, b) => b.order - a.order)
      .at(0);
    if (sizer) {
      sizers.set(terminalId, sizer);
      applyGrid(terminalId, sizer.wantCols, sizer.wantRows);
    }
    settle(terminalId);
  }

  const reconcilePane = (paneId: string) => {
    const terminals = new Set<string>();
    for (const entry of allAttachments)
      if (entry.paneId === paneId) terminals.add(entry.terminalId);
    for (const terminalId of terminals) reconcile(terminalId);
  };

  // A take, release or expiry moves the grid. Once display control is
  // negotiated, an expired owner never falls back to the first-viewer rule.
  const stopDisplayChanges = args.displayOwnership?.subscribe((paneId) => {
    for (const entry of allAttachments)
      if (entry.paneId === paneId) entry.passive = true;
    reconcilePane(paneId);
  });

  const sendJson = (
    ws: ServerWebSocket<unknown>,
    payload: Record<string, unknown>,
    context: string,
  ) => {
    return args.safeSend(
      ws,
      JSON.stringify({
        connection_id: args.connectionId,
        connection_generation: args.connectionGeneration,
        ...payload,
      }),
      context,
    );
  };

  const reply = (
    ws: ServerWebSocket<unknown>,
    id: string,
    result: unknown,
    context: string,
  ) => {
    sendJson(ws, { id, result }, context);
  };

  const replyError = (
    ws: ServerWebSocket<unknown>,
    id: string,
    _context: string,
    error: unknown,
  ) => {
    const message = error instanceof Error ? error.message : String(error);
    args.markRpcError(ws, id, message);
    sendJson(ws, { id, error: { message } }, _context);
  };

  const getAttachment = (
    ws: ServerWebSocket<unknown>,
    terminalId?: string,
  ): ViewerAttachment | undefined => {
    const map = bySocket.get(ws);
    if (!map) return undefined;
    const target = terminalId ?? lastTerminalBySocket.get(ws);
    return target ? map.get(target) : undefined;
  };

  const detachEntry = (
    entry: ViewerAttachment,
    notifyClosedReason?: string,
    handOff = true,
  ) => {
    entry.detached = true;
    entry.modeSync.wake();
    entry.outbox = undefined;
    clearTimeout(entry.flushTimer);
    clearTimeout(entry.ackWatchdog);
    clearTimeout(entry.restreamRetry);
    const map = bySocket.get(entry.ws);
    if (map?.get(entry.terminalId) === entry) {
      map.delete(entry.terminalId);
      if (map.size === 0) bySocket.delete(entry.ws);
    }
    pruneSocketAttachEpochs(entry.ws);
    if (lastTerminalBySocket.get(entry.ws) === entry.terminalId) {
      const remaining = map ? [...map.keys()].at(-1) : undefined;
      if (remaining) lastTerminalBySocket.set(entry.ws, remaining);
      else lastTerminalBySocket.delete(entry.ws);
    }
    allAttachments.delete(entry);
    if (entry.coreLeads) {
      // Any sibling `lostLead` while this viewer led came from this bridge.
      for (const other of attachmentsOf(entry.terminalId)) {
        other.lostLead = false;
      }
    }
    entry.releaseMic?.();
    entry.releaseMic = undefined;
    entry.stream.close();
    if (sizers.get(entry.terminalId) === entry) {
      grokSync.get(entry.terminalId)?.cancel();
      sizers.delete(entry.terminalId);
      // A detached owner keeps its claim, so a follower inherits only
      // without one (or after an explicit View release).
      if (handOff) reconcile(entry.terminalId);
    }
    if (!attachmentsOf(entry.terminalId).length) {
      grokSync.delete(entry.terminalId);
      grids.delete(entry.terminalId);
      coreSizes.delete(entry.terminalId);
      clearTimeout(controlChecks.get(entry.terminalId));
      controlChecks.delete(entry.terminalId);
    }
    if (notifyClosedReason) {
      sendJson(
        entry.ws,
        {
          terminal_closed: {
            terminal_id: entry.terminalId,
            ...(entry.paneId ? { pane_id: entry.paneId } : {}),
            reason: notifyClosedReason,
          },
        },
        "terminal-closed",
      );
    }
  };

  /** Send one frame; returns its sequence, or undefined when dropped. */
  const emitFrame = (
    entry: ViewerAttachment,
    bytes: Uint8Array,
    full: boolean,
  ): number | undefined => {
    if (disposed) return undefined;
    if (entry.paused) {
      if (bytes.byteLength > 0) entry.missedWhilePaused = true;
      return undefined;
    }

    // The tracker has read through this batch, split sequences included.
    const prevAlt = entry.alternateScreen;
    const modes = entry.keyboardMode.modes();
    entry.mouseReporting = modes.mouseTracking;
    entry.alternateScreen = modes.alternateScreen;
    if (
      entry.alternateScreen !== prevAlt &&
      sizers.get(entry.terminalId) === entry
    ) {
      if (entry.alternateScreen) syncGrok(entry);
      else grokSync.get(entry.terminalId)?.cancel();
    }
    if (entry.paneId && entry.alternateScreen !== prevAlt) {
      args.onPaneAlternateScreen?.(entry.paneId, entry.alternateScreen);
    }

    const baseSeq = !full && entry.frameSeq > 0 ? entry.frameSeq : undefined;
    const frameSeq = ++entry.frameSeq;
    const follow = entry.follow;
    entry.reported = { cols: entry.cols, rows: entry.rows, follow };

    if (
      entry.binary &&
      args.safeSend.binary &&
      // Bound the raw output and the largest intermediate DictLZ literal run.
      bytes.byteLength + Math.ceil(bytes.byteLength / 128) <= MAX_BINARY_OUTPUT
    ) {
      // The rolling dictionary follows the frame chain, so a repaint (and the
      // first frame after a JSON fallback) starts it over on both ends.
      const history = full ? undefined : entry.dictHistory;
      const { mode, outerCodec, payload } = compressAdaptivePayload(
        bytes,
        history,
        wireEncodingsOf(entry.ws),
      );
      const wire = encodeBinaryFrame({
        connection_id: args.connectionId,
        terminal_id: entry.terminalId,
        width: entry.cols,
        height: entry.rows,
        full,
        follow,
        mouse_reporting: entry.mouseReporting,
        frame_seq: frameSeq,
        ...(baseSeq !== undefined ? { base_seq: baseSeq } : {}),
        compression: mode,
        ...(outerCodec === "br" || outerCodec === "zstd"
          ? { outer_codec: outerCodec }
          : {}),
        dict_reset: history === undefined,
        payload,
      });
      if (wire) {
        entry.dictHistory = appendHistory(history, bytes);
        args.safeSend.binary(entry.ws, wire, "terminal-binary-frame");
        return frameSeq;
      }
    }
    // JSON frames carry no dictionary flags; the next binary frame resets it.
    entry.dictHistory = undefined;

    sendJson(
      entry.ws,
      {
        terminal: {
          terminal_id: entry.terminalId,
          width: entry.cols,
          height: entry.rows,
          full,
          follow,
          mouse_reporting: entry.mouseReporting,
          frame_seq: frameSeq,
          ...(baseSeq !== undefined ? { base_seq: baseSeq } : {}),
          bytes: Buffer.from(
            bytes.buffer,
            bytes.byteOffset,
            bytes.byteLength,
          ).toString("base64"),
        },
      },
      "terminal-frame",
    );
    return frameSeq;
  };

  /** Send the output gathered in this event-loop turn as one frame. */
  const flushOutbox = (entry: ViewerAttachment) => {
    const batch = entry.outbox;
    if (!batch) return;
    entry.outbox = undefined;
    // The first paint can arrive before the attachment is registered, so
    // only a detached viewer drops its output.
    const seq = entry.detached
      ? undefined
      : emitFrame(entry, concatChunks(batch.chunks, batch.bytes), batch.full);
    entry.credit.sent(batch.lane, batch.bytes, seq);
    if (seq !== undefined) {
      entry.lastFrameAt = performance.now();
      armAckWatchdog(entry);
    }
  };

  /**
   * How long the outbox waits: 0 sends now, null waits for an acknowledgement.
   * Only an acknowledging page that asked for `adaptive` frames is paced.
   * Output right after the viewer's own keystroke is not held at all: raw VT
   * cannot tell its echo from a spinner that shares the frame.
   */
  const pacingDelay = (entry: ViewerAttachment, now: number) => {
    if (!entry.adaptive || !entry.credit.acknowledging) return 0;
    if (now - (entry.lastInputAt ?? -Infinity) < INPUT_BOOST_MS) return 0;
    if (
      now - (entry.lastScrollAt ?? -Infinity) < SCROLL_BOOST_MS &&
      entry.credit.framesInFlight < SCROLL_BOOST_MAX_FRAMES
    )
      return 0;
    const pace = framePacing(entry.credit.rtt);
    if (entry.credit.framesInFlight >= pace.frames) return null;
    return Math.max(
      0,
      pace.intervalMs - (now - (entry.lastFrameAt ?? -Infinity)),
    );
  };

  const scheduleFlush = (entry: ViewerAttachment) => {
    if (!entry.outbox || entry.flushArmed || entry.detached) return;
    const wait = pacingDelay(entry, performance.now());
    if (wait === null) return;
    entry.flushArmed = true;
    const fire = () => {
      entry.flushArmed = false;
      entry.flushTimer = undefined;
      if (!entry.outbox) return;
      if (pacingDelay(entry, performance.now()) === 0) flushOutbox(entry);
      else scheduleFlush(entry);
    };
    if (wait === 0) queueMicrotask(fire);
    else entry.flushTimer = setTimeout(fire, wait);
  };

  /** Pacing changed (an acknowledgement or a keystroke): look again. */
  const repace = (entry: ViewerAttachment) => {
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = undefined;
      entry.flushArmed = false;
    }
    scheduleFlush(entry);
  };

  const noteInput = (
    entry: ViewerAttachment,
    params?: Record<string, unknown>,
    typed = true,
    data?: Uint8Array,
  ) => {
    entry.lastInputAt = performance.now();
    grokSync.get(entry.terminalId)?.input(data);
    const who = identityOf(entry.ws);
    if (typed && entry.paneId && who)
      args.displayOwnership?.used(entry.paneId, who);
    if (entry.outbox) repace(entry);
    const seq = params && optionalNumber(params, "seq");
    if (!Number.isSafeInteger(seq)) return;
    entry.inputSeq = seq;
    entry.echoTimer ??= setTimeout(
      () => void confirmInput(entry),
      ECHO_BATCH_MS,
    );
  };

  /**
   * Tells the page once its screen reflects its input. The core handles one
   * connection's messages in order, so its answer means the program has the
   * input even across a slow machine link.
   */
  const confirmInput = async (entry: ViewerAttachment) => {
    entry.echoTimer = undefined;
    const seq = entry.inputSeq!;
    try {
      await args.client.call("terminal.get", { terminal: entry.terminalId });
    } catch {
      return;
    }
    await Bun.sleep(ECHO_SETTLE_MS);
    if (entry.detached || entry.paused || seq <= (entry.echoedSeq ?? -1))
      return;
    entry.echoedSeq = seq;
    flushOutbox(entry);
    const data: Events["terminal.input_echo"] = {
      terminal_id: entry.terminalId,
      seq,
    };
    sendJson(
      entry.ws,
      { event: "terminal.input_echo", data },
      "terminal-input-echo",
    );
  };

  /**
   * A lost acknowledgement would stall an acknowledging stream for good:
   * hc gets no credit and the page no output. Repaint once, then wait for
   * the page to acknowledge something before watching again.
   */
  const armAckWatchdog = (entry: ViewerAttachment) => {
    if (!entry.credit.acknowledging || entry.ackLost || entry.ackWatchdog)
      return;
    const timeout = Math.max(
      args.ackTimeoutMs ?? ACK_TIMEOUT_MS,
      8 * (entry.credit.rtt ?? 0),
    );
    entry.ackWatchdog = setTimeout(() => {
      entry.ackWatchdog = undefined;
      if (entry.detached || entry.credit.framesInFlight === 0) return;
      entry.ackLost = true;
      args.logger.debug("unacknowledged frames, repainting", {
        terminal: entry.terminalId,
        frames: entry.credit.framesInFlight,
      });
      entry.credit.ack();
      void restream(entry);
    }, timeout);
  };

  /**
   * Queue stream output. hc delivers a burst as many DATA frames in one read;
   * coalescing them costs no latency and gives the dictionary longer matches.
   * A repaint starts its own frame so the page can reset on it.
   */
  const queueOutput = (
    entry: ViewerAttachment,
    lane: StreamCredit,
    bytes: Uint8Array,
    repaint: boolean,
  ) => {
    const open = entry.outbox;
    if (open && (repaint || open.lane !== lane)) flushOutbox(entry);
    if (entry.outbox) {
      entry.outbox.chunks.push(bytes);
      entry.outbox.bytes += bytes.byteLength;
      // A held batch may now be an echo that should go at once.
      scheduleFlush(entry);
      return;
    }
    entry.outbox = {
      chunks: [bytes],
      bytes: bytes.byteLength,
      full: repaint,
      lane,
    };
    // A repaint is the page's new base: never hold it for pacing.
    if (repaint) queueMicrotask(() => flushOutbox(entry));
    else scheduleFlush(entry);
  };

  /**
   * Open a `herdr-core` stream for this viewer at its stream size. Its
   * first paint (CAN + reset) is a full frame; bytes and closes of a stream
   * that was since replaced are ignored.
   */
  async function waitForModesReady(
    entry: ViewerAttachment,
    timeoutMs: number,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!entry.modeSync.isReady) {
      if (
        !allAttachments.has(entry) ||
        entry.detached ||
        !entry.stream ||
        entry.stream.closed
      ) {
        return false;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      const sync = entry.modeSync;
      const readyPromise = sync.ready;
      await Promise.race([readyPromise, Bun.sleep(remaining)]);
      if (
        !entry.modeSync.isReady &&
        entry.modeSync === sync &&
        sync.ready === readyPromise
      ) {
        // Defensive macrotask yield so an already-resolved promise can never
        // spin and starve incoming I/O callbacks.
        await Bun.sleep(0);
      }
    }
    return (
      allAttachments.has(entry) &&
      !entry.detached &&
      !!entry.stream &&
      !entry.stream.closed &&
      entry.modeSync.isReady
    );
  }

  /**
   * Open a `herdr-core` stream for this viewer at its stream size. Replacement
   * streams keep an isolated `ModeSyncTracker` and buffer early bytes until
   * committed so a failed restream never corrupts or desyncs the surviving stream.
   */
  async function openStream(
    entry: ViewerAttachment,
    resumed: boolean,
  ): Promise<{
    stream: HcTerminalStream;
    commit: () => void;
    assertOpen: () => void;
  }> {
    const generation = ++entry.nextStreamGeneration;
    const modeSync = new ModeSyncTracker();
    let firstPaint = true;
    let bound = false;
    let committed = false;
    let earlyCloseReason: string | undefined;
    const lane = new StreamCredit();
    const earlyBytes: Uint8Array[] = [];
    const earlySizeControls: Array<{
      size: { cols: number; rows: number; leads: boolean };
      early: boolean;
    }> = [];
    let earlyResize: { cols: number; rows: number } | undefined;
    const clearEarlyBuffers = () => {
      earlyBytes.length = 0;
      earlySizeControls.length = 0;
      earlyResize = undefined;
    };
    const current = () => committed && entry.streamGeneration === generation;
    const processData = (bytes: Uint8Array) => {
      if (bytes.byteLength === 0 || !current()) return;
      if (sizers.get(entry.terminalId) === entry)
        grokSync.get(entry.terminalId)?.output();
      const wasFirstPaint = firstPaint;
      firstPaint = false;
      entry.hasSentFirstPaint = true;
      // Feed repaint/mode tracker first so split `\x18`+`\x1b` prefixes and
      // `?9001[hl]` completions are always detected accurately.
      const { repaint, recoveryCompleted } = modeSync.feed(
        bytes,
        wasFirstPaint,
      );
      if (recoveryCompleted) {
        // Only a post-initial reset repaint (`\x18\x1b[!p` or `\x18\x1bc` ->
        // `?9001[hl]`) after no local stitch read remains active may clear the
        // post-timeout stitch guard.
        clearStitchUnresolved(entry.terminalId);
      }
      // Early bytes can arrive before the attach reply resolves; their
      // credit waits in the lane until the stream is bound below.
      queueOutput(entry, lane, bytes, repaint);
      // Every byte, paused or not, so a copy is never lost or cut.
      if (repaint) entry.clipboard.reset();
      for (const data of entry.clipboard.feed(bytes)) {
        sendJson(
          entry.ws,
          { terminal_clipboard: { terminal_id: entry.terminalId, data } },
          "terminal-clipboard",
        );
      }
    };
    const own = await args.client.attachTerminal(entry.terminalId, {
      cols: entry.hcCols,
      rows: entry.hcRows,
      observe: entry.observe,
      resumed,
      ...(entry.historyLines > 0 ? { history: entry.historyLines } : {}),
      sizeControl: true,
      resizeNotifications: true,
      ...(entry.displayFacts ? { display: entry.displayFacts } : {}),
      handlers: {
        // The bridge arbitrates sizing between its viewers itself, and
        // follows the grid when a viewer elsewhere takes the terminal.
        onSizeControl: (size) => {
          if (!committed) {
            earlySizeControls.push({ size, early: !bound });
            return;
          }
          if (current()) noteSizeControl(entry, size, !bound);
        },
        onResize: (size) => {
          if (!committed) {
            earlyResize = size;
            return;
          }
          // Only observers receive RESIZE; it reports the terminal's size.
          if (!current()) return;
          entry.cols = size.cols || entry.cols;
          entry.rows = size.rows || entry.rows;
          announce(entry);
        },
        onData: (bytes) => {
          if (bytes.byteLength === 0) return;
          if (!committed) {
            earlyBytes.push(bytes);
            return;
          }
          processData(bytes);
        },
        onClose: (reason) => {
          if (!committed) {
            earlyCloseReason = reason || "stream closed";
            clearEarlyBuffers();
            return;
          }
          if (!current() || !allAttachments.has(entry)) return;
          const mappedReason =
            reason.includes("exited") ||
            reason.includes("killed") ||
            reason.includes("removed")
              ? "terminal_gone"
              : reason;
          detachEntry(entry, mappedReason);
        },
      },
    });
    bound = true;
    lane.bind(own);
    streamLanes.set(own, lane);
    const assertOpen = () => {
      if (own.closed || earlyCloseReason !== undefined) {
        throw new Error(
          earlyCloseReason ?? "replacement stream closed before commit",
        );
      }
    };
    const commit = () => {
      if (committed) return;
      assertOpen();
      committed = true;
      const previousModeSync = entry.modeSync;
      entry.streamGeneration = generation;
      entry.modeSync = modeSync;
      entry.keyboardMode = modeSync.keyboardMode;
      entry.stream = own;
      previousModeSync.wake();
      const pendingSizeControls = earlySizeControls.splice(0);
      const pendingResize = earlyResize;
      earlyResize = undefined;
      const pendingBytes = earlyBytes.splice(0);
      for (const sc of pendingSizeControls) {
        noteSizeControl(entry, sc.size, sc.early);
      }
      if (pendingResize) {
        entry.cols = pendingResize.cols || entry.cols;
        entry.rows = pendingResize.rows || entry.rows;
        announce(entry);
      }
      for (const bytes of pendingBytes) {
        processData(bytes);
      }
    };
    return { stream: own, commit, assertOpen };
  }

  /**
   * A lost base needs a styled repaint with the right cursor, which only a
   * fresh stream's first paint carries. Reattach at the same size without
   * moving the grid, then continue deltas from that paint.
   */
  function restream(entry: ViewerAttachment) {
    if (entry.restreaming) return entry.restreaming;
    const previous = entry.stream;
    const task = openStream(entry, true)
      .then(({ stream: next, commit }) => {
        if (disposed || !allAttachments.has(entry)) {
          next.close();
          return;
        }
        commit();
        entry.restreamFailures = 0;
        const stale = streamLanes.get(previous);
        if (stale) entry.credit.forget(stale);
        previous.close();
        // The replacement joined while the old stream still led. Lead again
        // at the same size unless another viewer took the grid meanwhile.
        const core = coreSizes.get(entry.terminalId);
        const unchanged =
          !core || (core.cols === entry.hcCols && core.rows === entry.hcRows);
        if (
          sizers.get(entry.terminalId) === entry &&
          !entry.observe &&
          !entry.lostLead &&
          unchanged
        ) {
          if (!entry.coreLeads) entry.leadAskedAt = performance.now();
          next.sendResize(entry.hcCols, entry.hcRows);
          if (grokSync.get(entry.terminalId)?.pendingAppearance)
            syncGrok(entry);
        }
      })
      .catch((error) => {
        args.logger.warn("terminal restream failed", {
          terminal: entry.terminalId,
          detail: error instanceof Error ? error.message : String(error),
        });
        if (!allAttachments.has(entry)) return;
        // Surviving stream retains its untouched modeSync and generation.
        const failures = (entry.restreamFailures ?? 0) + 1;
        entry.restreamFailures = failures;
        if (failures > RESTREAM_RETRIES.length) return;
        clearTimeout(entry.restreamRetry);
        entry.restreamRetry = setTimeout(
          () => {
            entry.restreamRetry = undefined;
            if (allAttachments.has(entry)) void restream(entry);
          },
          RESTREAM_RETRIES[failures - 1],
        );
      })
      .finally(() => {
        if (entry.restreaming === task) entry.restreaming = undefined;
      });
    entry.restreaming = task;
    return task;
  }

  async function handleAttach(
    ws: ServerWebSocket<unknown>,
    id: string,
    params: Record<string, unknown>,
    requestIsCurrent: () => boolean,
    authorized: () => boolean,
    retainMic?: () => () => void,
    terminalOp?: { seq: number; wsGen: number },
  ) {
    const requestedId = optionalString(params, "terminal_id");
    if (!requestedId) {
      throw new Error("terminal_id is required");
    }
    const localLease = terminalOp
      ? null
      : reserveTerminalOp(ws, "attach", requestedId);
    const attachSeq = terminalOp?.seq ?? localLease!.seq;
    const wsGen = terminalOp?.wsGen ?? localLease!.wsGen;
    const isSocketAlive = () =>
      !disposed &&
      (socketCleanupGen.get(ws) ?? 0) === wsGen &&
      requestIsCurrent();
    try {
      const terminalId = await args.resolveTerminalId(requestedId);
      const inFlightTarget = inFlightAttaches.get(ws)?.get(attachSeq);
      if (inFlightTarget) {
        inFlightTarget.requestedId = requestedId;
        inFlightTarget.resolvedId = terminalId;
      }
      const intent = params.display;
      if (intent !== undefined && intent !== "take" && intent !== "join") {
        throw new Error("display must be take or join");
      }
      const displayOwnership = args.displayOwnership;
      // A claim resolves the pane server-side: the supplied pane_id is only a
      // hint, never authority to take the display of another pane.
      const resolvePane = !!intent || !!displayOwnership?.active();
      const hint = optionalString(params, "pane_id");
      const lookup = () =>
        args.lookupPaneId?.(terminalId).catch(() => null) ?? null;
      const paneId = resolvePane
        ? ((await lookup()) ?? hint ?? null)
        : (hint ?? (await lookup()) ?? null);

      const cols = clampDim(
        optionalNumber(params, "cols"),
        DEFAULT_COLS,
        MAX_TERMINAL_COLS,
      );
      const rows = clampDim(
        optionalNumber(params, "rows"),
        DEFAULT_ROWS,
        MAX_TERMINAL_ROWS,
      );

      const canSizeTerminal = authorized();
      const observe =
        !canSizeTerminal || params.follow === true || params.observe === true;
      const preserveSize = params.preserve_size === true;
      const parsedTheme =
        params.host_theme && typeof params.host_theme === "object"
          ? parseHostTheme(params.host_theme as Record<string, unknown>)
          : null;
      if (params.host_theme !== undefined && !parsedTheme) {
        throw new Error("invalid host_theme");
      }

      const binaryRequested = params.binary === true;
      const historyLines = Math.max(
        0,
        Math.min(
          MAX_ATTACH_HISTORY_LINES,
          Math.floor(optionalNumber(params, "history_lines") ?? 0) || 0,
        ),
      );
      if (!isSocketAlive()) return;
      if (
        (requestedId !== terminalId &&
          currentSocketDetachSeq(ws, requestedId) > attachSeq) ||
        !advanceSocketAttachEpoch(ws, terminalId, attachSeq)
      ) {
        throw new Error("terminal attach superseded");
      }

      // `take` is a person opening the pane: this page controls it unless
      // another is in use. `join` (a reconnect, or any open on the web) only
      // resumes this device's own claim.
      const who = identityOf(ws);
      const leftGrid =
        paneId && who ? displayOwnership?.leftGrid(paneId, who) : undefined;
      if (
        intent &&
        !observe &&
        !preserveSize &&
        displayOwnership &&
        who &&
        paneId
      ) {
        displayOwnership.claim(
          paneId,
          controller(ws, who, paneId),
          intent === "take" ? "open" : "join",
        );
      }
      const managed = !!intent || !!(paneId && displayOwnership?.owner(paneId));

      // Retain any prior attachment of the same socket until the replacement
      // stream is confirmed open so a failed or early-closing repeated attach
      // never destroys a working stream.
      const existing = bySocket.get(ws)?.get(terminalId);

      if (parsedTheme && attachSeq > (themes.get(ws)?.seq ?? 0))
        themes.set(ws, {
          seq: attachSeq,
          facts: toHcDisplayFacts(parsedTheme),
        });
      const display = displayFor(ws);
      const initialModeSync = new ModeSyncTracker();
      const entry: ViewerAttachment = {
        ws,
        terminalId,
        paneId,
        // Assigned immediately after attach resolves.
        stream: null as unknown as HcTerminalStream,
        cols,
        rows,
        wantCols: cols,
        wantRows: rows,
        hcCols: cols,
        hcRows: rows,
        follow: true,
        observe,
        passive: managed || preserveSize,
        coreLeads: false,
        order: ++attachOrder,
        attachSeq,
        historyLines,
        ...(display ? { displayFacts: display } : {}),
        streamGeneration: 0,
        nextStreamGeneration: 0,
        canSize: canSizeTerminal,
        authorized,
        grok: false,
        busy: false,
        binary: binaryRequested,
        paused: false,
        mouseReporting: false,
        alternateScreen: false,
        modeSync: initialModeSync,
        keyboardMode: initialModeSync.keyboardMode,
        clipboard: new ClipboardScanner(),
        frameSeq: 0,
        hasSentFirstPaint: false,
        credit: new ViewerCredit(),
        missedWhilePaused: false,
        adaptive: params.adaptive === true,
      };
      let leads = mayLead(entry, existing);
      // A page returning to a pane it sized (a tab switch, a reconnect) resumes
      // while the grid is the one it left, and refits it if its own viewport
      // changed meanwhile (a phone's keyboard). Another page of the same device
      // needs that exact grid. If something else moved the grid, the pane is no
      // longer sized here until the page takes control again.
      if (
        leads &&
        intent !== "take" &&
        paneId &&
        displayOwnership?.owner(paneId)
      ) {
        const grid = grids.get(terminalId) ?? (await terminalGrid(terminalId));
        if (!isSocketAlive()) return;
        if (!attachSeqStillCurrent(ws, terminalId, requestedId, attachSeq)) {
          throw new Error("terminal attach superseded");
        }
        const at = (size?: { cols: number; rows: number }) =>
          size?.cols === grid?.cols && size?.rows === grid?.rows;
        if (
          grid &&
          displayOwnership.hasGrid(paneId) &&
          !at({ cols, rows }) &&
          !at(leftGrid)
        ) {
          displayOwnership.forgetPane(paneId);
          entry.passive = true;
          leads = false;
        }
      }
      entry.follow = !leads;
      // The sizer's first paint already has its grid. A follower attaches as
      // `resumed` at the shared grid, so attaching or typing never moves it.
      // A cold follower asks for its own viewport: `herdr-core` applies it
      // only to a terminal nobody has sized yet, and its SIZE_CONTROL marker
      // reports the grid before the first paint either way.
      const grid = grids.get(terminalId);
      if (!leads && grid) {
        entry.cols = entry.hcCols = grid.cols;
        entry.rows = entry.hcRows = grid.rows;
      }

      if (leads && display?.appearance) {
        // Push appearance to any local XDG portal subscriber right away so
        // its repaint runs in parallel with opening the attach stream.
        args.appearancePortal?.setAppearance(terminalId, display.appearance);
      }

      const { stream, commit, assertOpen } = await openStream(entry, !leads);
      if (!isSocketAlive()) {
        stream.close();
        return;
      }
      if (!attachSeqStillCurrent(ws, terminalId, requestedId, attachSeq)) {
        stream.close();
        throw new Error("terminal attach superseded");
      }
      // Fail cleanly before touching any prior working stream if the replacement
      // stream closed immediately upon attach.
      assertOpen();

      const prior = bySocket.get(ws)?.get(terminalId);
      if (prior) detachEntry(prior, undefined, false);

      entry.stream = stream;
      const status = stream.terminal.status;
      entry.grok = (status?.app ?? stream.terminal.agent) === "grok";
      entry.busy = status?.state === "working" || status?.state === "blocked";
      // A theme report may have arrived while the stream was opening.
      const latest = displayFor(ws);
      if (latest && latest !== display) {
        entry.displayFacts = latest;
        stream.sendFacts({ display: latest });
      }
      if (!leads) {
        if (
          !grids.has(terminalId) &&
          stream.terminal.cols &&
          stream.terminal.rows
        )
          grids.set(terminalId, {
            cols: stream.terminal.cols,
            rows: stream.terminal.rows,
          });
        const current = grids.get(terminalId);
        if (current) {
          entry.cols = current.cols;
          entry.rows = current.rows;
          // Typing here must not hand this stream's own viewport to the grid.
          holdSize(entry, current.cols, current.rows);
        }
      }
      if (retainMic) {
        entry.releaseMic = retainMic();
      }

      let socketMap = bySocket.get(ws);
      if (!socketMap) {
        socketMap = new Map();
        bySocket.set(ws, socketMap);
      }
      socketMap.set(terminalId, entry);
      lastTerminalBySocket.set(ws, terminalId);
      allAttachments.add(entry);
      leads = mayLead(entry);
      entry.follow = !leads;
      if (leads) {
        entry.leadAskedAt = performance.now();
        sizers.set(terminalId, entry);
      }
      commit();
      reconcile(terminalId);
      const controls = sizers.get(terminalId) === entry;

      if (intent === "take" && controls) {
        await serializeTerminalInput(terminalId, async () => {
          if (
            allAttachments.has(entry) &&
            !entry.detached &&
            entry.stream === stream &&
            !stream.closed &&
            mayLead(entry)
          ) {
            if (!entry.coreLeads) entry.leadAskedAt = performance.now();
            stream.sendFocus(true);
          }
        });
      }

      if (!isSocketAlive()) return;
      if (
        !allAttachments.has(entry) ||
        entry.detached ||
        bySocket.get(ws)?.get(terminalId) !== entry
      ) {
        throw new Error("terminal attach superseded");
      }

      reply(
        ws,
        id,
        {
          ok: true,
          endpoint: endpointWelcome(stream.sizeControl ? ["size_control"] : []),
          controls_display: controls,
        },
        "terminal-attach",
      );
    } finally {
      localLease?.release();
    }
  }

  async function handleTerminalRpc(
    ws: ServerWebSocket<unknown>,
    id: string,
    method: string,
    params: Record<string, unknown>,
    requestIsCurrent: () => boolean,
    filterDisplay?: (result: unknown) => unknown,
    canSizeTerminal: boolean | (() => boolean) = true,
    retainMic?: () => () => void,
    canControlScroll?: () => boolean,
    terminalOp?: { seq: number; wsGen: number },
  ): Promise<void> {
    try {
      switch (method) {
        case "terminal.attach":
          await handleAttach(
            ws,
            id,
            params,
            requestIsCurrent,
            typeof canSizeTerminal === "function"
              ? canSizeTerminal
              : () => canSizeTerminal,
            retainMic,
            terminalOp,
          );
          return;

        case "terminal.detach": {
          const localLease = terminalOp
            ? null
            : reserveTerminalOp(ws, "detach");
          try {
            const detachSeq = terminalOp?.seq ?? localLease!.seq;
            const wsGen = terminalOp?.wsGen ?? localLease!.wsGen;
            if (
              disposed ||
              (socketCleanupGen.get(ws) ?? 0) !== wsGen ||
              !requestIsCurrent()
            ) {
              return;
            }
            const target = optionalString(params, "terminal_id");
            const entry = getAttachment(ws, target);
            const needTombstone = hasOlderInFlightAttach(ws, detachSeq);
            if (!target && needTombstone) {
              socketDetachAllSeq.set(
                ws,
                Math.max(socketDetachAllSeq.get(ws) ?? 0, detachSeq),
              );
            }
            if (needTombstone) {
              const detachIds = new Set<string>();
              if (entry?.terminalId) detachIds.add(entry.terminalId);
              if (target) detachIds.add(target);
              const lastTerminal = lastTerminalBySocket.get(ws);
              if (!target && lastTerminal) detachIds.add(lastTerminal);
              for (const tid of detachIds) {
                recordSocketDetachTombstone(ws, tid, detachSeq);
              }
            }
            if (entry && entry.attachSeq <= detachSeq) {
              detachEntry(entry);
              const epochs = socketAttachEpoch.get(ws);
              if (epochs?.get(entry.terminalId) === entry.attachSeq) {
                epochs.delete(entry.terminalId);
                if (epochs.size === 0) socketAttachEpoch.delete(ws);
              }
            }
            reply(ws, id, { ok: true }, "terminal-detach");
            return;
          } finally {
            localLease?.release();
          }
        }

        case "terminal.input": {
          const target = optionalString(params, "terminal_id");
          const entry = getAttachment(ws, target);
          if (!entry) throw new Error("terminal is not attached");
          const b64 = optionalString(params, "data");
          if (!b64) throw new Error("non-empty base64 data required");
          const decoded = Buffer.from(b64, "base64");
          if (decoded.byteLength === 0) {
            throw new Error("invalid base64 input");
          }
          await serializeTerminalInput(entry.terminalId, async () => {
            if (
              !allAttachments.has(entry) ||
              entry.detached ||
              !entry.stream ||
              entry.stream.closed
            ) {
              throw new Error("terminal closed");
            }
            entry.stream.sendData(decoded);
            // A terminal answers queries and reports focus here by itself.
            noteInput(entry, params, decoded[0] !== 0x1b, decoded);
            if (entry.paneId) args.onPaneInput?.(entry.paneId);
          });
          reply(ws, id, { ok: true }, "terminal-input");
          return;
        }

        case "terminal.key": {
          const target = optionalString(params, "terminal_id");
          const entry = getAttachment(ws, target);
          if (params.keys !== undefined) {
            if (!entry) throw new Error("terminal is not attached");
            const keys = parseTerminalKeys(params.keys);
            if (!keys) throw new Error("invalid keys");
            await serializeTerminalInput(entry.terminalId, async () => {
              if (
                !allAttachments.has(entry) ||
                entry.detached ||
                !entry.stream ||
                entry.stream.closed
              ) {
                throw new Error("terminal closed");
              }
              const startGen = entry.streamGeneration;
              if (!(await waitForModesReady(entry, 350))) {
                throw new Error("terminal mode sync timed out");
              }
              if (
                !allAttachments.has(entry) ||
                entry.detached ||
                !entry.stream ||
                entry.stream.closed ||
                entry.streamGeneration !== startGen ||
                !entry.modeSync.isReady
              ) {
                throw new Error("terminal mode sync interrupted");
              }
              const mode = entry.keyboardMode.snapshot();
              for (const k of keys) {
                if (
                  k.key === "F" &&
                  (k.fn === undefined || k.fn < 1 || k.fn > 20)
                ) {
                  throw new Error(`unsupported function key: F${k.fn ?? "?"}`);
                }
              }
              const encoded = encodeTerminalKeys(keys, mode);
              if (encoded.byteLength > 0) entry.stream.sendData(encoded);
              noteInput(entry, params, true, encoded);
              if (entry.paneId) args.onPaneInput?.(entry.paneId);
            });
            reply(ws, id, { ok: true }, "terminal-key");
            return;
          }
          const terminalId = entry?.terminalId ?? target;
          if (!terminalId) throw new Error("terminal is not attached");
          const key = optionalString(params, "key");
          if (!key) throw new Error("key is required");
          if (entry) {
            const parsed = legacySingleKeyToTerminalKey(params);
            if (parsed) {
              await serializeTerminalInput(entry.terminalId, async () => {
                if (
                  !allAttachments.has(entry) ||
                  entry.detached ||
                  !entry.stream ||
                  entry.stream.closed
                ) {
                  throw new Error("terminal closed");
                }
                const startGen = entry.streamGeneration;
                if (!(await waitForModesReady(entry, 350))) {
                  throw new Error("terminal mode sync timed out");
                }
                if (
                  !allAttachments.has(entry) ||
                  entry.detached ||
                  !entry.stream ||
                  entry.stream.closed ||
                  entry.streamGeneration !== startGen ||
                  !entry.modeSync.isReady
                ) {
                  throw new Error("terminal mode sync interrupted");
                }
                const encoded = encodeTerminalKeys(
                  [parsed],
                  entry.keyboardMode.snapshot(),
                );
                if (encoded.byteLength > 0) entry.stream.sendData(encoded);
                noteInput(entry, undefined, true, encoded);
                if (entry.paneId) args.onPaneInput?.(entry.paneId);
              });
              reply(ws, id, { ok: true }, "terminal-key");
              return;
            }
          }
          const mods: string[] = [];
          if (params.ctrl === true) mods.push("ctrl");
          if (params.alt === true) mods.push("alt");
          if (params.shift === true) mods.push("shift");
          if (params.super === true || params.meta === true) mods.push("super");
          const spec =
            mods.length > 0
              ? `${mods.join("+")}+${normalizeHcKey(key)}`
              : normalizeHcKey(key);
          await serializeTerminalInput(terminalId, async () => {
            grokSync.get(terminalId)?.input(key);
            await args.client.call("terminal.keys", {
              terminal: terminalId,
              keys: [spec],
            });
          });
          if (entry?.paneId) args.onPaneInput?.(entry.paneId);
          reply(ws, id, { ok: true }, "terminal-key");
          return;
        }

        case "terminal.resize": {
          const target = optionalString(params, "terminal_id");
          const entry = getAttachment(ws, target);
          if (!entry) throw new Error("terminal is not attached");
          const cols = clampDim(
            optionalNumber(params, "cols"),
            entry.wantCols,
            MAX_TERMINAL_COLS,
          );
          const rows = clampDim(
            optionalNumber(params, "rows"),
            entry.wantRows,
            MAX_TERMINAL_ROWS,
          );
          if (!entry.canSize || entry.observe || params.passive === true) {
            entry.stream.sendFacts({ size: { cols, rows } });
            reply(ws, id, { ok: true }, "terminal-resize");
            return;
          }
          // Remember the viewport: it applies once this viewer sizes again.
          entry.wantCols = cols;
          entry.wantRows = rows;
          if (!mayLead(entry)) {
            const owner =
              entry.paneId && args.displayOwnership?.owner(entry.paneId);
            reply(
              ws,
              id,
              {
                ok: true,
                skipped: true,
                reason: owner ? "display_owner" : "follow",
              },
              "terminal-resize",
            );
            return;
          }
          sizers.set(entry.terminalId, entry);
          applyGrid(entry.terminalId, cols, rows);
          settle(entry.terminalId);
          reply(ws, id, { ok: true }, "terminal-resize");
          return;
        }

        case "terminal.focus": {
          const target = optionalString(params, "terminal_id");
          const entry = getAttachment(ws, target);
          if (!entry) throw new Error("terminal is not attached");
          const focused = params.focused !== false;
          const skipped = await serializeTerminalInput(
            entry.terminalId,
            async () => {
              if (
                !allAttachments.has(entry) ||
                entry.detached ||
                !entry.stream ||
                entry.stream.closed
              ) {
                throw new Error("terminal closed");
              }
              // Focusing makes a `herdr-core` viewer the active one; only the
              // viewer that sizes the terminal may do so. Revalidate ownership
              // when dequeued so focus-report bytes cannot interleave with
              // another controller's atomic submission.
              if (!mayLead(entry) || entry.lostLead) return true;
              if (sizers.get(entry.terminalId) !== entry) {
                sizers.set(entry.terminalId, entry);
                reconcile(entry.terminalId);
              }
              if (focused && !entry.coreLeads)
                entry.leadAskedAt = performance.now();
              entry.stream.sendFocus(focused);
              return false;
            },
          );
          reply(
            ws,
            id,
            skipped ? { ok: true, skipped: true } : { ok: true },
            "terminal-focus",
          );
          return;
        }

        case "terminal.display": {
          // Take the pane's display here or give it back. The owner's
          // viewport alone sizes the pane.
          const display = args.displayOwnership;
          const who = identityOf(ws);
          if (!display || !who)
            throw new Error(
              "display ownership is unavailable on this connection",
            );
          const paneId = validDisplayPaneId(params.pane_id);
          if (!paneId) throw new Error("pane_id required");
          if (
            params.automatic !== undefined &&
            typeof params.automatic !== "boolean"
          )
            throw new Error("automatic must be a boolean");
          const action = params.action;
          const result = () => {
            const owners = { display_owners: display.list() };
            return filterDisplay ? filterDisplay(owners) : owners;
          };
          if (action === "pin" || action === "take" || action === "join") {
            display.claim(
              paneId,
              controller(ws, who, paneId),
              // Older clients still ask to pin: that is a take.
              action === "join" ? "join" : "take",
            );
          } else if (action === "release") {
            // Legacy automatic releases have no effect.
            if (params.automatic === true) {
              reply(ws, id, result(), "terminal-display");
              return;
            }
            // A released page stays attached for viewing and typing only.
            for (const entry of bySocket.get(ws)?.values() ?? [])
              if (entry.paneId === paneId) entry.passive = true;
            display.release(paneId, { ...who, socket: ws });
          } else {
            throw new Error("action must be pin, take, join, or release");
          }
          // An unchanged owner emits no change; still settle this pane.
          reconcilePane(paneId);
          reply(ws, id, result(), "terminal-display");
          return;
        }

        case "terminal.host_theme": {
          const theme = parseHostTheme(params);
          if (!theme) throw new Error("invalid host_theme");
          const facts = toHcDisplayFacts(theme);
          themes.set(ws, { seq: nextSocketOpSeq(ws), facts });
          const target = optionalString(params, "terminal_id");
          for (const entry of bySocket.get(ws)?.values() ?? []) {
            if (target && entry.terminalId !== target) continue;
            entry.displayFacts = facts;
            entry.stream.sendFacts({ display: facts });
            pushPortalAppearance(entry);
            syncGrok(entry);
          }
          // Pre-warm unattached background terminals on their local XDG portal
          // so switching back to a background Grok tab is already repainted.
          if (!target && args.appearancePortal) {
            for (const tid of args.appearancePortal.terminalIds()) {
              if (attachmentsOf(tid).length === 0) {
                args.appearancePortal.setAppearance(tid, theme.appearance);
              }
            }
          }
          reply(ws, id, { ok: true }, "terminal-host-theme");
          return;
        }

        case "terminal.stream": {
          const target = optionalString(params, "terminal_id");
          const entry = getAttachment(ws, target);
          if (!entry) {
            reply(ws, id, { ok: false }, "terminal-stream");
            return;
          }
          if (typeof params.paused === "boolean") {
            if (params.paused) flushOutbox(entry);
            entry.paused = params.paused;
          }
          if (typeof params.binary === "boolean") {
            // The page's dictionary only follows binary frames.
            if (params.binary !== entry.binary) entry.dictHistory = undefined;
            entry.binary = params.binary;
          }
          // Output dropped while paused leaves a gap: repaint before resuming.
          const missed = !entry.paused && entry.missedWhilePaused;
          if (missed) entry.missedWhilePaused = false;
          if (params.resync === true || missed) await restream(entry);
          reply(ws, id, { ok: true, paused: entry.paused }, "terminal-stream");
          return;
        }

        case "terminal.scroll": {
          const target = optionalString(params, "terminal_id");
          const entry = getAttachment(ws, target);
          if (!entry) throw new Error("terminal is not attached");
          const ok = await serializeTerminalInput(
            entry.terminalId,
            async () => {
              if (
                !allAttachments.has(entry) ||
                entry.detached ||
                !entry.stream ||
                entry.stream.closed
              ) {
                throw new Error("terminal closed");
              }
              // Wait for live repaint mode synchronization before encoding
              // mouse wheel reports or application cursor keys.
              if (!(await waitForModesReady(entry, 350))) {
                return false;
              }
              if (
                !allAttachments.has(entry) ||
                entry.detached ||
                !entry.stream ||
                entry.stream.closed ||
                !entry.modeSync.isReady
              ) {
                return false;
              }
              // Revalidate application-input authorization at execution time so
              // a former controller whose attachment has observe === false can
              // never deliver mouse reports or cursor keys after losing control.
              if (canControlScroll && !canControlScroll()) return false;
              return scrollTerminal(entry, params);
            },
          );
          reply(ws, id, { ok }, "terminal-scroll");
          return;
        }

        case "terminal.frame_ack": {
          const target = optionalString(params, "terminal_id");
          const entry = getAttachment(ws, target);
          if (entry) ackFrame(entry, params);
          if (id) reply(ws, id, { ok: true }, "terminal-frame-ack");
          return;
        }

        case "terminal.history": {
          const paneId = optionalString(params, "pane_id");
          if (!paneId) throw new Error("pane_id is required");
          const lines = clampDim(
            optionalNumber(params, "lines"),
            200,
            MAX_HISTORY_LINES,
          );
          const terminalId = await args.resolveTerminalId(paneId);
          // Invasive full-screen history stitching holds the core input gate;
          // serialize it with input transactions and guard subsequent writes if
          // the local RPC times out while core restoration is still running.
          const read = await serializeTerminalInput(terminalId, async () => {
            beginStitch(terminalId);
            let ok = false;
            try {
              const res = (await args.client.call(
                "terminal.read",
                {
                  terminal: terminalId,
                  lines,
                },
                30_000,
              )) as HcReadResult;
              ok = true;
              return res;
            } finally {
              endStitch(terminalId, ok);
            }
          });
          const result: TerminalHistoryData = {
            text: read?.text ?? "",
            truncated: read?.complete === false,
          };
          reply(ws, id, result, "terminal-history");
          return;
        }

        case "terminal.preview_text": {
          const paneId = optionalString(params, "pane_id");
          if (!paneId) throw new Error("pane_id is required");
          const lines = clampDim(
            optionalNumber(params, "lines"),
            80,
            MAX_PREVIEW_LINES,
          );
          const terminalId = await args.resolveTerminalId(paneId);
          // hc reads a full-screen program's history by scrolling it, which
          // every other viewer would watch. A core with `read_scroll` reads
          // only what it holds; ask an older one for the screen alone.
          const read = (await args.client.call(
            "terminal.read",
            args.client.supports("read_scroll")
              ? { terminal: terminalId, lines, scroll: false }
              : { terminal: terminalId, lines: 0 },
          )) as HcReadResult;
          const result: TerminalHistoryData = {
            text: lastLines(Bun.stripANSI(read?.text ?? ""), lines),
            truncated: read?.complete === false,
          };
          reply(ws, id, result, "terminal-preview-text");
          return;
        }

        case "terminal.link.resolve": {
          reply(ws, id, { url: null, regions: [] }, "terminal-link-resolve");
          return;
        }

        default:
          throw new Error(`unsupported terminal RPC: ${method}`);
      }
    } catch (error) {
      if (id) replyError(ws, id, `${method}-error`, error);
    }
  }

  function acknowledgeFrame(
    ws: ServerWebSocket<unknown>,
    terminalId: string | null,
    params?: Record<string, unknown>,
  ) {
    const target =
      terminalId ??
      (params ? optionalString(params, "terminal_id") : undefined);
    const entry = getAttachment(ws, target);
    if (entry) ackFrame(entry, params ?? {});
  }

  function handleBinaryAck(
    ws: ServerWebSocket<unknown>,
    ack: { terminal_id: string; seq?: number; resync?: boolean },
  ) {
    const entry = getAttachment(ws, ack.terminal_id);
    if (entry) ackFrame(entry, ack);
  }

  /**
   * Credit what the page applied. A resync request acknowledges nothing new
   * (unless it names a sequence) and replaces the stream with a fresh paint.
   */
  function ackFrame(
    entry: ViewerAttachment,
    ack: { seq?: unknown; resync?: unknown },
  ) {
    const seq =
      typeof ack.seq === "number" && Number.isFinite(ack.seq)
        ? ack.seq
        : undefined;
    const resync = ack.resync === true;
    if (!resync || seq !== undefined) {
      entry.credit.ack(seq);
      entry.ackLost = false;
      clearTimeout(entry.ackWatchdog);
      entry.ackWatchdog = undefined;
      if (entry.credit.framesInFlight > 0) armAckWatchdog(entry);
    }
    if (resync) void restream(entry);
    if (entry.outbox) repace(entry);
  }

  /**
   * Deliver a wheel or page gesture as a terminal would: wheel reports to a
   * program tracking the mouse, cursor or page keys to a full-screen program
   * without it (alternate scroll). The main screen's scrollback belongs to
   * the viewer, which moves it locally; nothing reaches the program then.
   */
  function scrollTerminal(
    entry: ViewerAttachment,
    params: Record<string, unknown>,
  ): boolean {
    if (entry.observe || !entry.stream || entry.stream.closed) return false;
    // Before `direction`, a signed `delta` asked for a page (negative: up).
    const delta = optionalNumber(params, "delta");
    const direction =
      optionalString(params, "direction") ??
      (delta ? (delta < 0 ? "up" : "down") : undefined);
    if (direction !== "up" && direction !== "down") return false;
    const up = direction === "up";
    const source =
      optionalString(params, "source") ??
      (delta !== undefined ? "page-key" : "wheel");
    const requested = optionalNumber(params, "lines") ?? 1;
    const lines = Math.max(
      1,
      Math.min(ALTERNATE_SCROLL_MAX_LINES, Math.floor(requested) || 1),
    );
    const modes = entry.keyboardMode.modes();
    const out: Uint8Array[] = [];
    if (modes.mouseTracking && source !== "page-key") {
      // A history gesture has no pointer; aim at the middle of the grid.
      const column = optionalNumber(params, "column");
      const row = optionalNumber(params, "row");
      const inside =
        source === "wheel" &&
        Number.isInteger(column) &&
        Number.isInteger(row) &&
        column! >= 0 &&
        row! >= 0 &&
        column! < entry.cols &&
        row! < entry.rows;
      if (source === "wheel" && !inside) return false;
      const report = encodeMouseWheel(
        up,
        inside ? column! : Math.floor(entry.cols / 2),
        inside ? row! : Math.floor(entry.rows / 2),
        modes,
      );
      if (!report) return false;
      for (let i = 0; i < lines; i++) out.push(report);
    } else if (modes.alternateScreen) {
      const page = source === "page-key";
      const key: TerminalKey = {
        key: page ? (up ? "PageUp" : "PageDown") : up ? "Up" : "Down",
        mods: 0,
        kind: "press",
      };
      out.push(
        encodeTerminalKeys(
          Array.from({ length: page ? 1 : lines }, () => key),
          entry.keyboardMode.snapshot(),
        ),
      );
    } else {
      return false;
    }
    if (out.length === 1) {
      entry.stream.sendData(out[0]!);
    } else if (out.length > 1) {
      let total = 0;
      for (const bytes of out) total += bytes.byteLength;
      entry.stream.sendData(concatChunks(out, total));
    }
    entry.lastScrollAt = performance.now();
    noteInput(entry);
    if (entry.paneId) args.onPaneInput?.(entry.paneId);
    return true;
  }

  function cleanupWs(ws: ServerWebSocket<unknown>) {
    themes.delete(ws);
    socketCleanupGen.set(ws, (socketCleanupGen.get(ws) ?? 0) + 1);
    const map = bySocket.get(ws);
    for (const entry of [...(map?.values() ?? [])]) {
      detachEntry(entry);
    }
    bySocket.delete(ws);
    inFlightAttaches.delete(ws);
    socketOpSeq.delete(ws);
    socketDetachAllSeq.delete(ws);
    socketAttachEpoch.delete(ws);
    socketDetachTombstones.delete(ws);
    lastTerminalBySocket.delete(ws);
    // The owner keeps its claim through the grace period: a reconnect on
    // the same device resumes the grid, another device can take it.
    args.displayOwnership?.forgetSocket(ws);
  }

  /**
   * Type `pane.send_input` text and keys through a viewer's own stream, as
   * herdr-app pastes: hc's `terminal.send` always presses Enter, after a
   * quiet period. Prefer the viewer that sizes the grid so control stays.
   * False when no viewer here is attached or a key has no encoding.
   *
   * When both text and trailing keys (e.g. Enter) are supplied in one call,
   * hold the per-terminal serial input lock and wait `pasteEnterDelayMs`
   * between the paste and the keys so TUIs finish closing bracketed-paste /
   * burst-paste detection before receiving Enter.
   */
  async function writeInput(
    terminalId: string,
    text: string,
    keys: readonly string[],
    options?: {
      alreadySerialized?: boolean;
      paste?: boolean;
      requireBracketedPaste?: boolean;
      literal?: boolean;
    },
  ): Promise<boolean> {
    const parsed: TerminalKey[] = [];
    const { paste, literal, requireBracketedPaste } =
      validateTerminalWriteInput(text, keys.length, options);
    for (const spec of keys) {
      const key = namedKeyToTerminalKey(spec);
      if (!key) return false;
      parsed.push(key);
    }
    const typable = (entry: ViewerAttachment | undefined) =>
      !!entry &&
      allAttachments.has(entry) &&
      !entry.observe &&
      !entry.detached &&
      !!entry.stream &&
      !entry.stream.closed;
    const execute = async (): Promise<boolean> => {
      if (!(await waitForStitchClear(terminalId))) {
        throw new Error(
          "[terminal_busy] terminal history read is still restoring",
        );
      }
      const sizer = sizers.get(terminalId);
      const entry = typable(sizer)
        ? sizer!
        : attachmentsOf(terminalId)
            .filter(typable)
            .sort((a, b) => b.order - a.order)[0];
      if (!entry) return false;
      // Fail closed before sending any bytes if this stream has not yet
      // finished its initial/repaint mode sync: returning false lets the
      // adapter fall back to a synchronized brief viewer (which fails closed).
      if (!(await waitForModesReady(entry, 500))) {
        return false;
      }
      const startGen = entry.streamGeneration;
      const initialMode = entry.keyboardMode.snapshot();
      if (requireBracketedPaste && !initialMode.bracketedPaste) {
        throw new Error(
          "[bracketed_paste_required] bracketed paste mode is not active",
        );
      }
      // Validate every named key can actually be encoded before writing text.
      for (const key of parsed) {
        if (!encodeTerminalKey(key, initialMode)) {
          return false;
        }
      }
      let textSent = false;
      if (text) {
        if (
          !typable(entry) ||
          entry.streamGeneration !== startGen ||
          !entry.modeSync.isReady
        ) {
          return false;
        }
        const liveMode = entry.keyboardMode.snapshot();
        if (requireBracketedPaste && !liveMode.bracketedPaste) {
          throw new Error(
            "[bracketed_paste_required] bracketed paste mode is not active",
          );
        }
        const payload = paste
          ? encodePaste(text, liveMode.bracketedPaste, literal)
          : text;
        entry.stream.sendData(payload);
        grokSync.get(terminalId)?.input(text);
        textSent = true;
      }
      if (textSent && parsed.length > 0) {
        try {
          // Transport fence: ensure herdr-core has received the preceding
          // DATA frame on this ordered connection before starting the quiet
          // gap so buffered socket writes cannot collapse text + Enter together.
          await args.client.call("terminal.get", { terminal: terminalId });
          if (pasteEnterDelayMs > 0) {
            await Bun.sleep(pasteEnterDelayMs);
          }
          if (!typable(entry)) {
            throw new Error("terminal closed");
          }
          if (entry.streamGeneration !== startGen || !entry.modeSync.isReady) {
            if (!(await waitForModesReady(entry, 350))) {
              throw new Error("terminal modes unsynced");
            }
          }
        } catch (error) {
          throw new Error(
            `[partial_submission] terminal closed before submit key: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
        }
      }
      if (parsed.length > 0) {
        const keyMode = entry.keyboardMode.snapshot();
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
        const bytes = encodeTerminalKeys(parsed, keyMode);
        if (bytes.byteLength === 0) {
          if (textSent) {
            throw new Error("[partial_submission] submit key has no encoding");
          }
          return false;
        }
        if (!typable(entry)) {
          if (textSent) {
            throw new Error(
              "[partial_submission] terminal closed before submit key",
            );
          }
          return false;
        }
        try {
          entry.stream.sendData(bytes);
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
      noteInput(entry);
      if (entry.paneId) args.onPaneInput?.(entry.paneId);
      return true;
    };
    return options?.alreadySerialized
      ? execute()
      : serializeTerminalInput(terminalId, execute);
  }

  function notePaneInput(_ws: ServerWebSocket<unknown>, paneId: string) {
    for (const entry of allAttachments)
      if (entry.paneId === paneId) grokSync.get(entry.terminalId)?.input();
    args.onPaneInput?.(paneId);
  }

  function viewedTerminals(ws?: ServerWebSocket<unknown>): string[] {
    if (ws) return [...(bySocket.get(ws)?.keys() ?? [])];
    const out = new Set<string>();
    for (const entry of allAttachments) out.add(entry.terminalId);
    return [...out];
  }

  function statusTerminals(): Array<{ terminal_id: string; viewers: number }> {
    const counts = new Map<string, number>();
    for (const entry of allAttachments) {
      counts.set(entry.terminalId, (counts.get(entry.terminalId) ?? 0) + 1);
    }
    return [...counts.entries()].map(([terminal_id, viewers]) => ({
      terminal_id,
      viewers,
    }));
  }

  function claimCreatedPane(ws: ServerWebSocket<unknown>, paneId: string) {
    const display = args.displayOwnership;
    const who = identityOf(ws);
    if (!display || !who || !paneId) return;
    display.claimCreated(paneId, controller(ws, who, paneId));
  }

  function snapshotPaneOwner(paneId: string): DisplayController | null {
    return args.displayOwnership?.snapshotOwner(paneId) ?? null;
  }

  function inheritPaneOwner(targetPaneId: string, owner: DisplayController) {
    if (!targetPaneId) return;
    args.displayOwnership?.inherit(targetPaneId, owner);
  }

  function paneRemoved(paneId?: string, reason?: string, workspaceId?: string) {
    void reason;
    void workspaceId;
    if (paneId) {
      args.onForgetPane?.(paneId);
      args.displayOwnership?.forgetPane(paneId);
    }
    for (const entry of [...allAttachments]) {
      if (paneId && (entry.paneId === paneId || entry.terminalId === paneId)) {
        args.appearancePortal?.removeTerminal(entry.terminalId);
        detachEntry(entry, "terminal_gone");
      }
    }
  }

  function forgetPane(paneId: string) {
    args.onForgetPane?.(paneId);
    args.displayOwnership?.forgetPane(paneId);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    stopDisplayChanges?.();
    for (const entry of [...allAttachments]) {
      detachEntry(entry);
    }
    for (const ws of new Set([
      ...bySocket.keys(),
      ...inFlightAttaches.keys(),
      ...socketOpSeq.keys(),
    ])) {
      socketCleanupGen.set(ws, (socketCleanupGen.get(ws) ?? 0) + 1);
    }
    bySocket.clear();
    inFlightAttaches.clear();
    socketOpSeq.clear();
    socketDetachAllSeq.clear();
    socketAttachEpoch.clear();
    socketDetachTombstones.clear();
    lastTerminalBySocket.clear();
    allAttachments.clear();
    sizers.clear();
    grids.clear();
    coreSizes.clear();
    for (const timer of controlChecks.values()) clearTimeout(timer);
    controlChecks.clear();
    stitchTracker.clearAll();
  }

  return {
    currentTerminalId: (ws: ServerWebSocket<unknown>): string | null =>
      lastTerminalBySocket.get(ws) ?? null,
    /**
     * Every herdr-core terminal is served by the same adapter, so all advertise
     * the same methods. Entries are complete `EndpointWelcome` values: native
     * clients decode `generation` and `serverVersion` as required fields.
     */
    endpointAvailability: (
      terminalIds: Iterable<string>,
    ): Record<string, EndpointWelcome> =>
      Object.fromEntries(
        Array.from(new Set(terminalIds), (terminalId) => [
          terminalId,
          endpointWelcome(),
        ]),
      ),
    reserveTerminalOp,
    displayFor,
    agentChanged,
    handleTerminalRpc,
    acknowledgeFrame,
    handleBinaryAck,
    cleanupWs,
    notePaneInput,
    writeInput,
    serializeTerminalInput,
    beginStitch,
    endStitch,
    markStitchUnresolved,
    clearStitchUnresolved,
    waitForStitchClear,
    viewedTerminals,
    statusTerminals,
    refreshSurfaceCodecs: () => undefined,
    reconcileTerminals: async () => undefined,
    claimCreatedPane,
    snapshotPaneOwner,
    inheritPaneOwner,
    paneRemoved,
    forgetPane,
    dispose,
  };
}

export type HerdrCoreTerminalBridge = ReturnType<
  typeof createHerdrCoreTerminalBridge
>;
