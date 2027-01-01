import { terminalScreenCache } from "../../terminalScreenCache";
import { terminalScrollCache } from "../../terminalScrollCache";
import {
  captureTui,
  coldClaudeBand,
  emptyClaudePrompt,
  saveTui,
  TuiRecorder,
  tuiShift,
  type TuiScreen,
} from "../../terminalTuiScroll";
import { idlePrefetchAllowed } from "../../idlePrefetch";
import type { Events } from "../../../../shared/protocol/generated";
import { createEchoAcks, installTerminalEcho } from "../../terminalEcho";
import { medianRoundTrip } from "../../latencyAuto";
import { terminalReplyWindow } from "../../terminalResync";
import { attachTerminalGraphics } from "../../terminalGraphics";
import { TerminalGraphicsStore } from "../../../../shared/terminalGraphics";
import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { bridge, type ConnectionClient } from "../../api";
import {
  registerTerminalConnectionDisposer,
  type TerminalConnectionIdentity,
  terminalPushMatches,
} from "../../terminalConnection";
import {
  normalizeTerminalFontFamily,
  terminalFontOptions,
} from "../../appearance";
import { t } from "../../i18n";
import { SHELL_GEOMETRY_CHANGE_EVENT } from "../../app/shellLayout";
import { isMobileLayout, LAYOUT_CHANGE_EVENT } from "../../layoutPreferences";
import { detectShortcutPlatform } from "../../shortcutBindings";
import {
  getShortcutSnapshot,
  shortcutMatches,
  terminalLinkModifierMatches,
} from "../../shortcutPreferences";
import { noteTerminalFrame, noteTerminalOutput } from "../../startupGate";
import { store } from "../../store";
import {
  type ClipboardContent,
  copyTextFromUserGesture,
  createTerminalClipboardProvider,
  decodeTerminalClipboard,
  type PendingClipboardWrite,
  TERMINAL_CLIPBOARD_WINDOW_MS,
} from "../../terminalClipboard";
import {
  TerminalEndpointPresentation,
  type TerminalPresentationFrame,
} from "../../terminalEndpointPresentation";
import {
  TerminalFrameDecoder,
  TerminalResyncRetry,
} from "../../terminalFrameDecoder";
import {
  decodeBase64Bytes,
  TerminalBinaryStreamDecoder,
  TerminalUtf8Stream,
} from "../../terminalBinaryCodec";
import {
  acknowledgeTerminalFrame,
  requestTerminalResync,
} from "../../terminalFrameAck";
import {
  TerminalHistorySelection,
  type TerminalHistoryViewport,
} from "../../terminalHistorySelection";
import {
  type CachedRow,
  captureRenderStateRow,
  renderStateRowHash,
  parseHistoryRows,
  snapshotRenderState,
  WebScrollOverscanLayer,
} from "../../terminalScrollOverscan";
import { detectPromptBox, screenShowsSelection } from "termglide/agents";
import {
  BackgroundRefreshPlanner,
  clearOfLabel,
  type BandShift,
  FlickCarry,
  LocalScrollModel,
  lostOverlap,
  OutputGlide,
  ScrollFollower,
  WheelMotion,
  wheelBatches,
} from "termglide/scroll";
import { terminalCellAtPoint, terminalPageScroll } from "../../terminalScroll";
import {
  detectTerminalScrollShift,
  isMouseWheelReport,
  isMouseReport,
  isMousePressReport,
  PRECISION_STICKY_MS,
  type WheelHints,
  wheelDeltaToLines,
} from "../../terminalSmoothScroll";
import { KEY_CTRL, type TerminalKey } from "../../../../shared/terminalKey";
import type { TerminalModifiedInput } from "../../terminalModifiers";
import {
  registerTerminalLinkProvider,
  type TerminalResolvedLink,
  type TerminalTouchLink,
} from "../../terminalLinkProvider";
import { terminalFileTarget, terminalHyperlinkUrl } from "../../terminalLinks";
import {
  type RenderState,
  TERMINAL_RESET,
  TerminalEngine,
  type TerminalTheme,
} from "../../terminalEngine";
import {
  TerminalAttachFrameWatchdog,
  TerminalResizeSync,
  type TerminalSize,
} from "../../terminalResize";
import {
  onTerminalInput,
  type TerminalInput,
} from "../../terminalInputBatcher";
import { TerminalTouchSelection } from "../../terminalTouchSelection";
import {
  terminalScreens,
  terminalZoom,
  zoomedTerminalFontSize,
} from "../../touchGestures";
import type { PaneLayout } from "../../types";
import type { TerminalFrameParts } from "../../../../shared/terminalFrame";
import type { PromptEditorControl } from "../promptEditor/PromptEditor";
import type { TerminalFileLinkMenuState } from "../TerminalFileLinkMenu";
import {
  terminalSelectionContent,
  samePassage,
  terminalAgentCopyContent,
  terminalMarkdownContent,
} from "../../terminalRichCopy";

export function focusTerminalEndpoint(
  client: ConnectionClient,
  terminalId: string | undefined,
) {
  if (
    !terminalId ||
    !client.isCurrent() ||
    !store
      .get()
      .endpointAvailability[terminalId]?.methods.includes("pane.focus")
  )
    return;
  void client
    .call("terminal.focus", { terminal_id: terminalId })
    .catch(() => null);
}

export function detachTerminal(client: ConnectionClient, terminalId: string) {
  void client
    .call("terminal.detach", { terminal_id: terminalId })
    .catch(() => null);
}

/** True only once `pending` has held continuously for `delayMs`. */
export function useDelayedFlag(pending: boolean, delayMs: number): boolean {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!pending) {
      setElapsed(false);
      return;
    }
    const timer = window.setTimeout(() => setElapsed(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [delayMs, pending]);
  return pending && elapsed;
}

/** Font options for the layout and scale, with this browser's pinch zoom. */
export function terminalDensity(uiScale: number, zoom = terminalZoom()) {
  const compact = typeof window !== "undefined" && isMobileLayout();
  const options = terminalFontOptions(compact, uiScale);
  const fontSize = zoomedTerminalFontSize(options.fontSize, zoom);
  return { ...options, fontSize };
}

export function isApplePlatform() {
  return detectShortcutPlatform() === "mac";
}

export function shouldAvoidVirtualKeyboard() {
  return isMobileLayout() || window.matchMedia("(any-pointer: coarse)").matches;
}

export function isSafariBrowser() {
  return /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
}

export function cancelEvent(e: Event) {
  e.preventDefault();
  e.stopPropagation();
}

/** Cancels the event and keeps every later listener from seeing it. */
export function swallowEvent(e: Event) {
  e.preventDefault();
  e.stopImmediatePropagation();
}

/** Gate keyboard input; a read-only textarea keeps the device keyboard shut. */
export function setTerminalStdinDisabled(
  term: TerminalEngine,
  disabled: boolean,
) {
  term.setOptions({ disableStdin: disabled });
}

export function terminalClipboardRoot(refs?: TerminalRefs) {
  const state = store.get();
  const pane = state.panes.find(
    (item) => item.pane_id === refs?.paneId.current,
  );
  const workspace = state.workspaces.find(
    (item) => item.workspace_id === refs?.workspaceId.current,
  );
  return pane?.cwd ?? workspace?.worktree?.checkout_path ?? workspace?.cwd;
}

// Start clipboard writes in the release gesture, including on Safari.
/** Rows of an agent's transcript remembered above and below its screen. */
const SEEN_ROWS = 2000;
export function copyFinishedSelection(
  text: string,
  refs?: TerminalRefs,
  write: (content: ClipboardContent) => Promise<void> = (content) =>
    copyTextFromUserGesture(content.text, { html: content.html }),
): ClipboardContent | undefined {
  const copied = terminalSelectionContent(
    text,
    refs?.term.current,
    terminalClipboardRoot(refs),
    refs?.agentPane.current,
  );
  if (!copied.text) return;
  if (refs)
    refs.localCopyUntil.current =
      performance.now() + TERMINAL_CLIPBOARD_WINDOW_MS;
  void write(copied).then(
    () =>
      store.notify({
        kind: "info",
        message: t("Copied {count} characters", {
          count: copied.text.length.toLocaleString(),
        }),
        autoDismissMs: 1500,
      }),
    () => {},
  );
  return copied;
}

const box = <T>(current: T): RefObject<T> => ({ current });
const TERMINAL_EVICTION_WINDOW_MS = 60_000;
const TERMINAL_EVICTION_MAX_RETRIES = 3;

export type TerminalWorkspaceFileRequest = {
  connectionId: string;
  connectionGeneration: number;
  workspaceId: string;
  paneId?: string;
  path: string;
  line?: number;
  col?: number;
  end_line?: number;
  end_col?: number;
};

function createTerminalRefs(initial: {
  composerOpen: boolean;
  viewOnly: boolean;
  terminalTheme: TerminalTheme;
  uiScale: number;
  fontFamily: string;
}) {
  return {
    term: box<TerminalEngine | null>(null),
    presentation: box<TerminalEndpointPresentation | null>(null),
    echo: box<ReturnType<typeof installTerminalEcho> | null>(null),
    smoothScroll: box<Pick<
      TerminalSmoothScroll,
      "snap" | "follow" | "page" | "cancelWarm" | "checkWarm"
    > | null>(null),
    resizeSync: box<TerminalResizeSync | null>(null),
    touchSelection: box<TerminalTouchSelection | null>(null),
    linkRevision: box(0),
    linkReady: box(false),
    touchLinkIntent: box(0),
    inputActive: box(false),
    inputSession: box(0),
    agentPane: box(false),
    agentPrompt: box(false),
    idleClaude: box(false),
    solo: box(false),
    localCopyUntil: box(0),
    // The three thumbnails drawn by TerminalImagePreviews. URLs belong to
    // the keyboard session which uploaded them, never to another pane.
    pastedImages: new Map<
      string,
      { paneId: string | undefined; src: string }
    >(),
    composerOpen: box(initial.composerOpen),
    // The desktop prompt editor over this pane, while it is mounted.
    promptEditor: box<PromptEditorControl | null>(null),
    viewOnly: box(initial.viewOnly),
    // The view syncs the pane refs in a layout effect before any reader runs.
    isActivePane: box(false),
    workspaceId: box<string | undefined>(undefined),
    paneId: box<string | undefined>(undefined),
    paneTerminalId: box<string | undefined>(undefined),
    paneTabId: box<string | undefined>(undefined),
    paneLayout: box<PaneLayout | null>(null),
    onOpenWorkspaceFile: box<
      ((request: TerminalWorkspaceFileRequest) => void) | undefined
    >(undefined),
    // Theme, scale and font update the terminal in place without recreating it.
    terminalTheme: box(initial.terminalTheme),
    uiScale: box(initial.uiScale),
    fontFamily: box(initial.fontFamily),
    // Attach bookkeeping. Frames for any terminal but the desired one drop.
    desiredTerminal: box<string | null>(null),
    attachedTerminal: box<string | null>(null),
    attachingTerminal: box<string | null>(null),
    renderedTerminal: box<string | null>(null),
    attachEvictions: box<number[]>([]),
    restoreScreen: box<
      ((paneId: string, terminalId: string) => number | undefined) | null
    >(null),
    resumeFrame: box<{ terminalId: string; seq: number } | null>(null),
    attachWatchdog: new TerminalAttachFrameWatchdog(),
    attachTimeouts: box(0),
    // Another device sizes this pane: mirror its size, scaled to fit, and
    // pan a pinch-zoomed view by this offset.
    followShared: box(false),
    automaticFocus: box(false),
    controlMode: box(false),
    followPan: box({ x: 0, y: 0 }),
    // Explicit display ownership takes precedence over an older frame.
    mayResize: box(true),
    ownsDisplay: box(false),
    bridgeFollow: box(false),
    /** The grid of the last frame, to follow it if control ends after it. */
    sharedGrid: box<TerminalSize | null>(null),
    framesPaused: box(false),
  };
}

/**
 * While following another device's size, keep the grid at the frame size and
 * scale it down (never up) to fit the container; otherwise undo the scale.
 * Pinch zoom magnifies that fitted view (`live` previews a pinch in progress)
 * and `pan`, clamped in place, shows the part that no longer fits. Returns the
 * applied scale.
 */
export function applyTerminalFollowScale(
  term: TerminalEngine,
  container: HTMLElement,
  follow: boolean,
  pan = { x: 0, y: 0 },
  live = 1,
): number {
  const style = container.style;
  if (!follow) {
    if (!container.classList.contains("is-following")) return 1;
    container.classList.remove("is-following");
    delete container.dataset.letterbox;
    for (const name of ["scale", "x", "y", "width", "height"])
      style.removeProperty(`--terminal-follow-${name}`);
    return 1;
  }
  // The followed grid is not what this screen would fit: offer to fit it.
  const fits = measureTerminalFit(term, container);
  if (fits && (fits.cols !== term.cols || fits.rows !== term.rows))
    container.dataset.letterbox = "";
  else delete container.dataset.letterbox;
  const element = term.element;
  const screen = term.screenSize();
  let scale = live;
  let width = 0;
  let height = 0;
  if (screen.width > 0 && screen.height > 0) {
    const computed = getComputedStyle(element);
    const px = (value: string) => Number.parseFloat(value) || 0;
    width = screen.width + px(computed.paddingLeft) + px(computed.paddingRight);
    height =
      screen.height + px(computed.paddingTop) + px(computed.paddingBottom);
    // The font already carries the zoom: fit as if the container did too.
    const zoom = terminalZoom();
    scale *= Math.min(
      1,
      (zoom * container.clientWidth) / width,
      (zoom * container.clientHeight) / height,
    );
  }
  scale = Math.max(0.1, Math.round(scale * 1000) / 1000);
  // A view smaller than its container stays at the origin; a larger one
  // keeps covering it.
  const clampPan = (offset: number, room: number) =>
    Math.round(Math.min(0, Math.max(room, offset)));
  pan.x = clampPan(pan.x, container.clientWidth - width * scale);
  pan.y = clampPan(pan.y, container.clientHeight - height * scale);
  container.classList.add("is-following");
  style.setProperty("--terminal-follow-scale", String(scale));
  style.setProperty("--terminal-follow-x", `${pan.x}px`);
  style.setProperty("--terminal-follow-y", `${pan.y}px`);
  style.setProperty("--terminal-follow-width", `${width}px`);
  style.setProperty("--terminal-follow-height", `${height}px`);
  return scale;
}

