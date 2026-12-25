import { terminalScreenCache } from "../../terminalScreenCache";
import { terminalScrollCache } from "../../terminalScrollCache";
import { idlePrefetchAllowed } from "../../idlePrefetch";
import type { Events } from "../../../../shared/protocol/generated";
import { createEchoAcks, installTerminalEcho } from "../../terminalEcho";
import { medianRoundTrip } from "../../latencyAuto";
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
import { terminalLinkModifierMatches } from "../../shortcutPreferences";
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
  scrollDigest,
  type OverscanView,
  parseHistoryRows,
  snapshotRenderState,
  type TuiExitedRow,
  WebScrollOverscanLayer,
} from "../../terminalScrollOverscan";
import { detectPromptBox } from "termglide/agents";
import {
  BackgroundRefreshPlanner,
  clearOfLabel,
  detectBandShift,
  floatingRow,
  type BandShift,
  FlickCarry,
  LocalScrollModel,
  lostOverlap,
  ScrollFollower,
  wheelBatches,
} from "termglide/scroll";
import { terminalCellAtPoint } from "../../terminalScroll";
import {
  detectTerminalScrollShift,
  isMouseWheelReport,
  isMouseReport,
  isMousePressReport,
  PRECISION_STICKY_MS,
  wheelDeltaToLines,
} from "../../terminalSmoothScroll";
import type { TerminalKey } from "../../../../shared/terminalKey";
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
import { onTerminalInput } from "../../terminalInputBatcher";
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
/** Of those, how many keep the pixels the engine drew. */
const ROWS_WITH_PIXELS = 100;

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
    smoothScroll: box<Pick<
      TerminalSmoothScroll,
      "snap" | "follow" | "page"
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
const HISTORY_PREFETCH_RETRY_MS = 2000;
const TRACKPAD_END_MS = 100;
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

