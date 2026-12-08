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
  copyTextFromUserGesture,
  createTerminalClipboardProvider,
  decodeTerminalClipboard,
  type PendingClipboardWrite,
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
  acknowledgeTerminalFrame,
  requestTerminalResync,
} from "../../terminalFrameAck";
import { TerminalHistorySelection } from "../../terminalHistorySelection";
import type { TerminalKey } from "../../../../shared/terminalKey";
import type { TerminalModifiedInput } from "../../terminalModifiers";
import {
  registerTerminalLinkProvider,
  type TerminalResolvedLink,
  type TerminalTouchLink,
} from "../../terminalLinkProvider";
import { terminalFileUriPath, terminalHyperlinkUrl } from "../../terminalLinks";
import { TerminalEngine, type TerminalTheme } from "../../terminalEngine";
import {
  TerminalAttachFrameWatchdog,
  TerminalResizeSync,
  type TerminalSize,
} from "../../terminalResize";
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
  terminalMarkdownContent,
} from "../../terminalRichCopy";
import { b64toText } from "../../utils";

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
export function copyFinishedSelection(text: string, refs?: TerminalRefs) {
  const copied = terminalSelectionContent(
    text,
    refs?.term.current,
    terminalClipboardRoot(refs),
  );
  if (!copied.text) return;
  void copyTextFromUserGesture(copied.text, { html: copied.html }).then(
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
    resizeSync: box<TerminalResizeSync | null>(null),
    touchSelection: box<TerminalTouchSelection | null>(null),
    linkRevision: box(0),
    linkReady: box(false),
    touchLinkIntent: box(0),
    inputActive: box(false),
    inputSession: box(0),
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
    attachWatchdog: new TerminalAttachFrameWatchdog(),
    attachTimeouts: box(0),
    // Another device sizes this pane: mirror its size, scaled to fit, and
    // pan a pinch-zoomed view by this offset.
    followShared: box(false),
    followPan: box({ x: 0, y: 0 }),
    // What decides `followShared`: whether pane control lets this page size
    // the pane, whether it holds the pane's claim, and whether the bridge
    // says another viewer sizes the stream (the latest frame's `follow`).
    mayResize: box(true),
    ownsLayout: box(false),
    bridgeFollow: box(false),
    // This viewer's frame stream: minimum interval, and paused for a text
    // preview. Sent with each attach and on change.
    frameInterval: box(0),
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
    for (const name of ["scale", "x", "y", "width", "height"])
      style.removeProperty(`--terminal-follow-${name}`);
    return 1;
  }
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

/** Mutable state a terminal view and its terminal session share across renders. */
export type TerminalRefs = ReturnType<typeof createTerminalRefs>;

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
};

/** What the hosting view hands its terminal session. */
export type TerminalSessionBindings = TerminalViewInputs & {
  /** Fits the terminal to its container; null while the container is hidden. */
  fitVisibleTerminal: () => TerminalSize | null;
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
  closeTerminalInput: (blurInput?: boolean) => void;
  openTerminalInput: (term: TerminalEngine, disableStdin: boolean) => void;
  container: HTMLDivElement | null;
};

/** One terminal and the state its input, stream and gesture handlers share. */
export type TerminalSession = ReturnType<typeof openTerminalSession>;

/** Creates the terminal and streams the pane's frames into it. */
/**
 * Whether a page mirrors the stream's size instead of sending its own:
 * pane control forbids sizing (another person holds it, another device
 * displays it), or the bridge says another viewer sizes it and this page
 * has not taken the pane's claim (typing here takes it).
 */