/**
 * The grid `fit()` would give the terminal in `container`, without applying
 * it: a following view keeps the shared grid until this device takes it.
 */
export function measureTerminalFit(
  term: TerminalEngine,
  container: HTMLElement,
): TerminalSize | null {
  if (container.clientWidth <= 0 || container.clientHeight <= 0) return null;
  const px = (value: string) => Number.parseFloat(value) || 0;
  // Fractional, as `fit()` measures the screen inside it.
  const box = getComputedStyle(container);
  const width = px(box.width) || container.clientWidth;
  const height = px(box.height) || container.clientHeight;
  const style = getComputedStyle(term.element);
  const cell = term.cellSize();
  if (cell.width <= 0 || cell.height <= 0) return null;
  return {
    cols: Math.max(
      2,
      Math.floor(
        (width - px(style.paddingLeft) - px(style.paddingRight)) / cell.width,
      ),
    ),
    rows: Math.max(
      1,
      Math.floor(
        (height - px(style.paddingTop) - px(style.paddingBottom)) / cell.height,
      ),
    ),
  };
}

/** Mutable state a terminal view and its terminal session share across renders. */
export type TerminalRefs = ReturnType<typeof createTerminalRefs>;

const HISTORY_PREFETCH_LINES = 800;
const TRACKPAD_END_MS = 64;
const NOTCH_BURST_MS = 180;

/**
 * With terminal_local_history: the main-screen history a full paint seeds
 * the engine's scrollback with, and the lines it keeps as output goes on.
 * Phones and tablets take less, for their links and memory.
 */
export function terminalLocalHistory() {
  const touch =
    isMobileLayout() || window.matchMedia("(pointer: coarse)").matches;
  return touch
    ? { attach: 500, scrollback: 2_000 }
    : { attach: 2_000, scrollback: 10_000 };
}