/** The row a program floats a label over, or -1. */
const labelRow = (rows: readonly CachedRow[]) =>
  floatingRow(rows.map(({ key }) => key));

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
  /**
   * The engine keeps the main screen's scrollback (a herdr-core stream with
   * terminal_local_history), so positions come from it, not from frames.
   */
  localHistory?: () => boolean;
  /** The screen left the live bottom of the local scrollback, or returned. */
  scrolledBack?: (back: boolean) => void;
  now?: () => number;
  roundTripMs?: () => number | null;
}) {
  const { term, client, refs } = options;
  const localHistory = options.localHistory ?? (() => false);
  const now = options.now ?? (() => performance.now());
  const scrollCache = terminalScrollCache(options.cacheClient ?? client);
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
    term.screen,
    options.graphics,
  );
  let follower: ScrollFollower<TuiExitedRow> | null = null;
  let localModel: LocalScrollModel | null = null;
  /** Where the last gesture found no more rows; wrong, it costs part of one. */
  let end = 0;
  /** Original monotonic timestamp (in `now()` units) when `end` was recorded. */
  let endAt: number | null = null;
  /** Holds the TUI cover one frame after final redraw so the engine paints first. */
  let tuiSettleFrames = 0;
  const remember = () => {
    if (!app || !follower || !band || !previousScreen) return;
    const screenRows = previousScreen.rows.slice(
      band.regionTop,
      band.regionBottom + 1,
    );
    const screenDigest = scrollDigest(screenRows);
    const aboveRows = follower.above.map(({ row }) => ({ row, pixels: null }));
    const belowRows = follower.below.map(({ row }) => ({ row, pixels: null }));
    const aboveDigest = scrollDigest(aboveRows.map(({ row }) => row));
    const belowDigest = scrollDigest(belowRows.map(({ row }) => row));
    scrollCache.saveTuiTranscript(paneKey(), {
      cols: previousScreen.rows[0]?.cols ?? term.cols,
      rows: previousScreen.rows.length,
      band,
      rowsPerWheel: follower.rowsPerWheel,
      end: follower.end,
      endAt: follower.endAt,
      above: aboveRows,
      aboveHashes: aboveDigest.hashes,
      aboveNonBlank: aboveDigest.nonBlank,
      screen: screenRows.map((row) => ({ row, pixels: null })),
      screenHashes: screenDigest.hashes,
      screenNonBlank: screenDigest.nonBlank,
      below: belowRows,
      belowHashes: belowDigest.hashes,
      belowNonBlank: belowDigest.nonBlank,
      lastUsedAt: Date.now(),
      lastRefreshedAt: Date.now(),
    });
  };
  /** What was seen around the screen as it is now, which may have moved. */
  const recall = (rows: readonly CachedRow[]) => {
    if (!rows.length) {
      end = 0;
      endAt = null;
      return null;
    }
    const cols = rows[0]!.cols;
    const restored = scrollCache.tuiStore.restore(
      paneKey(),
      scrollDigest(rows),
      cols,
      rows.length,
      Date.now(),
      labelRow(rows),
    );
    if (!restored) {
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
    };
  };
  let carry: FlickCarry | undefined;
  let frame: number | null = null;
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
  let point = { x: 0, y: 0 };
  let app = false;
  let previousScreen: ReturnType<typeof snapshotRenderState> | null = null;
  let band: Pick<BandShift, "regionTop" | "regionBottom"> | null = null;
  let trackpad = false;
  let lastPrecision = -Infinity;
  let lastNotch = -Infinity;
  let step = 1;
  let committedHistory: TerminalHistoryViewport | undefined;
  let committedRows: CachedRow[] = [];
  let committedHashes: Uint32Array = new Uint32Array(0);
  let pendingCommit: {
    history: TerminalHistoryViewport | undefined;
  } | null = null;
  let theme = term.options.theme;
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

  const cellHeight = () => {
    const grid = term.deviceGrid();
    return grid ? grid.cellH / grid.dpr : term.cellSize().height;
  };
  // `grid` is the screen the rows come from: the drawn state when there is one.
  const eligibleFor = (
    history: TerminalHistoryViewport | undefined,
    mouseReporting: boolean,
    grid: { cols: number; rows: number } = term,
  ): history is TerminalHistoryViewport =>
    !!history &&
    !mouseReporting &&
    history.total > history.rows &&
    history.cols > 0 &&
    history.rows > 0 &&
    history.cols <= grid.cols &&
    history.rows <= grid.rows &&
    term.drawing &&
    term.buffer.active.type !== "alternate";
  let ready = false;
  const eligible = () =>
    ready && eligibleFor(committedHistory, options.mouseReporting() === true);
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

  const view = (): OverscanView | null => {
    const grid = term.deviceGrid();
    if (!grid || !committedHistory) return null;
    return {
      cache: currentCache(),
      history: committedHistory,
      rows: committedHistory.rows,
      cols: committedHistory.cols,
      cellW: grid.cellW,
      cellH: grid.cellH,
      dpr: grid.dpr,
      fontFamily: term.cssFontFamily,
      fontSize: term.options.fontSize,
      theme: term.options.theme,
    };
  };
  const offset = () => {
    if (localModel) {
      if (!committedHistory) return 0;
      const { top, total, rows } = committedHistory;
      return Math.min(
        top,
        Math.max(top + rows - total, top - localModel.shown),
      );
    }
    if (!follower) return 0;
    if (app || !committedHistory) return follower.offset;
    const { top, total, rows } = committedHistory;
    return Math.min(top, Math.max(top + rows - total, follower.offset));
  };
  const apply = (holdZero = false) => {
    if (term.options.theme !== theme) {
      theme = term.options.theme;
      clearRows();
    }
    const offsetPx = offset() * cellHeight();
    if (!app) {
      layer.apply(offsetPx, view());
      return;
    }
    const grid = term.deviceGrid();
    if (
      !grid ||
      !follower ||
      !previousScreen ||
      !band ||
      (!offsetPx && !holdZero)
    ) {
      layer.hideTuiRegion();
      return;
    }
    layer.renderTuiRegion({
      rows: previousScreen.rows,
      cols: previousScreen.rows[0].cols,
      ...band,
      offsetPx,
      exitingRows: offsetPx > 0 ? follower.above : follower.below,
      holdZero,
      ...grid,
      fontFamily: term.cssFontFamily,
      fontSize: term.options.fontSize,
      theme: term.options.theme,
    });
  };
  const snap = () => {
    cancelLateRedrawTimer();
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    if (follower) {
      end = follower.end;
      endAt = follower.endAt;
    }
    remember();
    follower = null;
    localModel = null;
    tuiSettleFrames = 0;
    carry = undefined;
    previousScreen = null;
    trackpad = false;
    app = false;
    band = null;
    layer.hide();
    layer.hideTuiRegion();
    layer.releaseScreen();
  };

  // onSyncRender runs before the renderer paints. Slice the old pixels now,
  // then capture the new pixels before the browser composites the canvas.
  const syncApp = (state: RenderState) => {
    const f = follower!;
    const at = now();
    if (!f.active && !f.acceptsRedraw(at)) {
      step = f.rowsPerWheel;
      snap();
      return;
    }
    const previous = previousScreen;
    const current = snapshotRenderState(state, previous?.rows);
    const grid = term.deviceGrid();
    const clear = band && clearOfLabel(band, labelRow(current.rows));
    if (band && clear !== band) {
      // The text the label lies on is what stood there before it came.
      if (previous && labelRow(previous.rows) < 0)
        f.cover(
          previous.rows
            .slice(clear!.regionBottom + 1, band.regionBottom + 1)
            .map((row) => ({ row, pixels: null })),
        );
      band = clear;
    }
    if (previous && f.acceptsRedraw(at)) {
      const preferredSign = f.preferredSign;
      const from = scrollDigest(previous.rows);
      const to = scrollDigest(current.rows);
      const shift = detectBandShift(from, to, {
        preferredSign,
        expectedShift: f.drawn - f.requested,
      });
      if (shift) {
        band = shift;
        const { regionTop, regionBottom, shiftLines } = shift;
        const k = Math.abs(shiftLines);
        const first = shiftLines < 0 ? regionBottom - k + 1 : regionTop;
        const exiting = previous.rows.slice(first, first + k);
        const pixels =
          grid &&
          exiting.every(
            (row, i) => row.hash === layer.capturedHashes?.[first + i],
          )
            ? layer.capturedRows(first, k, grid.cellH)
            : [];
        f.redraw(
          -shiftLines,
          exiting.map((row, i) => ({ row, pixels: pixels[i] ?? null })),
          regionBottom - regionTop + 1,
          at,
        );
        end = f.end;
        endAt = f.endAt;
        // Far rows are drawn from their cells again when they return.
        for (const row of f.above.slice(0, -ROWS_WITH_PIXELS))
          row.pixels = null;
        for (const row of f.below.slice(ROWS_WITH_PIXELS)) row.pixels = null;
        if (f.active) start();
      } else if (lostOverlap(from, to, preferredSign, band ?? undefined)) {
        f.lostOverlap(at);
        band = null;
      }
    }
    previousScreen = current;
    if (!layer.canCaptureScreen) return apply();
    queueMicrotask(() => {
      if (options.disposed() || previousScreen !== current) return;
      if (!layer.captureScreen(current.hashes, grid?.cellH))
        layer.releaseScreen();
      apply();
    });
  };

  const clearRows = () => {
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
    const rtt = (options.roundTripMs ?? medianRoundTrip)() ?? 60;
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
        performance.now() - prefetchAt < HISTORY_PREFETCH_RETRY_MS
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
  /**
   * Proactively materializes every missing row in `[targetStart, targetEnd)`
   * (guaranteeing >= `minScreens` contiguous live-captured screen heights above
   * and below the current viewport, with zero holes).
   */
  const readAhead = (
    target?: { start: number; end: number },
    minScreens = 2,
  ) => {
    const view = localViewport();
    if (!view || !term.drawing) return;
    const cache = currentCache();
    const { rows, top, total } = view;
    if (total <= rows) return;
    let cov = cache.liveCoverageAround(view);
    if (cov.end <= cov.start) {
      const state = term.currentRenderState();
      if (state) {
        captureLocal(view, top, state);
        cov = cache.liveCoverageAround(view);
      }
    }
    const maxScreens = Math.max(2, Math.min(4, Math.ceil(minScreens)));
    const targetStart = Math.max(0, target?.start ?? top - maxScreens * rows);
    const targetEnd = Math.min(
      total,
      target?.end ?? top + rows + maxScreens * rows,
    );
    // Fill every contiguous missing interval above the viewport.
    let guard = 0;
    while (cov.start > targetStart && guard++ < 8) {
      const wantTop = Math.max(targetStart, cov.start - rows);
      const delta = wantTop - top;
      if (delta >= 0) break;
      const before = cov.start;
      term.readScrolled(delta, (state, at) => captureLocal(view, at, state));
      cov = cache.liveCoverageAround(view);
      if (cov.start >= before) break;
    }
    // Fill every contiguous missing interval below the viewport.
    guard = 0;
    while (cov.end < targetEnd && guard++ < 8) {
      const maxTop = total - rows;
      const wantTop = Math.min(maxTop, cov.end);
      const delta = wantTop - top;
      if (delta <= 0) break;
      const before = cov.end;
      term.readScrolled(delta, (state, at) => captureLocal(view, at, state));
      cov = cache.liveCoverageAround(view);
      if (cov.end <= before) break;
    }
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
  const scheduleIdleLocalPrefetch = () => {
    if (idleLocalPrefetchHandle || !localHistory() || localModel || follower)
      return;
    const run = () => {
      idleLocalPrefetchHandle = null;
      if (
        options.disposed() ||
        !term.drawing ||
        !localScreen() ||
        localModel ||
        follower
      )
        return;
      const view = localViewport();
      if (!view || view.total <= view.rows) return;
      // Skip all work if the 2-screen live neighborhood is already covered.
      const cov = currentCache().liveCoverageAround(view);
      const needStart = Math.max(0, view.top - view.rows * 2);
      const needEnd = Math.min(view.total, view.top + view.rows * 3);
      if (cov.start <= needStart && cov.end >= needEnd) return;
      readAhead({ start: needStart, end: needEnd }, 2);
    };
    if (
      typeof window !== "undefined" &&
      typeof window.requestIdleCallback === "function"
    ) {
      idleLocalPrefetchHandle = {
        kind: "idle",
        id: window.requestIdleCallback(run, { timeout: 250 }),
      };
    } else {
      idleLocalPrefetchHandle = {
        kind: "timeout",
        id: globalThis.setTimeout(run, 16),
      };
    }
  };
  /** Scrolls the local scrollback by whole lines (positive: older). */
  const scrollLocal = (
    lines: number,
    target?: { start: number; end: number },
    minScreens = 2,
  ) => {
    const before = term.scrollPosition()?.top;
    if (lines && before !== undefined) {
      term.scrollLines(-lines);
      const after = term.scrollPosition()?.top ?? before;
      scrolled += before - after;
    }
    readAhead(target, minScreens);
  };

  // No row hashes or screen copies on idle redraws. Seed the old viewport
  // lazily, before the first request that can displace it.
  const rendered = term.onSyncRender((state) => {
    if (options.disposed() || !term.drawing) return;
    // Advance foreground mutation generation unconditionally (including
    // alternate-screen / mouse-reporting TUIs) so delayed passive background
    // refreshes can never overwrite live foreground state.
    if (state) {
      scrollCache.touchPane(paneKey());
    }
    if (pendingCommit || (localHistory() && localMoved()) || !ready) {
      const previous = committedHistory;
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
      ready =
        !!state &&
        eligibleFor(current, options.mouseReporting() === true, state);
      if (follower && app !== appScreen()) snap();
      if (localModel && !localScreen()) snap();
      const cache = currentCache();
      if (ready && state && current && localModel) {
        const snapshot = snapshotRenderState(state, committedRows, current);
        if (scrolled && committedRows.length) {
          cache.recordShiftOverscan(scrolled, committedRows);
        }
        committedRows = snapshot.rows;
        committedHashes = snapshot.hashes;
        cache.captureViewport(current, committedRows);
        const cov = cache.liveCoverageAround(current);
        localModel.sync({
          rows: current.rows,
          total: current.total,
          availableStart: cov.start,
          availableEnd: cov.end,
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
          follower.redraw(
            shift,
            exiting.map((row) => ({ row, pixels: null })),
            current.rows,
            now(),
          );
        }
        committedRows = snapshot.rows;
        committedHashes = snapshot.hashes;
        cache.captureViewport(current, committedRows);
        apply();
      } else {
        committedRows = [];
        if (ready && state && current && localScreen()) {
          const passive = scrollCache.passiveRows(paneKey(), current.cols);
          if (passive && cache.cachedAbsoluteCount === 0) {
            const snapshot = snapshotRenderState(state, [], current);
            cache.captureViewport(current, snapshot.rows);
            cache.ingestHistoryRows(passive, current, snapshot.rows, {
              requireAlignment: true,
            });
          }
          scheduleIdleLocalPrefetch();
        }
      }
      scrolled = 0;
    }
    if (app && follower && state) syncApp(state);
  });

  const start = () => {
    cancelLateRedrawTimer();
    if (frame === null) frame = requestAnimationFrame(tick);
  };
  const tick = () => {
    frame = null;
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
      const at = now();
      // Keep the background-refresh busy lease alive for the full duration of
      // an active scroll or fling so refreshes never run mid-glide.
      scrollCache.markUserBusy();
      if (trackpad && at - lastPrecision >= TRACKPAD_END_MS) {
        trackpad = false;
        localModel.release(0, at);
      }
      const s = localModel.frame(at);
      const rtt = (options.roundTripMs ?? medianRoundTrip)() ?? 60;
      const pre = localModel.prefetchRange(rtt, 2);
      const preScreens = Math.max(
        2,
        Math.ceil(pre.highWatermark / Math.max(1, committedHistory.rows)),
      );
      const target = { start: pre.start, end: pre.end };
      const engineTop = term.scrollPosition()?.top ?? committedHistory.top;
      const delta = engineTop - s.commitTop;
      if (delta !== 0) {
        scrollLocal(delta, target, preScreens);
      } else if (pre.needed) {
        readAhead(target, preScreens);
      }
      const liveView = localViewport();
      if (liveView) {
        const cov = currentCache().liveCoverageAround(liveView);
        localModel.sync({
          rows: liveView.rows,
          total: liveView.total,
          availableStart: cov.start,
          availableEnd: cov.end,
        });
      }
      apply();
      if (
        s.active ||
        (term.scrollPosition()?.top ?? committedHistory.top) !==
          committedHistory.top ||
        Math.abs(committedHistory.top - s.shownTop) > 1e-4
      ) {
        start();
      } else {
        snap();
      }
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
    const at = now();
    scrollCache.markUserBusy();
    if (trackpad && at - lastPrecision >= TRACKPAD_END_MS) {
      trackpad = false;
      f.release(0, at);
    }
    const lines = f.frame(at);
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
      const cell = terminalCellAtPoint(term, point.x, point.y);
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
    }
    if (f.active) {
      if (app) tuiSettleFrames = 1;
      apply();
      start();
    } else if (app && tuiSettleFrames > 0) {
      // Hold the settled TUI overlay at offset 0 for one frame while the
      // engine finishes painting the final grid, then hide on the next tick.
      apply(true);
      tuiSettleFrames--;
      term.requestRender();
      start();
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
      layer.hideTuiRegion();
      tuiSettleFrames = 0;
      scheduleLateRedrawCleanup(at);
    } else {
      if (app) step = f.rowsPerWheel;
      snap();
    }
  };

  const rowHeight = () => cellHeight() * followScale();
  const beginLocal = (at: number, dragging = false) => {
    if (localModel) return localModel;
    cancelIdleLocalPrefetch();
    terminalId = refs.desiredTerminal.current;
    app = false;
    const grid = term.deviceGrid();
    const view = localViewport() ?? committedHistory;
    if (view) committedHistory = view;
    const state = term.drawing ? term.currentRenderState() : null;
    const cache = currentCache();
    if (state && committedHistory && eligible()) {
      const snapshot = snapshotRenderState(state, [], committedHistory);
      committedRows = snapshot.rows;
      committedHashes = snapshot.hashes;
      scrollCache.bumpMutation(paneKey());
      cache.captureViewport(committedHistory, committedRows);
      readAhead(undefined, 2);
    }
    const activeView = committedHistory ?? {
      revision: localRevision,
      top: 0,
      total: term.rows,
      rows: term.rows,
      cols: term.cols,
    };
    const cov = cache.liveCoverageAround(activeView);
    localModel = new LocalScrollModel({
      rows: activeView.rows,
      total: activeView.total,
      top: activeView.top,
      rowHeight: rowHeight(),
      scale: grid?.dpr ?? 1,
      now: at,
      availableStart: cov.start,
      availableEnd: cov.end,
      dragging,
    });
    return localModel;
  };
  const begin = (at: number) => {
    if (follower) {
      if (
        terminalId === refs.desiredTerminal.current &&
        app === appScreen() &&
        (follower.active || follower.acceptsRedraw(at))
      ) {
        cancelLateRedrawTimer();
        return follower;
      }
      snap();
    }
    cancelLateRedrawTimer();
    cancelIdleLocalPrefetch();
    scrollCache.bumpMutation(paneKey());
    terminalId = refs.desiredTerminal.current;
    app = appScreen();
    const grid = term.deviceGrid();
    const state = term.drawing ? term.currentRenderState() : null;
    if (app) {
      previousScreen = state ? snapshotRenderState(state) : null;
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
        if (box && box.top > 0)
          band = { regionTop: 0, regionBottom: box.top - 1 };
      }
      if (layer.canCaptureScreen) term.requestRender();
    } else if (state && committedHistory && eligible()) {
      const snapshot = snapshotRenderState(state, [], committedHistory);
      committedRows = snapshot.rows;
      committedHashes = snapshot.hashes;
      scrollCache.bumpMutation(paneKey());
      currentCache().captureViewport(committedHistory, committedRows);
      if (!localHistory()) schedulePrefetch(false);
    }
    let around: { above: TuiExitedRow[]; below: TuiExitedRow[] } | null = null;
    if (app && previousScreen) {
      around = recall(previousScreen.rows);
    } else if (!app && committedHistory) {
      // Seed remote-history followers with already-cached scrollback rows so
      // prefetched history serves the scroll immediately without blank frames.
      const cache = currentCache();
      const { rows, cols } = committedHistory;
      const above: TuiExitedRow[] = [];
      for (let i = 1; i <= rows * 3; i++) {
        const row = cache.getRow(-i, committedHistory, rows, cols);
        if (!row) break;
        above.unshift({ row, pixels: null });
      }
      const below: TuiExitedRow[] = [];
      for (let i = 0; i < rows * 3; i++) {
        const row = cache.getRow(rows + i, committedHistory, rows, cols);
        if (!row) break;
        below.push({ row, pixels: null });
      }
      if (above.length || below.length) around = { above, below };
    }
    const effectiveEnd =
      !app || (end < 0 ? around?.below : around?.above)?.length ? 0 : end;
    follower = new ScrollFollower({
      ...around,
      keep: app ? SEEN_ROWS : 0,
      now: at,
      // Use true band height (not regionBottom + 1) when regionTop > 0.
      height: band ? band.regionBottom - band.regionTop + 1 : term.rows,
      rowHeight: rowHeight(),
      scale: grid?.dpr ?? 1,
      roundTripMs: (options.roundTripMs ?? medianRoundTrip)(),
      rowsPerWheel: app ? step : 1,
      // Rows known past an end mean that the text has grown there.
      end: effectiveEnd,
      endAt: effectiveEnd ? endAt : null,
    });
    return follower;
  };

  const smooth = {
    layer,
    get enabled() {
      return eligible();
    },
    get local() {
      return localScreen();
    },
    get offsetPx() {
      return app ? 0 : offset() * cellHeight();
    },
    get tuiActive() {
      return layer.tuiActive;
    },
    get tuiOffsetPx() {
      return app ? offset() * cellHeight() : 0;
    },
    get busy() {
      return !!localModel?.active || !!follower?.active || frame !== null;
    },
    touch(at: number) {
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
      point = position;
      carry?.move(at);
      if (localScreen()) {
        beginLocal(at, true).drag(pixels / rowHeight(), at);
      } else {
        begin(at).drag(pixels / rowHeight(), at);
      }
      start();
    },
    release(speed: number, at: number) {
      if (!localModel && !follower) return;
      scrollCache.markUserBusy();
      const velocity = (speed * 1000) / rowHeight();
      const carried = carry?.release(velocity) ?? velocity;
      if (localModel) localModel.release(carried, at);
      else follower?.release(carried, at);
      carry = undefined;
      start();
    },
    wheel(deltaY: number, deltaMode: number, position: typeof point) {
      if (localScreen() && !eligible()) return;
      cancelIdleLocalPrefetch();
      scrollCache.markUserBusy();
      point = position;
      const at = now();
      const { lines, precision } = wheelDeltaToLines(
        deltaY,
        deltaMode,
        cellHeight(),
        term.rows,
        at - lastPrecision <= PRECISION_STICKY_MS,
        at - lastNotch <= NOTCH_BURST_MS,
        followScale(),
      );
      if (!lines) return;
      if (localScreen()) {
        const m = beginLocal(at, precision);
        if (precision) {
          if (!trackpad) m.touch(at);
          lastPrecision = at;
          m.drag(lines, at);
        } else {
          lastNotch = at;
          m.nudge(lines, at);
        }
      } else {
        const f = begin(at);
        if (precision) {
          if (!trackpad) f.touch(at);
          lastPrecision = at;
          f.drag(lines, at);
        } else {
          lastNotch = at;
          f.nudge(lines, at);
        }
      }
      trackpad = precision;
      start();
    },
    page(lines: number) {
      if (!localScreen()) return false;
      cancelIdleLocalPrefetch();
      scrollCache.markUserBusy();
      if (eligible()) {
        trackpad = false;
        const at = now();
        beginLocal(at, false).nudge(lines, at);
        start();
      }
      return true;
    },
    presented(frame: TerminalPresentationFrame) {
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
    snap,
    follow() {
      snap();
      const position = localScreen() ? term.scrollPosition() : null;
      if (position && position.top + position.rows < position.total)
        term.scrollToBottom();
    },
    reset() {
      // Save the active pane's transcript to the connection-scoped cross-pane
      // cache before resetting per-view state so returning is instant.
      cancelIdleLocalPrefetch();
      snap();
      scrollCache.scrollback(paneKey()).demoteLiveRows();
      claimedCacheKey = "";
      localRevision = nextGlobalLocalRevision++;
      end = 0;
      endAt = null;
      pendingCommit = null;
      scrolled = 0;
      ready = false;
      step = 1;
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
      rendered.dispose();
      snap();
      scrollCache.scrollback(paneKey()).demoteLiveRows();
      claimedCacheKey = "";
      if (prefetchTimer !== null) window.clearTimeout(prefetchTimer);
      prefetchEpoch++;
      layer.dispose();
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
  const smoothScroll = createTerminalSmoothScroll({
    term,
    client,
    cacheClient: baseConnectionClient,
    refs,
    graphics: () => graphics.canvas,
    mouseReporting: () => presentation.mouseReporting,
    disposed: () => session.disposed,
    localHistory: () => client.supports?.("terminal_local_history") === true,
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
      const decoder = new TerminalFrameDecoder();
      const binaryDecoder = new TerminalBinaryStreamDecoder();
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
  // Typing, paste and IME show the live screen unshifted; the wheel reports
  // a full-screen app's scroll sends keep its glide.
  const typed = term.onData((data) => {
    if (!passiveReport(data)) {
      scrollCache.markUserBusy();
      smoothScroll.snap();
    }
  });
  abort.signal.addEventListener("abort", () => typed.dispose());
  container.addEventListener(
    "keydown",
    (event) => {
      if (!["Shift", "Control", "Alt", "Meta"].includes(event.key)) {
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
  // Input of any kind (keys, a paste, the composer) returns a scrolled-back
  // screen to the live one, as in any terminal. A wheel or focus report is
  // not typing.
  const offInput = onTerminalInput((connectionId, terminalId, input) => {
    if (
      connectionId !== client.connectionId ||
      terminalId !== desiredTerminal.current ||
      (input instanceof Uint8Array && reportsOnly(input))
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