export function terminalFollows(refs: {
  mayResize: { current: boolean };
  ownsLayout: { current: boolean };
  bridgeFollow: { current: boolean };
}): boolean {
  return (
    !refs.mayResize.current ||
    (refs.bridgeFollow.current && !refs.ownsLayout.current)
  );
}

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
        workspaceId,
      });
  };
  // OSC 8 hyperlinks: local files open on a plain click, web links with the
  // link modifier; both only while the link's frame is still displayed.
  term.linkHandler = (uri, event) => {
    const path = terminalFileUriPath(uri);
    if (
      (!path && !terminalLinkModifierMatches(event)) ||
      event.shiftKey ||
      event.altKey ||
      !linkState()
    )
      return;
    if (path) {
      if (!term.hasSelection()) openFileInInspector(path, event);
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
  const invalidateLinks = () => {
    retireTouchLink();
    refs.linkRevision.current++;
    if (pointerHovers) term.refresh();
  };
  const clipboardProvider = createTerminalClipboardProvider({
    canWrite: () => !session.disposed && client.isCurrent(),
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
          history.presented(frame);
          graphics.update(frame.graphics);
        },
        reset: () => {
          history.reset();
          graphics.update();
        },
      },
      (paint) => requestAnimationFrame(paint),
    );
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
    disposed: false,
    latestLinkFrame: undefined as string | undefined,
    // The newest frame received, whether or not it is on screen yet.
    latestEndpointFrame: null as TerminalPresentationFrame | null,
    // A clipboard write reserved inside a gesture for a later OSC 52 copy.
    reservedClipboard: null as PendingClipboardWrite | null,
    replayingWheel: false,
    invalidateLinks,
    retireTouchLink,
    acceptsEndpointInput,
    acceptsInput: (): boolean =>
      acceptsEndpointInput() &&
      refs.isActivePane.current &&
      (!shouldAvoidVirtualKeyboard() || refs.inputActive.current),
    // Stops input and listeners, runs `disposeHandlers`, then frees the terminal.
    dispose(disposeHandlers: () => void): void {
      touch.cancelPending();
      refs.touchSelection.current = null;
      session.disposed = true;
      abort.abort();
      off();
      for (const stream of frameStreams.values()) stream.resync.cancel();
      offClipboard();
      offClosed();
      unregisterConnectionDisposer();
      ro.disconnect();
      resizeSync.dispose();
      refs.resizeSync.current = null;
      attachWatchdog.cancel();
      disposeHandlers();
      presentation.dispose();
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
    { decoder: TerminalFrameDecoder; resync: TerminalResyncRetry }
  >();
  const frameStream = (terminalId: string) => {
    let stream = frameStreams.get(terminalId);
    if (!stream) {
      const decoder = new TerminalFrameDecoder();
      const resync = new TerminalResyncRetry(decoder, () => {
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
        requestTerminalResync(client, terminalId);
        return true;
      });
      stream = { decoder, resync };
      frameStreams.set(terminalId, stream);
    }
    return stream;
  };
  const graphicsStore = new TerminalGraphicsStore();
  const off = bridge.onTerminal((frame) => {
    if (!current(frame)) return;
    let text: string | null = null;
    let parts: TerminalFrameParts | undefined;
    if (frame.frame_seq !== undefined) {
      const { decoder, resync } = frameStream(frame.terminal_id);
      const decoded = decoder.decode(frame);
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
      if (frame.bytes === undefined) return;
      text = b64toText(frame.bytes);
      if (text === null) return;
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
    // The bridge hands this page the size when the viewer sizing the
    // stream leaves; it takes it at once.
    const bridgeFollow = frame.follow === true;
    if (bridgeFollow !== refs.bridgeFollow.current) {
      refs.bridgeFollow.current = bridgeFollow;
      const follow = terminalFollows(refs);
      if (follow !== refs.followShared.current) {
        refs.followShared.current = follow;
        const size = follow ? null : fitVisibleTerminal();
        if (size)
          void client
            .call("terminal.resize", {
              terminal_id: frame.terminal_id,
              cols: size.cols,
              rows: size.rows,
            })
            .catch(() => {});
      }
    }
    // Mirror the displaying device's size; the bridge sends the whole surface.
    if (
      refs.followShared.current &&
      frame.width > 0 &&
      frame.height > 0 &&
      (frame.width !== term.cols || frame.height !== term.rows)
    ) {
      term.resize(frame.width, frame.height);
      applyTerminalFollowScale(term, container, true, refs.followPan.current);
    }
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
    );
    bindings.focusTerminalSoon();
  });
  const offClipboard = bridge.onTerminalClipboard((clipboard) => {
    if (!current(clipboard)) return;
    const text = decodeTerminalClipboard(clipboard.data);
    if (text !== null && client.isCurrent()) {
      const reserved = session.reservedClipboard;
      session.reservedClipboard = null;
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
    invalidateLinks();
    refs.linkReady.current = false;
    ui.setFileLinkMenu(null);
    store.setTerminalEndpoint(client, closed.terminal_id, null);
    // Herdr closes the stream when another client takes the
    // terminal over (or its stream dies). Re-attach, but bound takeover
    // wars between two clients so they cannot evict each other forever.
    touch.reset();
    presentation.reset();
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
        ui.setTerminalAttachError(t("This terminal is no longer in Herdr."));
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
    if (!terminalId) return false;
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
    const size = fitVisibleTerminal();
    if (size) resizeSync.sendNow(size);
  });
  abort.signal.addEventListener("abort", () => metrics.dispose());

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
    const size = fitVisibleTerminal();
    if (!size) return;
    if (
      desiredTerminal.current &&
      !attachedTerminal.current &&
      !attachingTerminal.current
    ) {
      ui.retryAttach();
      return;
    }
    resizeSync.schedule(size);
  });
  ro.observe(container);

  return session;
}