const reportDecoder = new TextDecoder();
/** Input that reports to the program instead of typing: a wheel, or focus. */
function reportsOnly(input: Uint8Array): boolean {
  return passiveReport(reportDecoder.decode(input));
}
function passiveReport(data: string) {
  return (
    (isMouseReport(data) && !isMousePressReport(data)) ||
    isMouseWheelReport(data) ||
    /^(?:\x1b\[[IO])+$/.test(data)
  );
}

/** Forward interrupts to the agent without treating them as prompt typing. */
export function keepsEditorHistory(input: TerminalInput | null): boolean {
  if (!input) return false;
  if (input instanceof Uint8Array)
    return input.length === 1 && (input[0] === 3 || input[0] === 27);
  return input.every(
    ({ kind, key, char, mods }) =>
      kind === "release" ||
      key === "Esc" ||
      key === "PageUp" ||
      key === "PageDown" ||
      (key === "Char" && char === "c" && !!(mods & KEY_CTRL)),
  );
}

// Process-wide monotonic revision counter so remounted terminal sessions never
// collide on revision 1 with a persisted cross-pane WebScrollbackCache.
let nextGlobalLocalRevision = 1;

/** Positive travel reveals older rows. Only the display tick advances motion
 * or dispatches a wheel batch. Draw callbacks supply rows at the new origin. */
export function createTerminalSmoothScroll(options: {
  term: TerminalEngine;
  client: ConnectionClient;
  /** Unguarded base connection client for connection-scoped caches (avoids retaining pane DOM refs). */
  cacheClient?: ConnectionClient;
  refs: TerminalRefs;
  graphics: () => HTMLElement | null;
  mouseReporting: () => boolean | undefined;
  disposed: () => boolean;
  acceptsInput?: () => boolean;
  interacting?: () => boolean;
  /**
   * The engine keeps the main screen's scrollback (a herdr-core stream with
   * terminal_local_history), so positions come from it, not from frames.
   */
  localHistory?: () => boolean;
  /** The screen left the live bottom of the local scrollback, or returned. */
  scrolledBack?: (back: boolean) => void;
  onScrollStart?: () => void;
  now?: () => number;
  roundTripMs?: () => number | null;
}) {
  const { term, client, refs } = options;
  const link = options.roundTripMs ?? medianRoundTrip;
  let nextLinkSample = -Infinity;
  const localHistory = options.localHistory ?? (() => false);
  const now = options.now ?? (() => performance.now());
  const reducedMotion =
    typeof window !== "undefined"
      ? window.matchMedia?.("(prefers-reduced-motion: reduce)")
      : undefined;
  const scrollCache = terminalScrollCache(options.cacheClient ?? client);
  const recorder = new TuiRecorder(scrollCache);
  const paneKey = () =>
    scrollCache.key(
      refs.paneId.current ?? "",
      refs.desiredTerminal.current ?? terminalId ?? "",
    );
  let claimedCacheKey = "";
  const currentCache = () => {
    const key = paneKey();
    const cache = scrollCache.scrollback(key);
    if (claimedCacheKey !== key) {
      claimedCacheKey = key;
      // Rows left by a prior attachment on the shared connection cache lose
      // authoritative live status until this attachment reads and verifies them.
      cache.demoteLiveRows();
    }
    return cache;
  };
  const layer = new WebScrollOverscanLayer(
    term.element,
    (...args) => term.setScroll(...args),
    options.graphics,
  );
  let follower: ScrollFollower<CachedRow> | null = null;
  let localModel: LocalScrollModel | null = null;
  /** Where the last gesture found no more rows; wrong, it costs part of one. */
  let end = 0;
  /** Original monotonic timestamp (in `now()` units) when `end` was recorded. */
  let endAt: number | null = null;
  let warm: {
    strip: CachedRow[];
    origin: TuiScreen;
    returnedAt?: number;
  } | null = null;
  let probeAt = 0;
  let refreshWarm = false;
  let attempted = "";
  let warmTimer: ReturnType<typeof setTimeout> | null = null;
  const cancelWarmTimer = () => {
    refreshWarm = false;
    if (warmTimer !== null) globalThis.clearTimeout(warmTimer);
    warmTimer = null;
  };
  const remember = () => {
    if (!app || !follower || !band || !previousScreen || warm) return;
    // Refs can already name the incoming pane when reset retires this one.
    saveTui(scrollCache, gestureKey, previousScreen, band, follower);
  };
  /** What was seen around the screen as it is now, which may have moved. */
  const recall = ({ rows, digest, label, grok, band: live }: TuiScreen) => {
    if (!rows.length) {
      end = 0;
      endAt = null;
      return null;
    }
    const cols = rows[0]!.cols;
    const restored = scrollCache.tuiStore.restore(
      paneKey(),
      digest,
      cols,
      rows.length,
      Date.now(),
      label,
    );
    if (
      !restored ||
      (grok &&
        (restored.band.regionTop !== live?.regionTop ||
          restored.band.regionBottom !== live.regionBottom))
    ) {
      end = 0;
      endAt = null;
      return null;
    }
    band = restored.band;
    step = restored.rowsPerWheel;
    end = restored.end;
    endAt = restored.endAt;
    return {
      above: restored.above,
      below: restored.below,
      gainVerified: restored.gainVerified,
    };
  };
  let carry: FlickCarry | undefined;
  let scheduled = false;
  let lateRedrawTimer: ReturnType<typeof setTimeout> | null = null;
  const cancelLateRedrawTimer = () => {
    if (lateRedrawTimer === null) return;
    globalThis.clearTimeout(lateRedrawTimer);
    lateRedrawTimer = null;
  };
  const scheduleLateRedrawCleanup = (at: number) => {
    if (lateRedrawTimer !== null || !follower) return;
    const delayMs = Math.max(50, Math.ceil(follower.redrawWaitMs(at)) + 50);
    lateRedrawTimer = globalThis.setTimeout(() => {
      lateRedrawTimer = null;
      if (!follower || follower.active) return;
      const checkAt = now();
      if (!follower.acceptsRedraw(checkAt)) {
        step = follower.rowsPerWheel;
        snap();
      } else {
        scheduleLateRedrawCleanup(checkAt);
      }
    }, delayMs);
  };
  let terminalId: string | null = null;
  let gestureKey = "";
  let point = { x: 0, y: 0 };
  let cell: ReturnType<typeof terminalCellAtPoint> | null = null;
  const aim = (position: typeof point) => {
    if (position.x !== point.x || position.y !== point.y) cell = null;
    point = position;
  };
  let app = false;
  let previousScreen: TuiScreen | null = null;
  let band: Pick<BandShift, "regionTop" | "regionBottom"> | null = null;
  let trackpad = false;
  let lastPrecision = -Infinity;
  let lastNotch = -Infinity;
  let notchRemainder = 0;
  let notchSign = 0;
  let step = 1;
  let wheelSign = 0;
  let wheelAt = -Infinity;
  let committedHistory: TerminalHistoryViewport | undefined;
  let committedRows: CachedRow[] = [];
  let committedHashes: Uint32Array = new Uint32Array(0);
  let pendingCommit: {
    history: TerminalHistoryViewport | undefined;
  } | null = null;
  let theme = term.options.theme;
  let screen = term.buffer.active.type;
  let clearTail = "";
  let prefetchKey = "";
  let prefetchAt = Number.NEGATIVE_INFINITY;
  let prefetchInFlight = false;
  let prefetchEpoch = 0;
  let prefetchTimer: number | null = null;
  // Bumped by every presented frame and session mount, as Herdr's history
  // revision was by output: lines may have moved, so cached rows are re-verified.
  let localRevision = nextGlobalLocalRevision++;
  // Lines the local scrollback moved (positive: older) since the last commit.
  let scrolled = 0;
  let scrolledBack = false;
  // A drag needs only one trailing row. A stepped wheel can reuse a short
  // strip for its whole trajectory without changing the WASM origin again.
  let edge: CachedRow[] = [];
  let edgeSide = 0;
  let pendingPage: {
    before: ReturnType<typeof snapshotRenderState> | TuiScreen;
    history?: TerminalHistoryViewport;
    sign: number;
    until: number;
  } | null = null;
  let pageGlide: {
    curve: WheelMotion;
    top: number;
    end: number;
    rows: CachedRow[];
    tui: boolean;
  } | null = null;
  const output = new OutputGlide();
  let outputHead: CachedRow[] = [];
  let outputRows: CachedRow[] = [];
  let quietUntil = 0;
  const stopOutput = () => {
    if (outputRows.length) {
      layer.hide();
      scheduled = false;
    }
    output.reset();
    outputHead = outputRows = [];
  };

  const cellHeight = () => {
    const grid = term.deviceGrid();
    return grid ? grid.cellH / grid.dpr : term.cellSize().height;
  };
  // `grid` is the screen the rows come from: the drawn state when there is one.
  const mainViewport = (
    history: TerminalHistoryViewport | undefined,
    mouseReporting: boolean,
    grid: { cols: number; rows: number } = term,
  ): history is TerminalHistoryViewport =>
    !!history &&
    !mouseReporting &&
    history.total >= history.rows &&
    history.cols > 0 &&
    history.rows > 0 &&
    history.cols <= grid.cols &&
    history.rows <= grid.rows &&
    term.drawing &&
    term.buffer.active.type !== "alternate";
  let ready = false;
  const eligible = () =>
    ready && mainViewport(committedHistory, options.mouseReporting() === true);
  /** The engine's scrollback position, in the shape of Herdr's history. */
  const localViewport = (): TerminalHistoryViewport | undefined => {
    const position = term.scrollPosition();
    return position
      ? { revision: localRevision, ...position, cols: term.cols }
      : undefined;
  };
  /** A main screen the program does not take the wheel on scrolls locally. */
  const localScreen = () =>
    localHistory() &&
    options.mouseReporting() !== true &&
    term.buffer.active.type !== "alternate";
  const appScreen = () => !localScreen() && !eligible();
  const solo = () =>
    refs.solo?.current &&
    refs.isActivePane.current &&
    !refs.viewOnly.current &&
    !refs.followShared.current &&
    !refs.framesPaused.current &&
    !reducedMotion?.matches &&
    !globalThis.document?.hidden &&
    idlePrefetchAllowed() &&
    options.acceptsInput?.() === true;
  const canWarm = () =>
    !options.disposed() &&
    refs.idleClaude?.current &&
    solo() &&
    !options.interacting?.() &&
    term.drawing &&
    term.buffer.active.type === "alternate" &&
    appScreen() &&
    (options.mouseReporting() || term.modes.mouseTrackingMode !== "none") &&
    !!refs.desiredTerminal.current &&
    refs.attachedTerminal.current === refs.desiredTerminal.current &&
    !term.hasSelection() &&
    !term.predicting &&
    !carry &&
    !trackpad &&
    !pendingPage &&
    !pageGlide &&
    !localModel &&
    !refs.presentation.current?.selectionDrag &&
    !refs.touchSelection.current?.active &&
    !store.terminalScrollReason(refs.desiredTerminal.current, true);
  /** The engine's screen moved since the last commit. */
  const localMoved = () => {
    const position = term.scrollPosition();
    return (
      !!position &&
      (position.top !== committedHistory?.top ||
        position.total !== committedHistory?.total)
    );
  };
  // The followed view's CSS scale: wheel pixels are screen pixels.
  const followScale = () => {
    if (!refs.followShared.current) return 1;
    const scale = Number.parseFloat(
      term.element
        .closest<HTMLElement>(".is-following")
        ?.style.getPropertyValue("--terminal-follow-scale") ?? "",
    );
    return Number.isFinite(scale) && scale > 0 ? scale : 1;
  };

  const offset = () => {
    if (pageGlide) return pageGlide.curve.position(now());
    if (localModel) {
      if (!committedHistory) return 0;
      const { top, total, rows } = committedHistory;
      return Math.min(
        top,
        Math.max(top + rows - total, top - localModel.shown),
      );
    }
    if (!follower) return outputRows.length ? output.offset(now()) : 0;
    if (app || !committedHistory) return follower.offset;
    const { top, total, rows } = committedHistory;
    return Math.min(top, Math.max(top + rows - total, follower.offset));
  };
  const apply = (y = offset()) => {
    const grid = term.deviceGrid();
    if (warm && grid) return layer.pin(warm.strip, grid);
    if (!grid || !y || (app && !band) || reducedMotion?.matches)
      return layer.hide();
    if (pageGlide) {
      const { top, end, rows, tui } = pageGlide;
      return layer.apply(y, grid, top, end, rows, tui);
    }
    const rows = follower
      ? y > 0
        ? follower.above
        : follower.below
      : localModel
        ? edge
        : outputRows;
    layer.apply(
      y,
      grid,
      band?.regionTop ?? 0,
      band ? band.regionBottom + 1 : (committedHistory?.rows ?? term.rows),
      rows,
      app,
    );
  };
  const sendWheels = (lines: number) => {
    if (!terminalId || !lines) return;
    const sign = Math.sign(lines);
    const at = now();
    // On hc, Claude 2.1.358 consumes exactly one report on a reversal
    // before 1500 ms, even when the reports arrive in a single batch.
    // Count only the reports it scrolls by, including on the hidden return.
    if (
      previousScreen?.claude &&
      follower?.rowsPerWheel === 1 &&
      wheelSign === -sign &&
      at - wheelAt < 1500
    )
      lines += sign;
    wheelSign = sign;
    wheelAt = at;
    cell ??= terminalCellAtPoint(term, point.x, point.y);
    for (const batch of wheelBatches(lines)) {
      void client
        .call("terminal.scroll", {
          terminal_id: terminalId,
          source: "wheel",
          direction: batch > 0 ? "up" : "down",
          lines: Math.abs(batch),
          ...cell,
        })
        .catch(() => {});
    }
  };
  const snap = () => {
    cancelWarmTimer();
    cancelLateRedrawTimer();
    probeAt = 0;
    scheduled = false;
    stopOutput();
    pendingPage = pageGlide = null;
    // Queue only the speculative surplus behind outstanding reports, before
    // the key or click. Never send a correction to a different pane or app.
    const correction = app && follower ? follower.correction : 0;
    if (
      correction &&
      terminalId === refs.attachedTerminal.current &&
      !refs.viewOnly.current &&
      !refs.followShared.current &&
      client.isCurrent() &&
      term.buffer.active.type === screen &&
      (options.mouseReporting() || term.modes.mouseTrackingMode !== "none")
    )
      sendWheels(correction);
    if (warm) {
      band = null;
      warm = null;
      recorder.screen = null;
    } else if (app && previousScreen && gestureKey === paneKey()) {
      recorder.screen = previousScreen;
    }
    cell = null;
    edge = [];
    edgeSide = 0;
    if (follower) {
      end = follower.end;
      endAt = follower.endAt;
    }
    remember();
    follower = null;
    localModel = null;
    carry = undefined;
    previousScreen = null;
    trackpad = false;
    app = false;
    band = null;
    layer.hide();
  };

  // Commit the leading row instead of the nearest one. The uncovered edge
  // then always comes from the old viewport, including on reversal. Land a
  // short detent at its destination in one upload; every subsequent visible
  // pixel of that spring is a uniform-only replay.
  const commitLocal = (shown: number, steppedTop: number | null) => {
    const current = committedHistory!;
    const before = term.scrollPosition()?.top ?? current.top;
    if (reducedMotion?.matches) {
      layer.hide();
      const move = Math.round(shown) - before;
      if (move) {
        term.scrollLines(move);
        scrolled -= move;
      }
      return;
    }
    const delta = current.top - shown;
    if (
      current.top === before &&
      (!delta ||
        (Math.abs(delta) < edge.length && Math.sign(delta) === edgeSide))
    ) {
      apply();
      return;
    }
    let target = shown < before ? Math.floor(shown) : Math.ceil(shown);
    if (
      steppedTop !== null &&
      (before - shown) * (shown - steppedTop) > 0 &&
      Math.abs(steppedTop - before) <= Math.min(4, current.rows) &&
      !term.hasSelection()
    )
      target = steppedTop;
    const move = before - target;
    if (!move) return apply();
    const count = Math.ceil(Math.abs(target - shown));
    const first = move > 0 ? current.rows - move : -move - count;
    const state =
      count && Math.abs(move) <= current.rows
        ? term.currentRenderState()
        : null;
    edge =
      state && first >= 0 && first + count <= state.rows
        ? Array.from({ length: count }, (_, i) =>
            captureRenderStateRow(state, first + i),
          )
        : [];
    edgeSide = -Math.sign(move);
    // A jump larger than a screen has no overlap. Land on a whole row.
    const to = edge.length ? target : Math.round(shown);
    term.scrollLines(to - before);
    scrolled += before - to;
    // onSyncRender applies this offset against the new origin this frame.
  };

  const syncApp = (state: RenderState) => {
    const f = follower!;
    const at = now();
    if (!warm && !f.active && !f.acceptsRedraw(at)) {
      step = f.rowsPerWheel;
      snap();
      return;
    }
    const previous = previousScreen;
    const current = captureTui(state, previous?.rows);
    // Never send queued read-ahead (including corrective wheel events)
    // through a picker or another app replacing the Grok transcript.
    if (previous?.grok && (!current.grok || !current.band)) {
      f.disableReadAhead();
      return snap();
    }
    if (
      warm &&
      (!canWarm() ||
        !current.claude ||
        current.box?.top !== warm.origin.box?.top ||
        !current.box ||
        !emptyClaudePrompt(current) ||
        screenShowsSelection(current.text, current.box.inputTop - 1) ||
        current.rows[0]?.cols !== warm.origin.rows[0]?.cols ||
        current.rows.length !== warm.origin.rows.length)
    )
      return snap();
    if (previous && (warm || f.acceptsRedraw(at))) {
      const preferredSign = f.preferredSign;
      const from = previous.digest;
      const to = current.digest;
      const shift = tuiShift(
        previous,
        current,
        preferredSign,
        f.drawn - f.requested,
      );
      const common = shift ?? (band && clearOfLabel(band, current.label));
      if (
        band &&
        common &&
        (band.regionBottom > common.regionBottom ||
          band.regionTop < common.regionTop)
      ) {
        const bottom = previous.rows.slice(
          common.regionBottom + 1,
          band.regionBottom + 1,
        );
        const top = previous.rows.slice(band.regionTop, common.regionTop);
        if (previous.label < 0 || previous.label > band.regionBottom)
          f.cover(bottom, top);
        band = common;
      }
      if (shift) {
        const { regionTop, regionBottom, shiftLines, exiting } = shift;
        if (
          warm &&
          (Math.abs(shiftLines) > Math.abs(f.requested - f.drawn) * 6 ||
            shiftLines > f.drawn)
        )
          return snap();
        f.redraw(-shiftLines, exiting, regionBottom - regionTop + 1, at);
        band = current.band ?? { regionTop, regionBottom };
        if (current.band)
          f.uncover(
            regionTop - band.regionTop,
            band.regionBottom - regionBottom,
          );
        end = f.end;
        endAt = f.endAt;
        if (f.active) start();
      } else if (
        warm &&
        previous.rows.some(
          (row, i) =>
            i < warm!.strip.length &&
            i !== current.label &&
            i !== previous.label &&
            row.key !== current.rows[i]?.key,
        )
      ) {
        return snap();
      } else if (lostOverlap(from, to, preferredSign, band ?? undefined)) {
        if (warm) return snap();
        f.lostOverlap(at);
        band = null;
      }
    }
    previousScreen = current;
    apply();
  };

  const clearRows = () => {
    recorder.screen = null;
    attempted = "";
    scrollCache.forgetPane(paneKey());
    layer.invalidate();
    prefetchKey = "";
    prefetchEpoch++;
    prefetchAt = Number.NEGATIVE_INFINITY;
  };
  // hc reads history by scrolling a full-screen program, which every viewer
  // would watch: only a bridge that keeps the history itself is asked.
  const prefetchable = () =>
    !localHistory() && client.supports?.("terminal_stream_continuous") !== true;
  const prefetchHistory = () => {
    prefetchTimer = null;
    const paneId = refs.paneId.current;
    const history = committedHistory;
    if (
      options.disposed() ||
      prefetchInFlight ||
      !paneId ||
      !client.isCurrent() ||
      !eligible() ||
      !history
    )
      return;
    prefetchInFlight = true;
    prefetchAt = performance.now();
    const epoch = prefetchEpoch;
    const rtt = link() ?? 60;
    const targetLines = Math.max(
      HISTORY_PREFETCH_LINES,
      BackgroundRefreshPlanner.historyBudget(history.rows, false, rtt),
    );
    void client
      .call("terminal.history", {
        pane_id: paneId,
        lines: targetLines,
      })
      .then(
        (result: { text?: unknown } | null) => {
          prefetchInFlight = false;
          const current = committedHistory;
          if (
            options.disposed() ||
            epoch !== prefetchEpoch ||
            paneId !== refs.paneId.current ||
            typeof result?.text !== "string" ||
            !current ||
            !eligible()
          )
            return;
          const rows = parseHistoryRows(
            result.text,
            current.cols,
            term.options.theme,
          );
          scrollCache.bumpMutation(paneKey());
          if (
            currentCache().ingestHistoryRows(rows, current, committedRows) > 0
          )
            apply();
        },
        () => {
          prefetchInFlight = false;
        },
      );
  };
  /**
   * Fetches history once per terminal and grid, and again (rate-limited)
   * when a scroll reaches rows above the screen nobody recorded yet.
   */
  const schedulePrefetch = (scrolling: boolean) => {
    const history = committedHistory;
    if (!prefetchable() || !history || history.top <= 0 || prefetchInFlight)
      return;
    const key = `${refs.desiredTerminal.current}:${refs.paneId.current}:${history.cols}x${history.rows}`;
    if (key === prefetchKey) {
      if (
        !scrolling ||
        currentCache().getRow(-1, history, history.rows, history.cols) ||
        // terminal.history reads only the most recent lines.
        history.top <= history.total - HISTORY_PREFETCH_LINES ||
        performance.now() - prefetchAt < terminalReplyWindow(link())
      )
        return;
    }
    prefetchKey = key;
    if (prefetchTimer !== null) window.clearTimeout(prefetchTimer);
    prefetchTimer = window.setTimeout(prefetchHistory, scrolling ? 0 : 250);
  };

  /** Keeps the engine's screen `top` and its rows at their lines. */
  const captureLocal = (
    view: TerminalHistoryViewport,
    top: number,
    state: RenderState,
  ) => {
    const viewport = { ...view, top };
    scrollCache.bumpMutation(paneKey());
    currentCache().captureViewport(
      viewport,
      snapshotRenderState(state, committedRows, viewport).rows,
    );
  };
  let idleLocalPrefetchHandle:
    | { kind: "idle"; id: number }
    | { kind: "timeout"; id: ReturnType<typeof setTimeout> }
    | null = null;
  const cancelIdleLocalPrefetch = () => {
    if (!idleLocalPrefetchHandle) return;
    const handle = idleLocalPrefetchHandle;
    idleLocalPrefetchHandle = null;
    if (
      handle.kind === "idle" &&
      typeof window !== "undefined" &&
      typeof window.cancelIdleCallback === "function"
    ) {
      window.cancelIdleCallback(handle.id);
    } else {
      globalThis.clearTimeout(handle.id);
    }
  };
  // The shared pane cache is advisory. Never warm it on the input path or
  // while streaming, and yield between screens even on a tall terminal.
  const scheduleIdleLocalPrefetch = (remaining = 5) => {
    if (
      !remaining ||
      idleLocalPrefetchHandle ||
      !localHistory() ||
      localModel ||
      follower
    )
      return;
    const run = (deadline?: IdleDeadline) => {
      idleLocalPrefetchHandle = null;
      if (
        options.disposed() ||
        !term.drawing ||
        !localScreen() ||
        outputRows.length ||
        pendingCommit ||
        localModel ||
        follower
      )
        return;
      if (deadline && deadline.timeRemaining() < 3) return;
      const view = localViewport();
      if (!view || view.total <= view.rows) return;
      const cov = currentCache().liveCoverageAround(view);
      const { top, rows, total } = view;
      if (cov.end <= cov.start) {
        const state = term.currentRenderState();
        if (!state) return;
        captureLocal(view, top, state);
      } else {
        const target =
          cov.start > Math.max(0, top - 2 * rows)
            ? Math.max(0, cov.start - rows)
            : cov.end < Math.min(total, top + 3 * rows)
              ? Math.min(total - rows, cov.end)
              : top;
        if (target === top) return;
        term.readScrolled(target - top, (state, at) =>
          captureLocal(view, at, state),
        );
      }
      scheduleIdleLocalPrefetch(remaining - 1);
    };
    if (
      typeof window !== "undefined" &&
      typeof window.requestIdleCallback === "function"
    ) {
      idleLocalPrefetchHandle = {
        kind: "idle",
        id: window.requestIdleCallback(run),
      };
    } else {
      idleLocalPrefetchHandle = {
        kind: "timeout",
        id: globalThis.setTimeout(run, 6),
      };
    }
  };
  // At the live edge sample a short prefix, not an entire screen. Its
  // overlap also identifies a shift when bounded history has rolled over
  // and total/top no longer advance. Never infer a shift from repeated rows.
  const syncOutput = (
    state: RenderState,
    previous: TerminalHistoryViewport | undefined,
    current: TerminalHistoryViewport,
  ) => {
    const at = now();
    const growth = previous ? current.total - previous.total : 0;
    if (
      current.top + current.rows !== current.total ||
      reducedMotion?.matches ||
      term.predicting ||
      term.hasSelection() ||
      (previous &&
        (previous.cols !== current.cols ||
          previous.rows !== current.rows ||
          previous.top + previous.rows !== previous.total))
    ) {
      stopOutput();
      return;
    }
    if (at < quietUntil || growth > OutputGlide.maxRows || growth < 0) {
      quietUntil = at + 90;
      stopOutput();
      return;
    }
    const n = Math.min(current.rows, OutputGlide.maxRows + 3);
    const hashes = Array.from({ length: n }, (_, i) =>
      renderStateRowHash(state, i, current.cols),
    );
    // A shared first line (often blank) isn't enough to carry an edge
    // across a repaint. Permit edits at the live prompt below this prefix.
    const overlaps = (k: number) =>
      outputHead.length === n &&
      k < n &&
      hashes
        .slice(0, Math.min(3, n - k))
        .every((h, i) => h === outputHead[k + i]?.hash);
    let shift = growth;
    if (
      current.total > current.rows &&
      !shift &&
      outputHead.length === n &&
      hashes[0] !== outputHead[0]?.hash
    ) {
      for (let k = 1; k <= n - 3; k++) {
        if (hashes[0] !== hashes[1] && overlaps(k)) {
          // A repeated block has no unique origin. Don't animate it, or
          // leave part of the preceding screen floating over a replacement.
          if (shift) {
            shift = 0;
            break;
          }
          shift = k;
        }
      }
    }
    if (shift && overlaps(shift)) {
      if (!output.push(shift, at)) {
        quietUntil = at + 90;
        stopOutput();
        return;
      }
      outputRows = [...outputRows, ...outputHead.slice(0, shift)].slice(
        -OutputGlide.maxRows,
      );
      apply();
      start();
    } else if (shift || (outputRows.length && !overlaps(0))) stopOutput();
    outputHead = hashes.map((hash, i) => {
      const old = outputHead[i + shift];
      return old?.hash === hash
        ? old
        : captureRenderStateRow(state, i, hash, current.cols);
    });
  };

  // A page key is one semantic operation on the bridge. Observe the reply,
  // never synthesize wheel reports to approximate a program's PageUp/Down.
  const syncPage = (state: RenderState) => {
    const page = pendingPage!;
    const at = now();
    if (at > page.until || reducedMotion?.matches || term.hasSelection()) {
      pendingPage = null;
      return;
    }
    const view = page.history ? committedHistory : undefined;
    const { before, sign } = page;
    if (
      page.history &&
      (!view ||
        !eligible() ||
        view.rows !== before.rows.length ||
        view.cols !== before.rows[0]?.cols)
    )
      return snap();
    let shift: BandShift | null;
    if (view) {
      const current = snapshotRenderState(state, before.rows, view);
      shift = {
        regionTop: 0,
        regionBottom: view.rows - 1,
        shiftLines: -detectTerminalScrollShift(
          page.history,
          view,
          before.hashes,
          current.hashes,
        ),
      };
    } else if ("digest" in before) {
      const current = captureTui(state, before.rows);
      const measured = tuiShift(before, current, sign);
      if (measured) recorder.commit(paneKey(), before, current, measured);
      shift = measured;
    } else return snap();
    if (!shift || !shift.shiftLines) return;
    pendingPage = null;
    const { regionTop: top, shiftLines: lines } = shift;
    const end = shift.regionBottom + 1;
    if (Math.sign(lines) !== sign || Math.abs(lines) > end - top) return;
    const first = lines > 0 ? top : end + lines;
    pageGlide = {
      curve: new WheelMotion(lines, 0, at, 0),
      top,
      end,
      rows: before.rows.slice(first, first + Math.abs(lines)),
      tui: !view,
    };
    apply(lines);
    start();
  };

  const rendered = term.onSyncRender((state) => {
    if (options.disposed() || !term.drawing) return;
    if (term.options.theme !== theme || term.buffer.active.type !== screen) {
      snap();
      theme = term.options.theme;
      screen = term.buffer.active.type;
      clearRows();
      ready = false;
    }
    // Advance foreground mutation generation unconditionally (including
    // alternate-screen / mouse-reporting TUIs) so delayed passive background
    // refreshes can never overwrite live foreground state.
    if (state) {
      scrollCache.touchPane(paneKey());
    }
    if (pendingCommit || (localHistory() && localMoved()) || !ready) {
      const previous = committedHistory;
      const presented = !!pendingCommit;
      committedHistory = localHistory()
        ? localViewport()
        : pendingCommit
          ? pendingCommit.history
          : previous;
      pendingCommit = null;
      const current = committedHistory;
      if (localHistory()) {
        const back = !!current && current.top + current.rows < current.total;
        if (back !== scrolledBack) {
          scrolledBack = back;
          queueMicrotask(() => options.scrolledBack?.(back));
        }
      }
      // Seed the prefix on a full screen before it has scrollback so the
      // first new line also has a trailing row. Input still needs history.
      const main =
        !!state &&
        mainViewport(current, options.mouseReporting() === true, state);
      ready = main && current.total > current.rows;
      // A page strip belongs to one particular pair of viewports. Do not
      // composite it over a subsequent server scroll or screen replacement.
      if (
        pageGlide &&
        !pageGlide.tui &&
        (!ready ||
          current?.top !== previous?.top ||
          current?.total !== previous?.total ||
          current?.revision !== previous?.revision)
      )
        snap();
      if (follower && app !== appScreen()) snap();
      if (localModel && !localScreen()) snap();
      const cache = currentCache();
      if (ready && state && current && localModel) {
        localModel.sync({
          rows: current.rows,
          total: current.total,
          availableStart: 0,
          availableEnd: current.total,
        });
        apply();
      } else if (ready && state && current && follower && !app) {
        const snapshot = snapshotRenderState(state, committedRows, current);
        const shift = localHistory()
          ? scrolled
          : detectTerminalScrollShift(
              previous,
              current,
              committedHashes,
              snapshot.hashes,
            );
        if (shift && committedRows.length) {
          cache.recordShiftOverscan(shift, committedRows);
          const exiting =
            shift > 0
              ? committedRows.slice(-shift)
              : committedRows.slice(0, -shift);
          follower.redraw(shift, exiting, current.rows, now());
        }
        committedRows = snapshot.rows;
        committedHashes = snapshot.hashes;
        cache.captureViewport(current, committedRows);
        apply();
      } else {
        committedRows = [];
        if (!follower && !localModel && !pendingPage && !pageGlide) {
          if (!main || !state || !current) stopOutput();
          else if (presented || !outputHead.length)
            syncOutput(state, previous, current);
        }
        if (ready && state && current && localScreen()) {
          const passive = scrollCache.passiveRows(paneKey(), current.cols);
          if (passive && cache.cachedAbsoluteCount === 0) {
            const snapshot = snapshotRenderState(state, [], current);
            cache.captureViewport(current, snapshot.rows);
            cache.ingestHistoryRows(passive, current, snapshot.rows, {
              requireAlignment: true,
            });
          }
          // Repeated parser commits (typing, token streaming) must not
          // materialize two screens of WASM history for each revision.
          if (!previous && now() >= quietUntil && !outputRows.length)
            scheduleIdleLocalPrefetch();
        }
      }
      scrolled = 0;
    }
    if (pendingPage && state) syncPage(state);
    else if (app && follower && state) syncApp(state);
    else if (
      state &&
      !follower &&
      !pageGlide &&
      appScreen() &&
      (screen === "alternate" || options.mouseReporting())
    ) {
      const prior = recorder.screen;
      recorder.record(paneKey(), state);
      if (
        refreshWarm ||
        !prior ||
        !recorder.screen ||
        prior.rows.some((r, i) => r.key !== recorder.screen?.rows[i]?.key)
      )
        checkWarm();
    }
  });

  const start = () => {
    cancelLateRedrawTimer();
    if (scheduled) return;
    scheduled = true;
    term.requestFrame();
  };
  const tick = (at: number) => {
    scheduled = false;
    if (pageGlide) {
      if (
        options.disposed() ||
        term.hasSelection() ||
        reducedMotion?.matches ||
        pageGlide.tui !== appScreen()
      )
        return snap();
      apply(pageGlide.curve.position(at));
      if (layer.active) start();
      else pageGlide = null;
      return;
    }
    if (outputRows.length && !localModel && !follower) {
      if (
        options.disposed() ||
        !eligible() ||
        term.predicting ||
        term.hasSelection() ||
        reducedMotion?.matches
      )
        return stopOutput();
      apply(output.offset(at));
      if (layer.active) start();
      else outputRows = [];
      return;
    }
    if (localModel) {
      if (
        options.disposed() ||
        !terminalId ||
        terminalId !== refs.desiredTerminal.current ||
        !localScreen() ||
        !eligible() ||
        !committedHistory
      )
        return snap();
      // Keep the background-refresh busy lease alive for the full duration of
      // an active scroll or fling so refreshes never run mid-glide.
      scrollCache.markUserBusy();
      if (trackpad && at - lastPrecision >= TRACKPAD_END_MS) {
        trackpad = false;
        localModel.release(0, at);
      }
      // Output can move the live edge between a stepped return to bottom
      // and its final frame. Never scroll back to the obsolete destination.
      if (pendingCommit && localModel.steppedTop === localModel.maxTop) {
        const view = term.scrollPosition();
        if (view && view.total - view.rows > localModel.maxTop) {
          snap();
          if (view.top + view.rows < view.total) term.scrollToBottom();
          return;
        }
      }
      const s = localModel.frame(at);
      commitLocal(s.shownTop, localModel.steppedTop);
      // A stationary finger owns this fractional position; the next move
      // or release, not a perpetual display tick, restarts the clock.
      if (carry) return;
      if (s.active || scrolled) start();
      else snap();
      return;
    }
    const f = follower;
    if (
      !f ||
      options.disposed() ||
      !terminalId ||
      terminalId !== refs.desiredTerminal.current ||
      app !== appScreen() ||
      (!app && !eligible()) ||
      (!localScreen() &&
        store.terminalScrollReason(terminalId, options.mouseReporting()))
    )
      return snap();
    if (warm && !canWarm()) return snap();
    // An up gesture arriving during the resize primer must also let Ink
    // settle the live origin before issuing its first wheel.
    if (at < probeAt) return start();
    if (app && !solo()) f.disableReadAhead();
    // Control may arrive after the first detent on a freshly attached pane.
    else if (app && previousScreen?.claude) f.enableReadAhead();
    if (!warm) scrollCache.markUserBusy();
    if (trackpad && at - lastPrecision >= TRACKPAD_END_MS) {
      trackpad = false;
      f.release(0, at);
    }
    const before = f.shown;
    const sample = at >= nextLinkSample;
    if (sample) nextLinkSample = at + 500;
    const lines = f.frame(at, sample ? link() : undefined);
    if (!app && committedHistory) {
      const { top, total, rows } = committedHistory;
      const travel = f.wanted - f.drawn;
      if (
        !scrolled &&
        ((top === 0 && travel > 0) || (top + rows === total && travel < 0))
      )
        return snap();
    }
    if (lines) {
      if (!app && lines > 0) schedulePrefetch(true);
      sendWheels(lines);
    }
    if (warm && !f.active) {
      if (f.drawn || !previousScreen) return snap();
      // The final wheel and the removal of the sticky question/label
      // can arrive in separate frames. Keep the original pixels until both
      // have landed; don't save a strip anchored on transient chrome.
      if (previousScreen.label !== -1) {
        warm.returnedAt ??= at;
        if (
          at - warm.returnedAt <
          Math.max(400, Math.min(3000, f.estimatedRttMs * 1.5))
        )
          return start();
        return snap();
      }
      if (warm.strip.some((r, i) => r.key !== previousScreen!.text[i]))
        return snap();
      warm = null;
      step = f.rowsPerWheel;
      return snap();
    }
    if (f.active) {
      apply();
      if (!carry || f.inFlight || f.shown !== before) start();
    } else if (app && f.acceptsRedraw(at)) {
      // Keep the follower quietly observing late post-timeout redraws without
      // scheduling rAF ticks so a transient latency spike can clear `end` and
      // adapt RTT as soon as the delayed reply arrives, then detach cleanly as
      // soon as the late-response window expires.
      step = f.rowsPerWheel;
      end = f.end;
      endAt = f.endAt;
      remember();
      layer.hide();
      scheduleLateRedrawCleanup(at);
    } else {
      if (app) step = f.rowsPerWheel;
      snap();
    }
  };
  const beforeRender = term.onBeforeRender((at) => {
    if (scheduled) tick(options.now?.() ?? at);
  });

  const rowHeight = () => cellHeight() * followScale();
  const beginLocal = (at: number, dragging = false) => {
    if (localModel) return localModel;
    options.onScrollStart?.();
    if (pendingPage || pageGlide) snap();
    stopOutput();
    cancelIdleLocalPrefetch();
    terminalId = refs.desiredTerminal.current;
    app = false;
    const grid = term.deviceGrid();
    const view = localViewport() ?? committedHistory;
    if (view) committedHistory = view;
    const activeView = committedHistory ?? {
      revision: localRevision,
      top: 0,
      total: term.rows,
      rows: term.rows,
      cols: term.cols,
    };
    localModel = new LocalScrollModel({
      rows: activeView.rows,
      total: activeView.total,
      top: activeView.top,
      rowHeight: rowHeight(),
      scale: grid?.dpr ?? 1,
      now: at,
      availableStart: 0,
      availableEnd: activeView.total,
      dragging,
    });
    return localModel;
  };
  const begin = (at: number, idle?: TuiScreen) => {
    cancelWarmTimer();
    if (pendingPage || pageGlide) snap();
    stopOutput();
    if (follower) {
      if (
        terminalId === refs.desiredTerminal.current &&
        app === appScreen() &&
        (warm || follower.active || follower.acceptsRedraw(at))
      ) {
        cancelLateRedrawTimer();
        if (warm) {
          warm = null;
          options.onScrollStart?.();
        }
        return follower;
      }
      snap();
    }
    cancelLateRedrawTimer();
    cancelIdleLocalPrefetch();
    if (!idle) options.onScrollStart?.();
    gestureKey = paneKey();
    scrollCache.bumpMutation(gestureKey);
    terminalId = refs.desiredTerminal.current;
    app = appScreen();
    const grid = term.deviceGrid();
    const state = term.drawing ? term.currentRenderState() : null;
    if (app) {
      previousScreen =
        idle ?? (state ? captureTui(state, recorder.screen?.rows) : null);
      recorder.screen = null;
      // A recognized prompt gives us the bottom edge even before the
      // first reply. The first measured shift supplies the exact bounds.
      if (state && previousScreen) {
        const box = detectPromptBox(
          previousScreen.rows.map((row) => row.key),
          {
            cols: state.cols,
            cursorRow: state.cursor?.row ?? -1,
            cursorCol: state.cursor?.col ?? -1,
          },
        );
        if (previousScreen.band) band = previousScreen.band;
        else if (box && box.top > 0)
          band = { regionTop: 0, regionBottom: box.top - 1 };
      }
    } else if (state && committedHistory && eligible()) {
      const snapshot = snapshotRenderState(state, [], committedHistory);
      committedRows = snapshot.rows;
      committedHashes = snapshot.hashes;
      scrollCache.bumpMutation(paneKey());
      currentCache().captureViewport(committedHistory, committedRows);
      if (!localHistory()) schedulePrefetch(false);
    }
    let around: {
      above: CachedRow[];
      below: CachedRow[];
      gainVerified?: boolean;
    } | null = null;
    if (app && previousScreen) {
      around = recall(previousScreen);
      if (!around) step = 1;
    } else if (!app && committedHistory) {
      // Seed remote-history followers with already-cached scrollback rows so
      // prefetched history serves the scroll immediately without blank frames.
      const cache = currentCache();
      const { rows, cols } = committedHistory;
      const above: CachedRow[] = [];
      for (let i = 1; i <= rows * 3; i++) {
        const row = cache.getRow(-i, committedHistory, rows, cols);
        if (!row) break;
        above.unshift(row);
      }
      const below: CachedRow[] = [];
      for (let i = 0; i < rows * 3; i++) {
        const row = cache.getRow(rows + i, committedHistory, rows, cols);
        if (!row) break;
        below.push(row);
      }
      if (above.length || below.length) around = { above, below };
    }
    const effectiveEnd =
      !app || (end < 0 ? around?.below : around?.above)?.length ? 0 : end;
    const readAhead =
      app && !!solo() && (!previousScreen?.grok || !!previousScreen.band);
    follower = new ScrollFollower({
      ...around,
      // hc's fullscreen Claude scrolls one row per SGR report. Prewarm
      // still probes one, but a gesture can take over before its reply.
      gainVerified:
        around?.gainVerified || (!!previousScreen?.claude && step === 1),
      keep: app ? SEEN_ROWS : 0,
      readAhead,
      coldWheelLimit: readAhead && previousScreen?.grok ? 1 : undefined,
      now: at,
      // Use true band height (not regionBottom + 1) when regionTop > 0.
      height: band ? band.regionBottom - band.regionTop + 1 : term.rows,
      rowHeight: rowHeight(),
      scale: grid?.dpr ?? 1,
      roundTripMs: link(),
      rowsPerWheel: app ? step : 1,
      // Rows known past an end mean that the text has grown there.
      end: effectiveEnd,
      endAt: effectiveEnd ? endAt : null,
    });
    return follower;
  };

  const cancelWarm = () => {
    cancelWarmTimer();
    if (warm) snap();
  };
  const checkWarm = () => {
    cancelWarmTimer();
    if (warm) {
      if (!canWarm()) snap();
      return;
    }
    if (follower || !recorder.screen || !canWarm()) return;
    warmTimer = globalThis.setTimeout(
      () => {
        warmTimer = null;
        const origin = recorder.screen;
        if (!origin || follower || !canWarm() || !term.deviceGrid()) return;
        if (scrollCache.isUserBusy()) return checkWarm();
        // A mode-only write can leave a pending commit without changing any
        // pixels. Ask for one synchronized capture before deciding to probe.
        if (pendingCommit || term.undrawn) {
          refreshWarm = true;
          term.requestRender();
          return;
        }
        const area = coldClaudeBand(origin);
        if (!area) return;
        const key = paneKey();
        const anchor =
          key +
          ":" +
          origin.digest.hashes.slice(0, area.regionBottom + 1).join(",");
        if (attempted === anchor) return;
        const cached = scrollCache.tuiStore.restore(
          key,
          origin.digest,
          term.cols,
          term.rows,
          Date.now(),
        );
        if (cached?.above.length || (cached && cached.end > 0)) return;
        const bounds = term.screenBounds();
        if (!bounds.width || !bounds.height) return;
        attempted = anchor;
        aim({
          x: bounds.left + bounds.width / 2,
          y: bounds.top + bounds.height / 3,
        });
        const f = begin(now(), origin);
        if (!f.prewarm()) return snap();
        // After resizing a populated 200-row pane to 37 rows Claude can still
        // use the old scroll origin for the FIRST up event (a 177-row jump).
        // One down at a verified live bottom re-anchors it. Let Ink commit
        // that no-op before the single effective upward calibration step.
        warm = {
          strip: origin.rows.slice(0, area.regionBottom + 1),
          origin,
        };
        probeAt = now() + Math.max(80, Math.min(500, (link() ?? 60) * 0.4));
        apply();
        sendWheels(-1);
        start();
      },
      Math.max(220, Math.min(1200, link() ?? 60)),
    );
  };

  const stepLocal = (model: LocalScrollModel, lines: number, at: number) => {
    if (reducedMotion?.matches) model.jumpTo(Math.round(model.wanted - lines));
    else model.nudge(lines, at);
  };
  const smooth = {
    layer,
    cancelWarm,
    checkWarm,
    get enabled() {
      return eligible();
    },
    get local() {
      return localScreen();
    },
    get offsetPx() {
      return app || pageGlide?.tui ? 0 : offset() * cellHeight();
    },
    get tuiActive() {
      return !!(app || pageGlide?.tui) && layer.active;
    },
    get tuiOffsetPx() {
      return app || pageGlide?.tui ? offset() * cellHeight() : 0;
    },
    get busy() {
      return !!localModel?.active || !!follower?.active || scheduled;
    },
    touch(at: number) {
      cancelWarm();
      if (pendingPage || pageGlide) snap();
      stopOutput();
      cancelIdleLocalPrefetch();
      scrollCache.markUserBusy();
      trackpad = false;
      carry = new FlickCarry(rowHeight());
      carry.catchFlick(localModel?.velocity ?? follower?.velocity ?? 0, at);
      if (localModel) {
        localModel.touch(at);
      } else if (follower) {
        follower.touch(at);
      }
    },
    drag(pixels: number, position: typeof point, at: number) {
      if (!pixels || (localScreen() && !eligible())) return;
      cancelIdleLocalPrefetch();
      scrollCache.markUserBusy();
      aim(position);
      carry?.move(at);
      if (localScreen()) {
        beginLocal(at, true).drag(pixels / rowHeight(), at);
      } else {
        begin(at).drag(pixels / rowHeight(), at);
      }
      start();
    },
    release(speed: number, at: number) {
      const flick = carry;
      carry = undefined;
      if (!localModel && !follower) return;
      scrollCache.markUserBusy();
      const velocity = (speed * 1000) / rowHeight();
      const carried = reducedMotion?.matches
        ? 0
        : (flick?.release(velocity) ?? velocity);
      if (localModel) localModel.release(carried, at);
      else follower?.release(carried, at);
      start();
    },
    wheel(
      deltaY: number,
      deltaMode: number,
      position: typeof point,
      hints?: WheelHints,
    ) {
      if (localScreen() && !eligible()) return;
      cancelIdleLocalPrefetch();
      scrollCache.markUserBusy();
      aim(position);
      const at = now();
      const burst = at - lastNotch <= NOTCH_BURST_MS;
      const { lines: raw, precision } = wheelDeltaToLines(
        deltaY,
        deltaMode,
        cellHeight(),
        term.rows,
        at - lastPrecision <= PRECISION_STICKY_MS,
        burst,
        followScale(),
        {
          dpr: term.deviceGrid()?.dpr,
          deltaX: hints?.deltaX,
          wheelDeltaY: hints?.wheelDeltaY,
        },
      );
      let lines = raw;
      if (!lines) return;
      if (lines < 0 && warm) return cancelWarm();
      carry = undefined;
      if (precision) {
        lastPrecision = at;
        lastNotch = -Infinity;
      } else {
        // High-resolution detents can be fractions of a row. Keep their
        // sum accurate instead of rounding each 1/8 click independently.
        const sign = Math.sign(lines);
        const travel =
          Math.abs(lines) + (burst && notchSign === sign ? notchRemainder : 0);
        lines = sign * Math.round(travel);
        notchRemainder = travel - Math.abs(lines);
        notchSign = sign;
        lastPrecision = -Infinity;
        lastNotch = at;
        if (!lines) return;
      }
      if (localScreen()) {
        const m = beginLocal(at, precision);
        if (precision) {
          if (!trackpad) m.touch(at);
          m.drag(lines, at);
        } else stepLocal(m, lines, at);
      } else {
        const f = begin(at);
        // A downward nudge at the live bottom cannot be answered. Don't
        // leave a phantom flight (or turn off the next upward refill).
        if (
          lines < 0 &&
          previousScreen?.claude &&
          previousScreen.label < 0 &&
          !f.inFlight &&
          !f.offset &&
          !f.below.length
        )
          return snap();
        if (precision) {
          if (!trackpad) f.touch(at);
          f.drag(lines, at);
        } else f.nudge(lines, at);
      }
      trackpad = precision;
      start();
    },
    page(lines: number) {
      carry = undefined;
      cancelIdleLocalPrefetch();
      scrollCache.markUserBusy();
      const at = now();
      if (!localScreen()) {
        const id = refs.desiredTerminal.current;
        if (
          !id ||
          reducedMotion?.matches ||
          !term.drawing ||
          term.hasSelection() ||
          store.terminalScrollReason(id, options.mouseReporting())
        )
          return false;
        const state = term.currentRenderState();
        if (!state) return false;
        options.onScrollStart?.();
        snap();
        const history = eligible() ? committedHistory : undefined;
        pendingPage = {
          before: history
            ? snapshotRenderState(state, [], history)
            : captureTui(state, recorder.screen?.rows),
          history,
          sign: -Math.sign(lines),
          until: at + Math.max(800, 3 * (link() ?? 60)),
        };
        const direction = lines > 0 ? "up" : "down";
        const page = terminalPageScroll(direction, term.rows);
        void client
          .call("terminal.scroll", {
            terminal_id: id,
            direction,
            lines: Math.abs(lines),
            source: Math.abs(lines) === page.lines ? "page-key" : "history",
          })
          .catch(() => {});
      } else if (eligible()) {
        trackpad = false;
        stepLocal(beginLocal(at), lines, at);
        start();
      }
      return true;
    },
    jump(bottom: boolean) {
      if (!localScreen() || !eligible()) return false;
      const position = term.scrollPosition();
      if (!position) return false;
      const distance =
        position.top - (bottom ? position.total - position.rows : 0);
      // Reverse an in-flight detent from its shown position, not its committed
      // row. Key repeats and IME events must not restart the return spring.
      if (
        bottom &&
        localModel &&
        Math.abs(distance) <= position.rows * 3 &&
        localModel.maxTop === position.total - position.rows
      ) {
        if (localModel.steppedTop !== localModel.maxTop)
          smooth.page(-localModel.maxTop);
        return true;
      }
      snap();
      if (Math.abs(distance) <= position.rows * 3) smooth.page(distance);
      else if (bottom) term.scrollToBottom();
      else term.scrollToTop();
      return true;
    },
    presented(frame: TerminalPresentationFrame) {
      cancelIdleLocalPrefetch();
      // Full snapshots include an erase as framing. Only an incremental
      // erase/reset is an explicit break in the terminal's history.
      if (frame.incremental) {
        const text = clearTail + frame.text;
        clearTail = /\x1b(?:\[\??[23]?)?$/.exec(text)?.[0] ?? "";
        if (/\x1b(?:\[\??[23]J|c)/.test(text)) {
          snap();
          clearRows();
        }
      } else clearTail = "";
      scrollCache.bumpMutation(paneKey());
      if (localHistory()) localRevision = nextGlobalLocalRevision++;
      pendingCommit = { history: frame.history };
      const previous = committedHistory;
      const next = frame.history;
      if (
        (follower && !app) ||
        localModel ||
        (!localHistory() &&
          (previous?.top !== next?.top ||
            previous?.total !== next?.total ||
            previous?.revision !== next?.revision))
      )
        term.requestRender();
    },
    snap(clientY?: number) {
      // Pointer hit testing needs the nearest *visible* row, not the
      // destination precommitted for a wheel detent. Never restore an
      // old origin across a pane switch or a pending viewport update.
      if (
        localModel &&
        edge.length &&
        committedHistory &&
        localScreen() &&
        terminalId === refs.desiredTerminal.current &&
        !pendingCommit &&
        !localMoved()
      ) {
        let move = Math.round(localModel.shown) - committedHistory.top;
        if (clientY !== undefined && layer.active) {
          // At a fractional origin the two halves of a cell can belong
          // to different lines. Keep the line under the pointer in place.
          const bounds = term.screenBounds();
          if (bounds.height > 0) {
            const row = ((clientY - bounds.top) * term.rows) / bounds.height;
            move = Math.floor(row - layer.offsetRows) - Math.floor(row);
          }
        }
        if (move) {
          term.scrollLines(move);
          // A press can read link and wide-cell data before the next draw.
          term.currentRenderState();
        }
      }
      snap();
    },
    follow(animate = false) {
      if (animate && smooth.jump(true)) return;
      snap();
      const position = localScreen() ? term.scrollPosition() : null;
      if (!position || position.top + position.rows >= position.total) return;
      term.scrollToBottom();
    },
    reset() {
      // Save the active pane's transcript to the connection-scoped cross-pane
      // cache before resetting per-view state so returning is instant.
      cancelIdleLocalPrefetch();
      snap();
      recorder.screen = null;
      attempted = "";
      if (claimedCacheKey)
        scrollCache.scrollback(claimedCacheKey).demoteLiveRows();
      claimedCacheKey = "";
      localRevision = nextGlobalLocalRevision++;
      end = 0;
      endAt = null;
      quietUntil = 0;
      clearTail = "";
      pendingCommit = null;
      scrolled = 0;
      ready = false;
      step = 1;
      wheelSign = 0;
      wheelAt = -Infinity;
      lastPrecision = lastNotch = -Infinity;
      committedHistory = undefined;
      committedRows = [];
      committedHashes = new Uint32Array(0);
      layer.invalidate();
      prefetchKey = "";
      prefetchEpoch++;
      prefetchAt = Number.NEGATIVE_INFINITY;
    },
    dispose() {
      cancelIdleLocalPrefetch();
      beforeRender.dispose();
      rendered.dispose();
      snap();
      if (claimedCacheKey)
        scrollCache.scrollback(claimedCacheKey).demoteLiveRows();
      claimedCacheKey = "";
      if (prefetchTimer !== null) window.clearTimeout(prefetchTimer);
      prefetchEpoch++;
      layer.invalidate();
    },
  };
  return smooth;
}

export type TerminalSmoothScroll = ReturnType<
  typeof createTerminalSmoothScroll
>;

export function useTerminalRefs(
  initial: Parameters<typeof createTerminalRefs>[0],
): TerminalRefs {
  const refs = useRef<TerminalRefs>(null);
  refs.current ??= createTerminalRefs(initial);
  return refs.current;
}

/** Coarse pointers keep terminal input (and the keyboard) off until opened. */
export function useTerminalInput(refs: TerminalRefs) {
  const [inputActive, setInputActive] = useState(false);
  const closeTerminalInput = useCallback(
    (blurInput = true) => {
      refs.inputActive.current = false;
      refs.inputSession.current++;
      setInputActive(false);
      const term = refs.term.current;
      if (!term) return;
      setTerminalStdinDisabled(
        term,
        shouldAvoidVirtualKeyboard() ||
          refs.composerOpen.current ||
          refs.viewOnly.current ||
          refs.touchSelection.current?.active === true,
      );
      if (blurInput) term.blur();
    },
    [refs],
  );
  const openTerminalInput = useCallback(
    (term: TerminalEngine, disableStdin: boolean) => {
      refs.inputActive.current = true;
      setInputActive(true);
      setTerminalStdinDisabled(term, disableStdin);
    },
    [refs],
  );
  return { inputActive, closeTerminalInput, openTerminalInput };
}

export type TerminalTouchLinkState = TerminalTouchLink & {
  current: () => boolean;
};

/** React state setters a session reports into (all stable). */
export type TerminalViewSetters = {
  setTermInstance: (term: TerminalEngine | null) => void;
  setFollowing: (following: boolean) => void;
  setFileLinkMenu: (menu: TerminalFileLinkMenuState | null) => void;
  setTouchLink: (link: TerminalTouchLinkState | null) => void;
  setTouchHandles: (handles: TerminalTouchSelection["handles"]) => void;
  setTerminalLoading: (loading: boolean) => void;
  setTerminalAttachError: (error: string) => void;
  retryAttach: () => void;
  setPasteLoading: (loading: boolean) => void;
  setUploadError: (message: string) => void;
  /** Shows the pinch zoom percentage (and its reset control), or hides it. */
  setZoomBadge: (percent: number | null) => void;
  /** The local scrollback shows older lines than the live screen, or not. */
  setScrolledBack: (back: boolean) => void;
};

/** What the hosting view hands its terminal session. */
export type TerminalSessionBindings = TerminalViewInputs & {
  /** Fits the terminal to its container; null while the container is hidden. */
  fitVisibleTerminal: (forAttach?: boolean) => TerminalSize | null;
  focusTerminalSoon: () => void;
  resolveFilePaths: (paths: string[]) => Promise<Map<string, string>>;
  scrollPage: (direction: "up" | "down", amount?: "full" | "half") => void;
};
export type TerminalViewInputs = {
  client: ConnectionClient;
  identity: TerminalConnectionIdentity;
  refs: TerminalRefs;
  ui: TerminalViewSetters;
  /** Applies (and consumes) latched mobile modifiers to outgoing input. */
  applyModifiers: (data: string) => TerminalModifiedInput;
  /** Applies (and consumes) latched mobile modifiers to a hardware key. */
  applyKeyModifiers: (key: TerminalKey) => TerminalKey;
  assertInputAllowed: () => void;
  /** The user sent input: this page now controls the pane. */
  takeControlOnInput: () => void;
  closeTerminalInput: (blurInput?: boolean) => void;
  openTerminalInput: (term: TerminalEngine, disableStdin: boolean) => void;
  container: HTMLDivElement | null;
};

/** One terminal and the state its input, stream and gesture handlers share. */
export type TerminalSession = ReturnType<typeof openTerminalSession>;

/**
 * Both presence events and frames can hand the display to a different
 * device. Reconcile them in one place, before presenting the next frame.
 */
export function syncTerminalDisplay(
  { refs, ui, fitVisibleTerminal }: TerminalSessionBindings,
  frame?: { follow?: boolean; width: number; height: number },
) {
  if (frame) {
    refs.bridgeFollow.current = frame.follow === true;
    refs.sharedGrid.current =
      frame.width > 0 && frame.height > 0
        ? { cols: frame.width, rows: frame.height }
        : null;
  }
  const follow =
    !refs.mayResize.current ||
    (refs.bridgeFollow.current && !refs.ownsDisplay.current);
  const changed = refs.followShared.current !== follow;
  const term = refs.term.current;
  if (changed) {
    refs.followShared.current = follow;
    ui.setFollowing(follow);
    if (follow) refs.resizeSync.current?.reset();
    if (!follow) {
      // Keep the attach grid synced even if the owner event arrived
      // before the first frame. Entering follow already reset older sizes.
      const size = fitVisibleTerminal();
      if (size) refs.resizeSync.current?.sendNow(size);
      return;
    }
  }
  if (!follow || !term) return;
  if (
    frame &&
    frame.width > 0 &&
    frame.height > 0 &&
    (changed || frame.width !== term.cols || frame.height !== term.rows)
  ) {
    term.resize(frame.width, frame.height);
    fitVisibleTerminal();
  } else if (changed || !frame) {
    // Freeze this grid even when the first shared frame has identical
    // dimensions. A late font load must not fit it to our own viewport.
    // The new controller's frame may have come before the event that ended
    // our control, and no other follows on a quiet terminal: use its grid.
    const grid = changed ? refs.sharedGrid.current : null;
    term.resize(grid?.cols ?? term.cols, grid?.rows ?? term.rows);
    fitVisibleTerminal();
  }
}

/** Creates the terminal and streams the pane's frames into it. */
export function openTerminalSession(bindings: TerminalSessionBindings) {
  // The session and its installers destructure in one shared order.
  const { client, refs, ui } = bindings;
  const container = bindings.container as HTMLDivElement;
  const term = new TerminalEngine(container, {
    disableStdin:
      refs.composerOpen.current ||
      refs.viewOnly.current ||
      shouldAvoidVirtualKeyboard(),
    fontPreset: normalizeTerminalFontFamily(refs.fontFamily.current),
    ...terminalDensity(refs.uiScale.current),
    theme: refs.terminalTheme.current,
    scrollback: client.supports?.("terminal_local_history")
      ? terminalLocalHistory().scrollback
      : 0,
  });
  const { desiredTerminal } = refs;
  const { closeTerminalInput, fitVisibleTerminal } = bindings;
  const { attachedTerminal, attachWatchdog, attachingTerminal } = refs;
  const { attachTimeouts, attachEvictions } = refs;
  const abort = new AbortController();
  let leaseDisposed = false;
  const linkState = () => {
    const presentation = refs.presentation.current;
    if (
      session.disposed ||
      !client.isCurrent() ||
      !refs.linkReady.current ||
      !desiredTerminal.current ||
      presentation?.linkWritePending ||
      (!session.latestLinkFrame &&
        session.latestEndpointFrame &&
        !presentation?.shows(session.latestEndpointFrame)) ||
      (session.latestLinkFrame &&
        presentation?.displayedFrame?.linkFrame !== session.latestLinkFrame)
    )
      return null;
    return `${refs.linkRevision.current}:${desiredTerminal.current}:${term.cols}:${term.rows}:${term.buffer.active.viewportY}`;
  };
  let filePointerStart: { x: number; y: number; dragged: boolean } | null =
    null;
  container.addEventListener(
    "pointerdown",
    (event) => {
      filePointerStart =
        event.button === 0
          ? { x: event.clientX, y: event.clientY, dragged: false }
          : null;
    },
    { capture: true, signal: abort.signal },
  );
  container.addEventListener(
    "pointermove",
    (event) => {
      if (
        filePointerStart &&
        event.buttons === 1 &&
        Math.hypot(
          event.clientX - filePointerStart.x,
          event.clientY - filePointerStart.y,
        ) > 4
      )
        filePointerStart.dragged = true;
    },
    { capture: true, signal: abort.signal },
  );
  const openFileInInspector = (
    path: string,
    event: MouseEvent,
    line?: number,
    location?: import("../../../../shared/sourceLocation").SourceLocation,
  ) => {
    // Mouse-reporting apps own their selection, so hasSelection alone cannot
    // distinguish a click from a drag ending inside the same link.
    if (
      !filePointerStart ||
      filePointerStart.dragged ||
      Math.hypot(
        event.clientX - filePointerStart.x,
        event.clientY - filePointerStart.y,
      ) > 4
    )
      return;
    const workspaceId = refs.workspaceId.current;
    if (workspaceId && client.isCurrent() && !session.disposed)
      refs.onOpenWorkspaceFile.current?.({
        connectionId: bindings.identity.connectionId,
        connectionGeneration: bindings.identity.generation,
        paneId: refs.paneId.current ?? undefined,
        path,
        line,
        col: location?.col,
        end_line: location?.end_line,
        end_col: location?.end_col,
        workspaceId,
      });
  };
  // OSC 8 hyperlinks: local files open on a plain click, web links with the
  // link modifier; both only while the link's frame is still displayed.
  term.linkHandler = (uri, event) => {
    const path = terminalFileTarget(uri);
    if (
      (!path && !terminalLinkModifierMatches(event)) ||
      event.shiftKey ||
      event.altKey ||
      !linkState()
    )
      return;
    if (path) {
      if (!term.hasSelection())
        openFileInInspector(path.path, event, path.line, path);
      return;
    }
    // The whole URI is the target: cutting it at prose punctuation, as for
    // a URL found in text, opened a different address.
    const url = terminalHyperlinkUrl(uri);
    if (url) {
      term.clearSelection();
      window.open(url, "_blank", "noopener,noreferrer");
    }
  };
  // Full refreshes only clear hover decorations of links that went stale.
  // Without a hover pointer there are none.
  const pointerHovers = window.matchMedia("(any-hover: hover)").matches;
  const retireTouchLink = () => {
    refs.touchLinkIntent.current++;
    ui.setTouchLink(null);
  };
  const invalidateLinks = (scrolling = false) => {
    retireTouchLink();
    refs.linkRevision.current++;
    if (!pointerHovers) return;
    if (scrolling) term.invalidateLinks();
    else term.refresh();
  };
  // Check both on receipt and after asynchronous Markdown rendering. A
  // delayed OSC 52 must not win over a more recent local clipboard write.
  const canWriteClipboard = (): boolean =>
    !session.disposed &&
    client.isCurrent() &&
    !term.hasSelection() &&
    performance.now() >= refs.localCopyUntil.current;
  const clipboardProvider = createTerminalClipboardProvider({
    canWrite: canWriteClipboard,
    format: async (text) => ({
      ...(await terminalMarkdownContent(text, terminalClipboardRoot(refs))),
      // Unsolicited OSC 52 may carry shell commands or source code. Preserve
      // its plain payload; only known agent drags replace Markdown with prose.
      text,
    }),
    onWriteStart() {
      if (session.disposed || !client.isCurrent()) return;
      if (store.get().notice?.actionClipboardText !== undefined) {
        store.clearNotice();
      }
    },
    onWriteError(error, text) {
      if (session.disposed || !client.isCurrent()) return;
      store.notify({
        kind: "error",
        message: t("Browser blocked terminal copy"),
        detail: text
          ? t("{error}. Use Copy to approve this clipboard write.", {
              error: error.message,
            })
          : error.message,
        ...(text ? { actionLabel: t("Copy"), actionClipboardText: text } : {}),
        autoDismissMs: 60_000,
      });
    },
  });
  // Startup warmups elsewhere wait for the engine and the first frame, so
  // neither shares the link with them.
  let firstFrame: () => void = () => {};
  const framed = new Promise<void>((resolve) => (firstFrame = resolve));
  void Promise.all([term.ready, framed]).then(noteTerminalOutput, () => {});
  const applePlatform = isApplePlatform();
  refs.term.current = term;
  ui.setTermInstance(term);
  const linkProvider = registerTerminalLinkProvider(
    term,
    openFileInInspector,
    bindings.resolveFilePaths,
    () => refs.presentation.current?.displayedFrame != null,
    {
      state: linkState,
      scope: () =>
        client.isCurrent() && !session.disposed
          ? `${desiredTerminal.current}:${refs.workspaceId.current}`
          : null,
      // The frame the lookup read its rows from. The bridge keeps a few
      // recent frames, so a pane repainting elsewhere does not void it.
      frame: () => refs.presentation.current?.displayedFrame?.linkFrame,
      resolve: async (row, col, touch, frame) => {
        const terminalId = desiredTerminal.current;
        if (
          typeof frame !== "string" ||
          !terminalId ||
          session.disposed ||
          !client.isCurrent() ||
          (touch && !linkState()) ||
          (!touch &&
            !store
              .get()
              .endpointAvailability[terminalId]?.methods.includes(
                "pane.link.resolve",
              ))
        )
          return null;
        return client.call("terminal.link.resolve", {
          terminal_id: terminalId,
          frame,
          row,
          col,
        }) as Promise<TerminalResolvedLink>;
      },
    },
  );
  const acceptsEndpointInput = (): boolean =>
    !session.disposed &&
    client.isCurrent() &&
    !refs.composerOpen.current &&
    !refs.touchSelection.current?.active &&
    desiredTerminal.current === refs.paneTerminalId.current &&
    store.get().status === "connected" &&
    !store.get().connectionPaused;

  const graphics = attachTerminalGraphics(term);
  const presentation: TerminalEndpointPresentation =
    new TerminalEndpointPresentation(
      () => term.hasSelection() || history.active,
      (text, parsed, linksChanged, startupSnapshot) =>
        term.write(
          text,
          () => {
            parsed();
            if (!session.disposed && linksChanged && pointerHovers)
              term.refresh();
          },
          startupSnapshot,
        ),
      () => ({ cols: term.cols, rows: term.rows }),
      {
        accepts: (frame) => history.accepts(frame),
        presented: (frame) => {
          screenCache.presented();
          history.presented(frame);
          graphics.update(frame.graphics);
          smoothScroll.presented(frame);
          session.echoAcks.presented(frame);
        },
        reset: () => {
          session.echo.reset();
          history.reset();
          graphics.update();
          smoothScroll.reset();
        },
      },
      (paint) => requestAnimationFrame(paint),
      () => {
        const terminalId = desiredTerminal.current;
        if (
          !terminalId ||
          session.disposed ||
          !client.isCurrent() ||
          (attachedTerminal.current !== terminalId &&
            attachingTerminal.current !== terminalId)
        )
          return;
        const stream = frameStream(terminalId);
        stream.binaryDecoder.markLost();
        refs.resumeFrame.current = null;
        requestTerminalResync(client, terminalId);
        stream.resync.arm();
      },
    );
  // Use the unguarded connection client for connection-scoped caches so
  // unmounting the first pane never retains its DOM container via pane guards.
  const baseConnectionClient = bridge.connection(
    client.connectionId,
    client.serverRuntimeGeneration,
  );
  let composing = false;
  const pointers = new Set<number>();
  const smoothScroll = createTerminalSmoothScroll({
    term,
    client,
    cacheClient: baseConnectionClient,
    refs,
    graphics: () => graphics.canvas,
    mouseReporting: () => presentation.mouseReporting,
    disposed: () => session.disposed,
    acceptsInput: () =>
      session.acceptsInput() && !history.active && container.isConnected,
    interacting: () => composing || pointers.size > 0,
    localHistory: () => client.supports?.("terminal_local_history") === true,
    onScrollStart: () => session.echo.hide(),
    scrolledBack: (back) => {
      if (!session.disposed) ui.setScrolledBack(back);
    },
  });
  const screenCacheStore = terminalScreenCache(baseConnectionClient);
  const screenCache = screenCacheStore.mount(term, smoothScroll.layer);
  if (client.isCurrent() && refs.paneId.current && refs.paneTerminalId.current)
    screenCache.show(refs.paneId.current, refs.paneTerminalId.current);
  // Keep inactive panes' cached scroll content & previews passively warm in the
  // background without interfering with active foreground scrolling or typing.
  const scrollCache = terminalScrollCache(baseConnectionClient);
  const backgroundRefreshTimer =
    typeof window !== "undefined"
      ? window.setInterval(() => {
          if (
            session.disposed ||
            !refs.isActivePane.current ||
            !client.isCurrent() ||
            !term.drawing
          )
            return;
          const live = store.get();
          if (live.status !== "connected" || live.connectionPaused) return;
          const visiblePaneIds = new Set(
            live.layout?.panes.map((lp) => lp.pane_id) ?? [],
          );
          scrollCache.tickBackgroundRefresh({
            panes: live.panes,
            activePaneId: refs.paneId.current ?? null,
            visiblePaneIds,
            cols: term.cols,
            rows: term.rows,
            theme: term.options.theme,
            lowBandwidth: !idlePrefetchAllowed(),
            userBusy: smoothScroll.busy,
            rttMs: medianRoundTrip() ?? 60,
            onPreview: (pane, rows) => {
              screenCacheStore.keepPreviewRows(
                pane.pane_id,
                pane.terminal_id,
                rows,
              );
            },
          });
        }, 8_000)
      : null;
  const history: TerminalHistorySelection = new TerminalHistorySelection(term, {
    frame: () => presentation.displayedFrame,
    scroll: (direction, lines) =>
      client.call("terminal.scroll", {
        terminal_id: desiredTerminal.current,
        direction,
        lines,
        source: "history",
      }),
    changed: (message) =>
      store.notify({ kind: "info", message, autoDismissMs: 8000 }),
  });
  refs.presentation.current = presentation;
  const touch = new TerminalTouchSelection(term, {
    begin: (activate) => {
      if (!acceptsEndpointInput() || !refs.isActivePane.current) return;
      // A new finger can stop a fling without jumping back a partial line.
      // Only selecting needs the display aligned to the unshifted grid.
      smoothScroll.snap();
      closeTerminalInput();
      history.reset();
      if (presentation.beginSelection(activate)) activate();
    },
    selected: ({ row, col }) => {
      const intent = refs.touchLinkIntent.current;
      const state = linkState();
      const current = () =>
        !!state &&
        state === linkState() &&
        touch.active &&
        intent === refs.touchLinkIntent.current;
      void linkProvider.resolveTouch(row, col, current).then((target) => {
        if (target && current()) ui.setTouchLink({ ...target, current });
      });
    },
    changed: () => {
      retireTouchLink();
      ui.setTouchHandles(touch.handles);
      if (touch.active) setTerminalStdinDisabled(term, true);
    },
    release: () => presentation.cancelSelection(),
  });
  refs.touchSelection.current = touch;

  terminalScreens.open.set(term, refs.renderedTerminal);
  const session = {
    ...bindings,
    term,
    container,
    // Aborted on dispose; removes every DOM listener the session added.
    signal: abort.signal,
    applePlatform,
    presentation,
    history,
    touch,
    smoothScroll,
    disposed: false,
    latestLinkFrame: undefined as string | undefined,
    // The newest frame received, whether or not it is on screen yet.
    latestEndpointFrame: null as TerminalPresentationFrame | null,
    echoAcks: createEchoAcks((seq) => session.echo.ack(seq)),
    // A clipboard write reserved inside a gesture for a later OSC 52 copy.
    reservedClipboard: null as PendingClipboardWrite | null,
    // A copy already made from the screen, which the program's own copy of
    // the same drag (Markdown rather than drawn rows) replaces.
    refining: null as {
      copied: ClipboardContent;
      until: number;
      reserved: PendingClipboardWrite | null;
      done(content: ClipboardContent): void;
    } | null,
    replayingWheel: false,
    echo: installTerminalEcho(
      term,
      (): "agent" | "shell" | null => {
        if (
          !acceptsEndpointInput() ||
          refs.viewOnly.current ||
          !refs.isActivePane.current ||
          history.active ||
          !attachedTerminal.current ||
          attachedTerminal.current !== desiredTerminal.current
        )
          return null;
        return refs.agentPrompt.current ? "agent" : "shell";
      },
      abort.signal,
    ),
    invalidateLinks,
    retireTouchLink,
    acceptsEndpointInput,
    acceptsInput: (): boolean =>
      acceptsEndpointInput() &&
      !refs.viewOnly.current &&
      refs.isActivePane.current &&
      (!shouldAvoidVirtualKeyboard() || refs.inputActive.current),
    // Stops input and listeners, runs `disposeHandlers`, then frees the terminal.
    dispose(disposeHandlers: () => void): void {
      smoothScroll.cancelWarm();
      touch.cancelPending();
      refs.touchSelection.current = null;
      const resume = refs.resumeFrame.current;
      const base =
        resume &&
        frameStreams.get(resume.terminalId)?.binaryDecoder.checkpoint();
      if (leaseDisposed) screenCache.clear();
      screenCache.dispose(
        base &&
          base.seq === resume?.seq &&
          resume.terminalId === refs.renderedTerminal.current
          ? base
          : null,
      );
      refs.restoreScreen.current = null;
      session.disposed = true;
      if (refs.echo.current === session.echo) refs.echo.current = null;
      abort.abort();
      off();
      refs.resumeFrame.current = null;
      for (const stream of frameStreams.values()) stream.resync.cancel();
      offClipboard();
      offEcho();
      offClosed();
      unregisterConnectionDisposer();
      ro.disconnect();
      resizeSync.dispose();
      refs.resizeSync.current = null;
      attachWatchdog.cancel();
      disposeHandlers();
      presentation.dispose();
      if (backgroundRefreshTimer !== null)
        window.clearInterval(backgroundRefreshTimer);
      smoothScroll.dispose();
      graphics.dispose();
      refs.presentation.current = null;
      linkProvider.dispose();
      const terminalId = attachedTerminal.current ?? desiredTerminal.current;
      if (terminalId && !leaseDisposed && client.isCurrent())
        detachTerminal(client, terminalId);
      session.reservedClipboard?.cancel();
      const rendered = refs.renderedTerminal.current;
      if (rendered) terminalScreens.keep?.(rendered, term);
      terminalScreens.open.delete(term);
      term.dispose();
      refs.term.current = null;
      ui.setTermInstance(null);
      ui.setScrolledBack(false);
      attachedTerminal.current = null;
      attachingTerminal.current = null;
      desiredTerminal.current = null;
      refs.renderedTerminal.current = null;
    },
  };

  // A mount owns exactly one connection generation. Drop pushes from an
  // inactive connection or a prior terminal attach before touching the screen.
  const current = (push: Parameters<typeof terminalPushMatches>[3]) =>
    terminalPushMatches(
      bindings.identity,
      client,
      desiredTerminal.current,
      push,
    );
  const frameStreams = new Map<
    string,
    {
      decoder: TerminalFrameDecoder;
      binaryDecoder: TerminalBinaryStreamDecoder;
      /** Unsequenced byte frames, whose characters can span two frames. */
      utf8: TerminalUtf8Stream;
      resync: TerminalResyncRetry;
    }
  >();
  const frameStream = (terminalId: string) => {
    let stream = frameStreams.get(terminalId);
    if (!stream) {
      const retryDelay = () => terminalReplyWindow(medianRoundTrip());
      const decoder = new TerminalFrameDecoder(retryDelay);
      const binaryDecoder = new TerminalBinaryStreamDecoder(retryDelay);
      const resync = new TerminalResyncRetry(
        {
          get awaitingResync() {
            return decoder.awaitingResync || binaryDecoder.awaitingResync;
          },
          resyncRequested(now) {
            decoder.resyncRequested(now);
            binaryDecoder.resyncRequested(now);
          },
        },
        () => {
          // Only a terminal still being shown has a stream to ask; a later
          // attach starts with a full frame anyway.
          if (
            session.disposed ||
            !client.isCurrent() ||
            desiredTerminal.current !== terminalId ||
            (attachedTerminal.current !== terminalId &&
              attachingTerminal.current !== terminalId)
          )
            return false;
          requestTerminalResync(
            client,
            terminalId,
            binaryDecoder.needsJsonResync,
          );
          return true;
        },
        retryDelay,
      );
      stream = {
        decoder,
        binaryDecoder,
        utf8: new TerminalUtf8Stream(),
        resync,
      };
      frameStreams.set(terminalId, stream);
    }
    return stream;
  };
  refs.restoreScreen.current = (paneId, terminalId) => {
    const base = screenCache.show(paneId, terminalId);
    if (
      !base ||
      !client.supports?.("terminal_frame_resume") ||
      !client.supports("terminal_stream_delta_v2") ||
      !client.supports("terminal_binary_frames")
    )
      return;
    frameStream(terminalId).binaryDecoder.resume(base);
    return base.seq;
  };
  const graphicsStore = new TerminalGraphicsStore();
  const off = bridge.onTerminal((frame) => {
    if (!current(frame)) return;
    let text: string | null = null;
    let parts: TerminalFrameParts | undefined;
    let incremental = false;
    if (
      frame.binary_payload !== undefined ||
      (frame.frame_seq !== undefined && frame.bytes !== undefined)
    ) {
      const { binaryDecoder, resync } = frameStream(frame.terminal_id);
      const decoded = binaryDecoder.decode(frame);
      if (decoded.kind === "frame") {
        if (decoded.complete) {
          refs.resumeFrame.current = {
            terminalId: frame.terminal_id,
            seq: decoded.seq,
          };
        }
      } else if (decoded.kind === "resync") {
        refs.resumeFrame.current = null;
      }
      if (decoded.kind === "none") return;
      if (decoded.kind === "resync") {
        requestTerminalResync(
          client,
          frame.terminal_id,
          binaryDecoder.needsJsonResync,
        );
        resync.arm();
        return;
      }
      acknowledgeTerminalFrame(client, frame.terminal_id, decoded.seq);
      if (resync.armed) resync.cancel();
      text = decoded.text;
      incremental = decoded.incremental;
      // hc starts a paint with a soft reset, which keeps the scrollback,
      // and then seeds history: start over so a repaint cannot stack it.
      if (!incremental && client.supports?.("terminal_local_history"))
        text = TERMINAL_RESET + text;
    } else if (frame.frame_seq !== undefined) {
      const { decoder, resync } = frameStream(frame.terminal_id);
      const decoded = decoder.decode(frame);
      refs.resumeFrame.current =
        decoded.kind === "frame"
          ? { terminalId: frame.terminal_id, seq: decoded.seq }
          : null;
      if (decoded.kind === "none") return;
      // Acknowledge on receipt: the bridge sends the next frame only once
      // the window has room, so a slow link skips stale repaints.
      if (decoded.kind === "resync")
        requestTerminalResync(client, frame.terminal_id);
      else acknowledgeTerminalFrame(client, frame.terminal_id, decoded.seq);
      if (decoded.kind === "resync") {
        // The request or its full frame can be lost too, and a quiet pane
        // sends no later row update to notice: ask again on a timer.
        resync.arm();
        return;
      }
      if (resync.armed) resync.cancel();
      // The repaint text is built only if a row update cannot be written.
      parts = decoded.parts;
    } else {
      refs.resumeFrame.current = null;
      if (frame.bytes === undefined) return;
      const bytes = decodeBase64Bytes(frame.bytes);
      if (bytes === null) return;
      const { utf8 } = frameStream(frame.terminal_id);
      if (frame.full) utf8.reset();
      text = utf8.decode(bytes);
    }
    if (!frame.link_frame || frame.link_frame !== session.latestLinkFrame)
      invalidateLinks();
    refs.linkReady.current = true;
    session.latestLinkFrame = frame.link_frame;
    firstFrame();
    noteTerminalFrame();
    // The first frame of an attach ends its loading state and clears its
    // error. Every writer of those starts or cancels a watchdog attempt, so
    // later frames of the same stream have nothing to reset.
    if (attachWatchdog.markFrame()) {
      attachTimeouts.current = 0;
      ui.setTerminalLoading(false);
      ui.setTerminalAttachError("");
    }
    syncTerminalDisplay(bindings, frame);
    session.echoAcks.receiving();
    session.latestEndpointFrame = presentation.update(
      text,
      frame.mouse_reporting === true,
      {
        cols: frame.width,
        rows: frame.height,
      },
      frame.history,
      frame.link_frame,
      parts,
      graphicsStore.update(frame.graphics),
      incremental,
    );
    session.echoAcks.received(session.latestEndpointFrame);
    bindings.focusTerminalSoon();
  });
  const offEcho = bridge.onEvent((message) => {
    if (message.event !== "terminal.input_echo") return;
    const { terminal_id, seq } = message.data as Events["terminal.input_echo"];
    if (current({ ...message, terminal_id })) session.echoAcks.add(seq);
  });
  const offClipboard = bridge.onTerminalClipboard((clipboard) => {
    if (!current(clipboard)) return;
    const text = decodeTerminalClipboard(clipboard.data);
    if (text !== null && client.isCurrent()) {
      const refining = session.refining;
      if (refining && performance.now() < refining.until) {
        void terminalAgentCopyContent(text, terminalClipboardRoot(refs))
          .then((content) => {
            if (session.refining !== refining) return;
            session.refining = null;
            if (!samePassage(refining.copied.text, content.prose)) {
              // The screen had moved on under the drag. Keep what was seen.
              refining.reserved?.cancel();
              return;
            }
            refining.done(content);
            return refining.reserved
              ? refining.reserved.resolve(text)
              : copyTextFromUserGesture(content.text, { html: content.html });
          })
          .catch(() => {});
        return;
      }
      const reserved = session.reservedClipboard;
      session.reservedClipboard = null;
      if (!canWriteClipboard()) {
        reserved?.cancel();
        return;
      }
      if (!reserved) {
        clipboardProvider.writeText(text);
        return;
      }
      // The write reserved at the end of the drag keeps WebKit's gesture.
      reserved.resolve(text).catch(() => clipboardProvider.writeText(text));
    }
  });
  const offClosed = bridge.onTerminalClosed((closed) => {
    if (!current(closed)) return;
    screenCache.clear();
    invalidateLinks();
    refs.linkReady.current = false;
    ui.setFileLinkMenu(null);
    store.setTerminalEndpoint(client, closed.terminal_id, null);
    // Herdr closes the stream when another client takes the
    // terminal over (or its stream dies). Re-attach, but bound takeover
    // wars between two clients so they cannot evict each other forever.
    touch.reset();
    presentation.reset();
    refs.resumeFrame.current = null;
    attachWatchdog.cancel();
    attachedTerminal.current = null;
    attachingTerminal.current = null;
    if (closed.reason === "terminal_configuration_changed") {
      ui.retryAttach();
      return;
    }
    // Herdr renumbered the pane's terminal (live handoff) or dropped it:
    // follow the pane rather than re-attach an id Herdr no longer knows.
    if (
      closed.reason === "terminal_replaced" ||
      closed.reason === "terminal_gone"
    ) {
      const replacement = closed.replacement_terminal_id ?? null;
      store.remapTerminal(client, closed.terminal_id, replacement);
      if (!replacement) {
        ui.setTerminalLoading(false);
        ui.setTerminalAttachError("");
      }
      return;
    }
    const now = Date.now();
    attachEvictions.current = attachEvictions.current.filter(
      (at) => now - at < TERMINAL_EVICTION_WINDOW_MS,
    );
    attachEvictions.current.push(now);
    if (attachEvictions.current.length > TERMINAL_EVICTION_MAX_RETRIES) {
      attachWatchdog.cancel();
      ui.setTerminalLoading(false);
      ui.setTerminalAttachError(
        typeof closed.reason === "string" &&
          closed.reason.includes("taken over")
          ? t("Terminal stream was taken over by another Thyra client")
          : t("Terminal stream closed by the server"),
      );
      return;
    }
    ui.retryAttach();
  });
  const unregisterConnectionDisposer = registerTerminalConnectionDisposer(
    bindings.identity,
    (sendRemoteDetach) => {
      leaseDisposed = true;
      session.echo.hide();
      smoothScroll.reset();
      screenCache.clear();
      invalidateLinks();
      refs.linkReady.current = false;
      ui.setFileLinkMenu(null);
      const terminalId = attachedTerminal.current ?? desiredTerminal.current;
      if (sendRemoteDetach && terminalId && client.isCurrent())
        detachTerminal(client, terminalId);
    },
  );

  const resizeSync = new TerminalResizeSync((size) => {
    const terminalId = attachedTerminal.current;
    // The pane control gate skips hidden-page resizes. Do not mark a
    // skipped size as synced or the foreground fit will be deduplicated.
    if (!terminalId || refs.followShared.current || document.hidden)
      return false;
    client
      .call("terminal.resize", {
        terminal_id: terminalId,
        cols: size.cols,
        rows: size.rows,
      })
      .then((result: unknown) => {
        // When `paneControlClient` or the server skips a resize (e.g. while
        // `collaboration.display` is still in flight under high latency),
        // release the deduplicated size so the next fit sends it once granted.
        if (
          (result as { skipped?: boolean } | null | undefined)?.skipped ===
            true &&
          client.isCurrent() &&
          attachedTerminal.current === terminalId
        ) {
          resizeSync.markFailed(size);
        }
      })
      .catch(() => {
        if (client.isCurrent() && attachedTerminal.current === terminalId) {
          resizeSync.markFailed(size);
        }
      });
    return true;
  });
  refs.resizeSync.current = resizeSync;

  const refitNow = () => {
    const size = fitVisibleTerminal();
    if (size) resizeSync.sendNow(size);
  };
  const applyDensity = () => {
    touch.reset();
    closeTerminalInput();
    smoothScroll.reset();
    term.setOptions(terminalDensity(refs.uiScale.current));
    refitNow();
  };
  window.addEventListener(LAYOUT_CHANGE_EVENT, applyDensity, {
    signal: abort.signal,
  });
  window.addEventListener(SHELL_GEOMETRY_CHANGE_EVENT, refitNow, {
    signal: abort.signal,
  });
  // A font preset with other cell metrics arrived: send the refit size.
  const metrics = term.onMetricsChange(() => {
    smoothScroll.reset();
    const size = fitVisibleTerminal();
    if (size) resizeSync.sendNow(size);
  });
  abort.signal.addEventListener("abort", () => metrics.dispose());
  // The local prompt editor is a sibling of the canvas. Its text, IME
  // and selection events needn't produce any terminal input at all.
  const stopProbe = (event: Event) => {
    if (
      event.target instanceof Element &&
      event.target.closest("[data-inline-editor] .terminal-editor-clip")
    )
      return;
    if (event.type === "pointerdown")
      pointers.add((event as PointerEvent).pointerId);
    if (event.type === "compositionstart") composing = true;
    // Taking control with a click should not defer the first idle fetch
    // for the full typing grace period. Held pointers still gate canWarm.
    scrollCache.markUserBusy(event.type === "pointerdown" ? 200 : undefined);
    smoothScroll.cancelWarm();
  };
  const inputRoot = container.parentElement ?? container;
  for (const name of [
    "pointerdown",
    "touchstart",
    "keydown",
    "beforeinput",
    "compositionstart",
    "paste",
  ]) {
    inputRoot.addEventListener(name, stopProbe, {
      capture: true,
      passive: true,
      signal: abort.signal,
    });
  }
  const releasePointer = (event: PointerEvent) => {
    if (pointers.delete(event.pointerId)) smoothScroll.checkWarm();
  };
  for (const name of ["pointerup", "pointercancel"] as const)
    window.addEventListener(name, releasePointer, {
      capture: true,
      signal: abort.signal,
    });
  inputRoot.addEventListener(
    "compositionend",
    () => {
      composing = false;
      smoothScroll.checkWarm();
    },
    { capture: true, signal: abort.signal },
  );
  document.addEventListener("visibilitychange", smoothScroll.checkWarm, {
    signal: abort.signal,
  });
  const resized = term.onResize(smoothScroll.cancelWarm);
  abort.signal.addEventListener("abort", () => resized.dispose());
  // Typing, paste and IME show the live screen unshifted; the wheel reports
  // a full-screen app's scroll sends keep its glide.
  const typed = term.onData((data) => {
    if (!passiveReport(data)) {
      // A forwarded press already got its click grace in stopProbe.
      if (!isMouseReport(data)) scrollCache.markUserBusy();
      smoothScroll.snap();
    }
  });
  abort.signal.addEventListener("abort", () => typed.dispose());
  term.textarea.addEventListener(
    "compositionstart",
    () => smoothScroll.follow(),
    {
      capture: true,
      signal: abort.signal,
    },
  );
  container.addEventListener(
    "keydown",
    (event) => {
      if (!["Shift", "Control", "Alt", "Meta"].includes(event.key)) {
        // Keep key repeat on the same spring. Respect user bindings and
        // leave unmodified Home/End and application screens to the PTY.
        if (
          smoothScroll.busy &&
          (shortcutMatches(event, "terminal.pageUp") ||
            shortcutMatches(event, "terminal.pageDown") ||
            shortcutMatches(event, "terminal.halfPageUp") ||
            shortcutMatches(event, "terminal.halfPageDown"))
        )
          return;
        if (
          (event.key === "Home" || event.key === "End") &&
          event.shiftKey &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.metaKey &&
          !event.isComposing &&
          !event.defaultPrevented &&
          !term.hasSelection() &&
          !Object.values(getShortcutSnapshot().preset.bindings).some((keys) =>
            keys.includes(`Shift+${event.key}`),
          ) &&
          smoothScroll.jump(event.key === "End")
        ) {
          swallowEvent(event);
          return;
        }
        scrollCache.markUserBusy();
        smoothScroll.snap();
      }
    },
    { capture: true, signal: abort.signal },
  );
  container.addEventListener(
    "paste",
    () => {
      scrollCache.markUserBusy();
      smoothScroll.snap();
    },
    {
      capture: true,
      signal: abort.signal,
    },
  );
  // A paste, a composer submission or typing returns to live. An editor's
  // forwarded controls (including releases) aren't typing.
  const offInput = onTerminalInput((connectionId, terminalId, input) => {
    if (
      connectionId !== client.connectionId ||
      terminalId !== desiredTerminal.current ||
      (input instanceof Uint8Array && reportsOnly(input)) ||
      (refs.promptEditor.current &&
        term.scrollPresentation().backRows &&
        keepsEditorHistory(input))
    )
      return;
    if (
      presentation.mouseReporting &&
      !touch.active &&
      !presentation.selectionDrag &&
      !history.active &&
      term.hasSelection()
    ) {
      term.clearSelection();
      presentation.flush();
    }
    smoothScroll.follow();
  });
  abort.signal.addEventListener("abort", () => offInput());
  refs.smoothScroll.current = smoothScroll;
  refs.echo.current = session.echo;
  abort.signal.addEventListener("abort", () => {
    if (refs.smoothScroll.current === smoothScroll)
      refs.smoothScroll.current = null;
  });

  let selectionBounds = container.getBoundingClientRect();
  const ro = new ResizeObserver(() => {
    const bounds = container.getBoundingClientRect();
    if (
      bounds.width !== selectionBounds.width ||
      bounds.height !== selectionBounds.height
    ) {
      touch.reset();
    }
    selectionBounds = bounds;
    if (
      bounds.width > 0 &&
      bounds.height > 0 &&
      desiredTerminal.current &&
      !attachedTerminal.current &&
      !attachingTerminal.current
    ) {
      ui.retryAttach();
      return;
    }
    const size = fitVisibleTerminal();
    if (size) resizeSync.schedule(size);
  });
  ro.observe(container);

  return session;
}
