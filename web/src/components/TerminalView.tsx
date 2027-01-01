import { openComposerDraft } from "../useTerminalComposerDraft";
import { selectPanesWithoutActivity } from "../agentOrder";
import type { AgentPaneView } from "../agentSessions";
import { keepFocus } from "./ui/keepFocus";
import { lazyPanel } from "../lazyWithReload";
import { createPortal } from "react-dom";
import { t } from "../i18n";
import { promptDraftImageUrl } from "../workspaceFileUrl";
import { shortcutMatches } from "../shortcutPreferences";
import type { Pane } from "../types";
import type { TerminalEngine, TerminalTheme } from "../terminalEngine";
import { ArrowDownToLine, Keyboard, Scaling } from "lucide-react";
import { listenForPaneActivity } from "../paneControl";
import { usePaneControl } from "../usePaneControl";
import { terminalTitle } from "../tabIdentity";
import { Button } from "./ui/Button";
import { IconButton } from "./ui/IconButton";
import { keyboardOverlayOpen } from "./ui/overlayState";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { PanePlaceholder } from "./terminal/PanePlaceholder";
import { PaneToolbar } from "./terminal/PaneToolbar";
import type { PaneToolbarPlacement } from "../paneToolbarSlot";
import {
  loadTerminalPreviewMode,
  saveTerminalPreviewMode,
  TerminalTextPreview,
  type TerminalPreviewMode,
} from "./terminal/TerminalPreview";
import { bridge } from "../api";
import {
  defaultMobileTerminalShortcutRows,
  defaultMobileTerminalSideShortcuts,
  type MobileTerminalShortcutRows,
  type MobileTerminalSideShortcuts,
} from "../mobileTerminalShortcuts";
import { paneCanClose } from "../paneJump";
import { HerdrSetupCard } from "./HerdrSetupCard";
import { store, terminalNavigationLoading, useStoreSelector } from "../store";
import {
  appendToRetainedComposerDraft,
  clearTerminalComposerDrafts,
  insertIntoTerminalComposerDraft,
  readTerminalComposerDraft,
  readUncertainComposerSubmission,
  replaceTerminalComposerDraftRange,
  terminalComposerCloseWarning,
  terminalComposerDraftKey,
  terminalComposerDraftKeyCanPersist,
  terminalComposerDraftKeyIsActive,
  terminalComposerDraftPaneIds,
} from "../terminalComposer";
import {
  isPartialSubmissionError,
  isUncertainSubmissionError,
  PartialSubmissionError,
  preserveUncertainComposerSubmission,
  recordActiveUncertainComposerSubmission,
  submitTerminalComposerDraft,
  terminalComposerSend,
  UncertainSubmissionError,
} from "../terminalPaste";
import { agentKind } from "../agentKind";
import { useLayoutPreferences } from "../layoutPreferences";
import { useKeyboardKind } from "../hardwareKeyboard";
import type { EditorSpan } from "./promptEditor/metrics";
import {
  coarsePrimaryPointer,
  localEditorsAvailable,
  programmaticFocusAllowed,
} from "../localEditorPolicy";
import {
  setPromptEditorPaneOpen,
  usePromptEditorOpen,
  usePromptEditorTakesTyping,
} from "../promptEditorPreferences";
import { capturePromptTyping } from "./promptEditor/typingCapture";
import { useStartupSettled } from "../startupGate";
import { useLatencySampling } from "../latencyAuto";
import {
  type TerminalConnectionIdentity,
  terminalConnectionKey,
} from "../terminalConnection";
import { uploadTerminalImage } from "../terminalImageUpload";
import { TerminalImagePreviews } from "./terminal/TerminalImagePreviews";
import type { TerminalFileLinkMenuState } from "./TerminalFileLinkMenu";
import {
  createWorkspaceDialog,
  promptEditorPanel,
  shellEditorPanel,
  terminalComposerPanel,
  terminalConfirmDialog,
  terminalFileLinkMenuPanel,
  terminalMessageDialog,
} from "./lazyPanels";
import { LazyBoundary, LazyPendingStatus, Latched } from "./LazyBoundary";
import { directoryPreviewName } from "../filesystemPaths";
import type { TerminalTouchSelection } from "../terminalTouchSelection";
import {
  TerminalVoiceButton,
  TerminalVoicePanel,
  useTerminalVoiceTyping,
} from "./TerminalVoiceTyping";
import {
  TerminalRemoteMicButton,
  TerminalRemoteMicIndicator,
  useTerminalRemoteMic,
} from "./TerminalRemoteMic";
import { REMOTE_MIC_VOICE_KEY } from "../voice/remoteMicProtocol";
import {
  TerminalShortcutGrid,
  TerminalSideShortcuts,
  terminalShortcutActions,
  useTerminalModifiers,
} from "./terminal/TerminalShortcuts";
import { TerminalTouchSelectionBar } from "./terminal/TerminalTouchSelectionBar";
import { usePaneSwipe } from "./terminal/paneSwipe";
import { setTerminalZoom } from "../touchGestures";
import {
  focusTerminalEndpoint,
  measureTerminalFit,
  syncTerminalDisplay,
  type TerminalTouchLinkState,
  type TerminalViewSetters,
  type TerminalWorkspaceFileRequest,
  useDelayedFlag,
  useTerminalInput,
  useTerminalRefs,
} from "./terminal/terminalSession";
import { sendPromptKey } from "./terminal/terminalKeyboard";
import { queueTerminalCall, queueTerminalInput } from "../terminalInputBatcher";
import {
  useTerminalAppearance,
  useTerminalAttach,
  useTerminalBindings,
  useTerminalSession,
} from "./terminal/useTerminalSession";
import "./TerminalView.css";
import { useShallow } from "zustand/react/shallow";

export type { TerminalWorkspaceFileRequest };

// Surfaces a terminal opens on demand load with their first use, keeping
// the terminal chunk down to what first output and input need.
const TerminalComposer = terminalComposerPanel.Component;
const PromptEditor = promptEditorPanel.Component;
const ShellEditor = shellEditorPanel.Component;
const TerminalFileLinkMenu = terminalFileLinkMenuPanel.Component;
// Only read-only viewers open it, so the app shell never prefetches it.
const TerminalHistory = lazyPanel("terminal-history", () =>
  import("./terminal/TerminalHistory").then((module) => module.TerminalHistory),
).Component;
const CreateWorkspaceDialog = createWorkspaceDialog.Component;
const ConfirmDialog = terminalConfirmDialog.Component;
const Dialog = terminalMessageDialog.Component;

/** Keys that type nothing alone, so pressing them takes no control. */
const MODIFIER_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "AltGraph",
  "CapsLock",
]);
// Height of the floating touch controls at the pane's bottom, with margins.
const FLOATING_ACTIONS_CLEARANCE = 60;

// A switch that resolves within this window shows no spinner at all, which
// reads as an instant switch instead of a flash of loading chrome. Set well
// above the round trip a local attach actually takes: a spinner that appears
// and leaves again is more distracting than a terminal that stays briefly
// blank, and a switch is still perceived as immediate far past this point.
const TERMINAL_LOADING_SPINNER_DELAY_MS = 500;

function TerminalStatus({ children }: { children: ReactNode }) {
  return (
    <div className="terminal-loading" role="status" aria-live="polite">
      <span className="terminal-loading-dot" />
      <span>{children}</span>
    </div>
  );
}

/** A prop-controlled open flag that falls back to local state. */
function useOpenState(
  controlled: boolean | undefined,
  onChange: ((open: boolean) => void) | undefined,
) {
  const [local, setLocal] = useState(false);
  const setOpen = useCallback(
    (open: boolean) => {
      if (controlled === undefined) setLocal(open);
      onChange?.(open);
    },
    [controlled, onChange],
  );
  return [controlled ?? local, setOpen] as const;
}

export function TerminalView({
  paneId,
  terminalTheme,
  uiScale,
  fontFamily = "",
  showMobileKeys = true,
  mobileShortcuts = defaultMobileTerminalShortcutRows(),
  mobileSideShortcuts = defaultMobileTerminalSideShortcuts(),
  composerOpen: controlledComposerOpen,
  onComposerOpenChange,
  onOpenWorkspaceFile,
  agentView,
  closingPane,
  toolbar,
}: {
  paneId?: string;
  terminalTheme: TerminalTheme;
  uiScale: number;
  fontFamily?: string;
  showMobileKeys?: boolean;
  mobileShortcuts?: MobileTerminalShortcutRows;
  mobileSideShortcuts?: MobileTerminalSideShortcuts;
  composerOpen?: boolean;
  onComposerOpenChange?: (open: boolean) => void;
  onOpenWorkspaceFile?: (request: TerminalWorkspaceFileRequest) => void;
  /** Set for a pane with an agent session: its toolbar offers the switch. */
  agentView?: AgentPaneView;
  /** Set for the stage's active pane: its toolbar shows in the tab row. */
  toolbar?: PaneToolbarPlacement;
  /**
   * The pane as it was when it closed, while the stage animates it away:
   * the view keeps its last screen instead of switching to the empty state.
   */
  closingPane?: Pane;
}) {
  const s = useStoreSelector(
    useShallow((state) => ({
      activeConnectionId: state.activeConnectionId,
      defaultConnectionId: state.defaultConnectionId,
      connectionGeneration: state.connectionGeneration,
      connectionPaused: state.connectionPaused,
      connections: state.connections,
      layout: state.layout,
      panes: selectPanesWithoutActivity(state),
      selectedPaneId: state.selectedPaneId,
      status: state.status,
      terminalAttachEpoch: state.terminalAttachEpoch,
      endpointAvailability: state.endpointAvailability,
      tabs: state.tabs,
      // Before the first snapshot there is nothing to select yet.
      navigationLoading:
        terminalNavigationLoading(state) ||
        (state.lastRefresh === 0 && !state.connectionPaused),
      refreshed: state.lastRefresh > 0,
      noWorkspaces: state.workspaces.length === 0,
      error: state.error,
    })),
  );
  const terminalIdentity = useMemo<TerminalConnectionIdentity>(
    () => ({
      connectionId: s.activeConnectionId,
      generation: s.connectionGeneration,
    }),
    [s.activeConnectionId, s.connectionGeneration],
  );
  const serverRuntimeGeneration =
    s.connections.find(
      (connection) => connection.id === terminalIdentity.connectionId,
    )?.generation ?? null;
  const baseConnectionClient = useMemo(
    () =>
      bridge.connection(terminalIdentity.connectionId, serverRuntimeGeneration),
    [serverRuntimeGeneration, terminalIdentity],
  );
  const connectionScopeKey = terminalConnectionKey(terminalIdentity);
  const selectedPaneInLayout =
    s.selectedPaneId &&
    s.layout?.panes.some((p) => p.pane_id === s.selectedPaneId)
      ? s.selectedPaneId
      : null;
  const pane = closingPane
    ? closingPane
    : paneId
      ? (s.panes.find((p) => p.pane_id === paneId) ?? null)
      : (s.panes.find((p) => p.pane_id === selectedPaneInLayout) ??
        s.panes.find((p) => p.pane_id === s.layout?.focused_pane_id) ??
        null);
  const activePaneId =
    selectedPaneInLayout ?? s.layout?.focused_pane_id ?? null;
  const isActivePane = !!pane && (!paneId || pane.pane_id === activePaneId);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const control = usePaneControl(
    baseConnectionClient,
    pane?.pane_id,
    container,
    s.status === "connected" && !s.connectionPaused,
    s.terminalAttachEpoch,
  );
  const connectionClient = control.client;
  const assertInputAllowed = control.assertInputAllowed;
  const [uploadError, setUploadError] = useState("");
  const [fileLinkMenu, setFileLinkMenu] =
    useState<TerminalFileLinkMenuState | null>(null);
  const [touchLink, setTouchLink] = useState<TerminalTouchLinkState | null>(
    null,
  );
  const [workspaceDirectory, setWorkspaceDirectory] = useState<string | null>(
    null,
  );
  const [terminalLoading, setTerminalLoading] = useState(
    s.status === "connected" && !s.connectionPaused,
  );
  const [terminalAttachError, setTerminalAttachError] = useState("");
  const [pasteLoading, setPasteLoading] = useState(false);
  const [zoomBadge, setZoomBadge] = useState<number | null>(null);
  const [scrolledBack, setScrolledBack] = useState(false);
  const terminalLoadingSpinner = useDelayedFlag(
    terminalLoading,
    TERMINAL_LOADING_SPINNER_DELAY_MS,
  );
  const navigationLoadingSpinner = useDelayedFlag(
    s.navigationLoading,
    TERMINAL_LOADING_SPINNER_DELAY_MS,
  );
  const [attachRetry, setAttachRetry] = useState(0);
  const [touchHandles, setTouchHandles] = useState<
    TerminalTouchSelection["handles"]
  >([]);
  const [mobileKeysOpen, setMobileKeysOpen] = useState(false);
  const [closePaneRequested, setClosePaneRequested] = useState(false);
  // A read-only viewer's history scroll opens a local copy of the scrollback
  // (lines above the bottom to start at) instead of moving Herdr's view.
  const [historyLines, setHistoryLines] = useState<number | null>(null);
  useEffect(() => {
    const localScroll = control.localScroll;
    localScroll.current = (params) => {
      // On herdr-core the main screen scrolls locally anyway, and reading
      // history would scroll a full-screen program for every viewer.
      if (
        params.direction !== "up" ||
        connectionClient.supports?.("terminal_stream_continuous")
      )
        return;
      const lines = typeof params.lines === "number" ? params.lines : 3;
      setHistoryLines((open) => open ?? lines);
    };
    return () => {
      localScroll.current = null;
    };
  }, [connectionClient, control.localScroll]);
  // Mirrors refs.term as state so the attach effect re-runs when the terminal
  // is recreated: the session's disposal resets the attach state,
  // and without an instance change in the deps the attach effect would not
  // fire again, leaving the recreated terminal detached and blank.
  const [termInstance, setTermInstance] = useState<TerminalEngine | null>(null);
  const [following, setFollowing] = useState(false);
  const ui = useMemo<TerminalViewSetters>(
    () => ({
      setTermInstance,
      setFollowing,
      setFileLinkMenu,
      setTouchLink,
      setTouchHandles,
      setTerminalLoading,
      setTerminalAttachError,
      retryAttach: () => setAttachRetry((value) => value + 1),
      setPasteLoading,
      setUploadError,
      setZoomBadge,
      setScrolledBack,
    }),
    [],
  );
  usePaneSwipe(container);
  const canClosePane = !!pane && paneCanClose(s.panes, pane.pane_id);
  const splitTab =
    !!pane && s.panes.filter((item) => item.tab_id === pane.tab_id).length > 1;
  // The name the sidebar lists this session under.
  const paneName = pane ? terminalTitle(pane) : t("Terminal");
  const paneZoomed =
    s.layout?.zoomed === true && s.layout.focused_pane_id === pane?.pane_id;
  const composerInput = useRef<HTMLTextAreaElement | null>(null);
  const [composerOpen, setComposerOpen] = useOpenState(
    controlledComposerOpen,
    onComposerOpenChange,
  );
  const refs = useTerminalRefs({
    composerOpen,
    viewOnly: control.access.viewOnly,
    terminalTheme,
    uiScale,
    fontFamily,
  });
  const { desiredTerminal } = refs;
  refs.fontFamily.current = fontFamily;
  refs.composerOpen.current = composerOpen;
  // Voice typing goes straight into the pane; the composer keeps its own mic.
  /** Dictated text into the pane (or the prompt editor covering it). */
  const insertDictation = async (text: string, submit: boolean) => {
    // Dictation lands in the prompt editor's draft while it covers the
    // agent's box, so it is seen (and edited) before it is sent.
    const editorKey = refs.paneId.current
      ? terminalComposerDraftKey(
          s.activeConnectionId,
          s.connectionGeneration,
          refs.paneId.current,
        )
      : null;
    if (editorKey && refs.promptEditor.current?.visible()) {
      if (refs.promptEditor.current.insertText) {
        await refs.promptEditor.current.insertText(text, submit);
        return;
      }
      insertIntoTerminalComposerDraft(editorKey, text);
      if (submit)
        await submitTerminalComposerDraft(
          editorKey,
          readTerminalComposerDraft(editorKey),
          (draft) => submitTerminalComposer(draft, true),
        );
      return;
    }
    const targetPaneId = refs.paneId.current;
    const directKey = targetPaneId
      ? terminalComposerDraftKey(
          s.activeConnectionId,
          s.connectionGeneration,
          targetPaneId,
        )
      : null;
    try {
      assertInputAllowed();
      await submitTerminalComposer(text, submit, true);
    } catch (error) {
      if (isPartialSubmissionError(error)) {
        throw error instanceof PartialSubmissionError
          ? error
          : new PartialSubmissionError();
      }
      if (isUncertainSubmissionError(error)) {
        throw error instanceof UncertainSubmissionError
          ? error
          : new UncertainSubmissionError();
      }
      if (!directKey) throw error;
      let kept: boolean;
      if (terminalComposerDraftKeyIsActive(directKey)) {
        insertIntoTerminalComposerDraft(directKey, text);
        kept = true;
      } else {
        kept = appendToRetainedComposerDraft(directKey, text);
      }
      if (!kept) throw error;
      throw new Error(
        t("{error}. The dictation was kept in the composer draft.", {
          error: error instanceof Error ? error.message : String(error),
        }),
        { cause: error },
      );
    }
  };
  const voiceTyping = useTerminalVoiceTyping({
    onInsert: insertDictation,
    onError: (message) =>
      store.notify({
        kind: "error",
        message: t("Voice typing"),
        detail: message,
      }),
    keyboard: isActivePane && !control.access.viewOnly,
  });
  const { inputActive, closeTerminalInput, openTerminalInput } =
    useTerminalInput(refs);
  const modifiers = useTerminalModifiers();
  const sessionBindings = useTerminalBindings({
    container,
    client: connectionClient,
    identity: terminalIdentity,
    refs,
    ui,
    applyModifiers: modifiers.applyModifiers,
    applyKeyModifiers: modifiers.applyKeyModifiers,
    assertInputAllowed,
    takeControlOnInput: control.takeOverOnInput,
    closeTerminalInput,
    openTerminalInput,
  });
  const { focusTerminalSoon } = sessionBindings;
  const followLive = useCallback(
    () => refs.smoothScroll.current?.follow(true),
    [refs],
  );
  useLayoutEffect(() => {
    refs.linkRevision.current++;
    refs.term.current?.refresh();
    setFileLinkMenu(null);
    setWorkspaceDirectory(null);
    if (desiredTerminal.current !== (pane?.terminal_id ?? null))
      refs.presentation.current?.reset();
    refs.touchSelection.current?.reset();
    closeTerminalInput();
  }, [
    desiredTerminal,
    refs,
    closeTerminalInput,
    composerOpen,
    connectionClient,
    pane?.pane_id,
    pane?.terminal_id,
    pane?.workspace_id,
    pane?.tab_id,
    s.layout?.tab_id,
    uiScale,
    s.status,
    s.connectionPaused,
    s.terminalAttachEpoch,
    attachRetry,
    termInstance,
  ]);
  useLayoutEffect(() => {
    // Selecting a split is not new link content: preserve its mouse-down link.
    // Still end mobile input/selection and dismiss actions on focus changes.
    setFileLinkMenu(null);
    setWorkspaceDirectory(null);
    refs.touchSelection.current?.reset();
    closeTerminalInput();
  }, [closeTerminalInput, isActivePane, refs]);
  useLayoutEffect(() => {
    refs.viewOnly.current = control.access.viewOnly;
    if (!termInstance) return;
    if (control.access.viewOnly) {
      closeTerminalInput();
    } else if (!refs.inputActive.current) {
      closeTerminalInput(false);
    }
  }, [closeTerminalInput, control.access.viewOnly, refs, termInstance]);
  // A refused claim leaves viewOnly unchanged, including after a tap
  // opened the software keyboard while waiting for the server.
  useLayoutEffect(() => {
    if (control.error && control.access.viewOnly && refs.inputActive.current)
      closeTerminalInput();
  }, [closeTerminalInput, control.access.viewOnly, control.error, refs]);
  // What a take sends first: the grid this viewport fits, never applied
  // locally while the pane follows another device.
  control.viewport.current = () => {
    const term = refs.term.current;
    const terminalId = refs.attachedTerminal.current;
    const size =
      term && container && terminalId
        ? measureTerminalFit(term, container)
        : null;
    if (!size || !terminalId) return null;
    // The bridge keeps it as this viewer's viewport: the refit once the
    // take lands has nothing new to send.
    refs.resizeSync.current?.markAttached(size);
    return { terminal_id: terminalId, ...size };
  };
  // Only a full-screen or mouse-tracking program receives scrolls; a main
  // screen's scrollback is this viewer's own.
  control.programScrolls.current = () => {
    const term = refs.term.current;
    return (
      !!term &&
      (refs.presentation.current?.mouseReporting === true ||
        term.modes.mouseTrackingMode !== "none" ||
        term.buffer.active.type === "alternate")
    );
  };
  const { canResize, display } = control.access;
  refs.controlMode.current = !control.access.viewOnly;
  const ownsDisplay = display?.mine === true;
  useLayoutEffect(() => {
    refs.mayResize.current = canResize;
    refs.ownsDisplay.current = ownsDisplay;
    syncTerminalDisplay(sessionBindings);
    if (
      termInstance &&
      refs.followShared.current &&
      refs.desiredTerminal.current &&
      !refs.attachedTerminal.current &&
      !refs.attachingTerminal.current
    )
      ui.retryAttach();
  }, [canResize, ownsDisplay, refs, sessionBindings, termInstance, ui]);

  // A live mirror needs every frame for scrolling and input feedback.
  // Only an explicit text preview pauses the stream.
  const canPreviewText = following && !control.access.viewOnly;
  // Typing here while this person's other window controls the pane moves
  // control here. Only the person's own keys, IME and paste count: the
  // terminal's automatic replies to the application do not.
  const takeOverOnInput = control.takeOverOnInput;
  // The docked composer belongs to the pane too: typing there takes the
  // display, so the software keyboard it opens refits this device's grid
  // rather than scaling a mirror of another device's.
  const [composerRoot, setComposerRoot] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const roots = [container?.parentElement, composerRoot].filter(
      (root): root is HTMLElement => !!root,
    );
    const stops = roots.map((root) =>
      listenForPaneActivity(
        root,
        takeOverOnInput,
        (event) =>
          MODIFIER_KEYS.has(event.key) ||
          shortcutMatches(event, "terminal.remoteMic") ||
          shortcutMatches(event, "voice.pushToTalk"),
      ),
    );
    return () => {
      for (const stop of stops) stop();
    };
  }, [composerRoot, container, refs, takeOverOnInput]);
  const [previewMode, setPreviewMode] = useState<TerminalPreviewMode>(
    loadTerminalPreviewMode,
  );
  const [inputEpoch, setInputEpoch] = useState(0);
  const framesPaused = canPreviewText && previewMode === "text";
  useEffect(() => {
    if (refs.framesPaused.current === framesPaused) return;
    refs.framesPaused.current = framesPaused;
    const terminalId = refs.attachedTerminal.current;
    if (!terminalId) return;
    void connectionClient
      .call("terminal.stream", {
        terminal_id: terminalId,
        paused: framesPaused,
      })
      .catch(() => {});
  }, [connectionClient, framesPaused, refs]);
  const changePreviewMode = useCallback((mode: TerminalPreviewMode) => {
    saveTerminalPreviewMode(mode);
    setPreviewMode(mode);
  }, []);
  // The local editors: inline on any pointer, for writers. The
  // prompt editor covers agent panes, the shell command line the others.
  const { mobile } = useLayoutPreferences();
  const [coarsePointer] = useState(coarsePrimaryPointer);
  const localEditors = localEditorsAvailable(mobile, composerOpen);
  const promptAgent = agentKind(pane?.agent);
  const promptEditorKey = pane
    ? terminalComposerDraftKey(
        s.activeConnectionId,
        s.connectionGeneration,
        pane.pane_id,
      )
    : "";
  useEffect(() => {
    if (promptEditorKey && !control.access.viewOnly && !closingPane)
      openComposerDraft(promptEditorKey);
  }, [promptEditorKey, control.access.viewOnly, closingPane]);
  const promptEditorAvailable =
    !!pane &&
    promptAgent !== "unknown" &&
    localEditors &&
    !control.access.viewOnly &&
    !closingPane;
  useLatencySampling();
  const promptEditorOpen = usePromptEditorOpen(
    promptEditorKey,
    promptEditorAvailable,
  );
  const startupSettled = useStartupSettled();
  const showPromptEditor =
    promptEditorOpen && startupSettled && !!termInstance && !composerOpen;
  // Touch devices move focus for the user only with a hardware keyboard.
  const keyboardKind = useKeyboardKind();
  const focusAllowed = programmaticFocusAllowed(coarsePointer, keyboardKind);
  // The floating touch controls stand above a local editor that reaches the
  // bottom of the pane, where they would cover its text and buttons.
  const [editorSpan, setEditorSpan] = useState<EditorSpan | null>(null);
  const mainHeight =
    editorSpan && container?.parentElement
      ? container.parentElement.getBoundingClientRect().height
      : 0;
  const floatingActionsBottom =
    editorSpan && editorSpan.bottom > mainHeight - FLOATING_ACTIONS_CLEARANCE
      ? mainHeight - editorSpan.top + 8
      : null;
  // An editor hands its keys back to the terminal. On a touch device only
  // from a focused editor, and a hardware keyboard's keys also open the
  // terminal's input; with the on-screen keyboard the editor just lets go,
  // and the next tap decides where typing goes.
  const focusTerminal = useCallback(() => {
    const term = refs.term.current;
    if (!term) return;
    if (coarsePointer) {
      if (!refs.promptEditor.current?.hasFocus()) return;
      if (!focusAllowed) {
        const focused = document.activeElement;
        if (focused instanceof HTMLElement) focused.blur();
        return;
      }
      openTerminalInput(
        term,
        refs.composerOpen.current ||
          refs.touchSelection.current?.active === true,
      );
    }
    term.focus();
  }, [coarsePointer, focusAllowed, openTerminalInput, refs]);
  // The draft's Markdown images resolve against the pane's directory.
  const workspaceId = pane?.workspace_id;
  const paneCwd = pane?.cwd;
  const promptImageUrl = useCallback(
    (source: string) =>
      workspaceId && paneCwd
        ? promptDraftImageUrl(
            connectionClient,
            workspaceId,
            paneCwd,
            source,
            pane?.pane_id,
          )
        : null,
    [connectionClient, paneCwd, workspaceId, pane?.pane_id],
  );
  const setPromptEditorOpen = useCallback(
    (open: boolean) => {
      if (!open && refs.promptEditor.current?.hasFocus()) focusTerminal();
      setPromptEditorPaneOpen(promptEditorKey, open);
    },
    [focusTerminal, promptEditorKey, refs],
  );
  // Asked for by shortcut, the terminal keeps the keyboard until the editor
  // is used again.
  const terminalChosen = useRef(false);
  const takesTyping = usePromptEditorTakesTyping();
  const capturesTyping =
    takesTyping && isActivePane && promptEditorOpen && focusAllowed;
  const agentAsks = pane?.agent_status === "blocked";
  useEffect(() => {
    if (!capturesTyping || !termInstance) return;
    const listening = new AbortController();
    window.addEventListener(
      "focusin",
      ({ target }) => {
        if (target instanceof Element && target.closest(".prompt-editor"))
          terminalChosen.current = false;
      },
      { signal: listening.signal },
    );
    const draft = () => readTerminalComposerDraft(promptEditorKey);
    capturePromptTyping({
      terminal: termInstance.element,
      editor: () => refs.promptEditor.current,
      hasDraft: () => draft() !== "",
      append: (text) => {
        if (agentAsks || (!text && !draft())) return false;
        const end = draft().length;
        replaceTerminalComposerDraftRange(promptEditorKey, end, end, text);
        return true;
      },
      suspended: () =>
        terminalChosen.current ||
        refs.composerOpen.current ||
        keyboardOverlayOpen(),
      signal: listening.signal,
    });
    return () => listening.abort();
  }, [agentAsks, capturesTyping, promptEditorKey, refs, termInstance]);
  useEffect(() => {
    if (!isActivePane || !promptEditorAvailable) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const toggle = shortcutMatches(e, "promptEditor.toggle");
      if (!toggle && !shortcutMatches(e, "promptEditor.focus")) return;
      // Dialogs and menus own the keyboard while open.
      if (keyboardOverlayOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      const editor = refs.promptEditor.current;
      if (toggle) setPromptEditorOpen(!promptEditorOpen);
      else if (
        editor?.hasFocus() &&
        !refs.term.current?.scrollPresentation().backRows
      ) {
        terminalChosen.current = true;
        focusTerminal();
      } else if (!promptEditorOpen) {
        followLive();
        setPromptEditorOpen(true);
      } else editor?.focus(true);
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () =>
      window.removeEventListener("keydown", onKey, { capture: true });
  }, [
    focusTerminal,
    followLive,
    isActivePane,
    promptEditorAvailable,
    promptEditorOpen,
    refs,
    setPromptEditorOpen,
  ]);
  useLayoutEffect(() => {
    refs.onOpenWorkspaceFile.current = onOpenWorkspaceFile;
    if (
      refs.paneId.current !== pane?.pane_id ||
      refs.paneTerminalId.current !== pane?.terminal_id
    )
      refs.smoothScroll.current?.cancelWarm();
    refs.isActivePane.current = isActivePane;
    if (
      !isActivePane ||
      refs.paneId.current !== pane?.pane_id ||
      refs.paneTerminalId.current !== pane?.terminal_id ||
      composerOpen ||
      control.access.viewOnly ||
      s.connectionPaused ||
      s.status !== "connected" ||
      terminalAttachError
    )
      refs.echo.current?.hide();
    refs.workspaceId.current = pane?.workspace_id;
    refs.paneTerminalId.current = pane?.terminal_id;
    refs.paneId.current = pane?.pane_id;
    refs.agentPane.current = promptAgent !== "unknown";
    refs.agentPrompt.current =
      (promptAgent === "codex" ||
        promptAgent === "claude" ||
        promptAgent === "cursor" ||
        promptAgent === "grok" ||
        promptAgent === "gemini" ||
        promptAgent === "opencode" ||
        promptAgent === "pi") &&
      pane?.agent_status !== "blocked";
    refs.paneTabId.current = pane?.tab_id;
    refs.paneLayout.current = s.layout;
    refs.solo.current = control.solo;
    refs.idleClaude.current =
      promptAgent === "claude" &&
      pane?.agent_status !== "working" &&
      pane?.agent_status !== "blocked" &&
      !terminalLoading &&
      !pasteLoading &&
      !composerOpen &&
      !closingPane &&
      !framesPaused &&
      !terminalAttachError &&
      !s.connectionPaused &&
      s.status === "connected";
    refs.smoothScroll.current?.checkWarm();
  }, [
    refs,
    onOpenWorkspaceFile,
    isActivePane,
    composerOpen,
    control.access.viewOnly,
    control.solo,
    closingPane,
    terminalLoading,
    pasteLoading,
    framesPaused,
    s.connectionPaused,
    s.status,
    terminalAttachError,
    promptAgent,
    pane?.agent_status,
    pane?.workspace_id,
    pane?.terminal_id,
    pane?.pane_id,
    pane?.tab_id,
    s.layout,
  ]);
  const focusEndpoint = useCallback(() => {
    if (!refs.followShared.current && refs.attachedTerminal.current)
      focusTerminalEndpoint(connectionClient, refs.attachedTerminal.current);
  }, [connectionClient, refs]);
  useEffect(() => {
    if (isActivePane && canResize) focusEndpoint();
  }, [focusEndpoint, isActivePane, canResize, pane?.terminal_id]);
  useEffect(() => {
    if (!container || !isActivePane) return;
    // Observe the active pane *before* React's split selection capture.
    // That capture can commit a new active pane and install its listener
    // during the very same event. Only reassert an already-active cursor.
    const refocus = (event: PointerEvent) => {
      if (event.target instanceof Node && container.contains(event.target)) {
        focusEndpoint();
      }
    };
    window.addEventListener("pointerdown", refocus, true);
    return () => window.removeEventListener("pointerdown", refocus, true);
  }, [container, focusEndpoint, isActivePane]);
  useEffect(() => {
    if (isActivePane) focusTerminalSoon();
  }, [focusTerminalSoon, isActivePane]);
  const baseShortcuts = terminalShortcutActions(
    sessionBindings,
    modifiers,
    pane?.terminal_id,
    control.access.viewOnly,
    takeOverOnInput,
  );
  // The text preview refreshes soon after a key is sent.
  const shortcuts = framesPaused
    ? {
        ...baseShortcuts,
        run: (shortcut: Parameters<typeof baseShortcuts.run>[0]) => {
          baseShortcuts.run(shortcut);
          setInputEpoch((value) => value + 1);
        },
      }
    : baseShortcuts;
  const openPathInInspector = useCallback(
    (path: string, line?: number, location?: TerminalFileLinkMenuState) => {
      if (!connectionClient.isCurrent()) return;
      const workspaceId = refs.workspaceId.current;
      if (!workspaceId) {
        store.notify({
          kind: "error",
          message: t("Cannot browse file"),
          detail: t("No active workspace is available."),
        });
        return;
      }
      refs.onOpenWorkspaceFile.current?.({
        connectionId: terminalIdentity.connectionId,
        connectionGeneration: terminalIdentity.generation,
        workspaceId,
        paneId: refs.paneId.current ?? undefined,
        path,
        line,
        col: location?.col,
        end_line: location?.end_line,
        end_col: location?.end_col,
      });
    },
    [connectionClient, refs, terminalIdentity],
  );

  useTerminalSession(sessionBindings);
  // A closing pane keeps its last screen and attaches nothing again.
  useTerminalAttach(
    sessionBindings,
    termInstance,
    closingPane ? null : (pane?.terminal_id ?? null),
    {
      status: s.status,
      attachEpoch: s.terminalAttachEpoch,
      attachRetry,
      terminalTheme,
    },
  );
  useTerminalAppearance(sessionBindings, termInstance, {
    terminalTheme,
    uiScale,
    fontFamily,
  });

  const submitTerminalComposer = async (
    text: string,
    submit: boolean,
    preserveDirect = false,
  ) => {
    const targetPaneId = refs.paneId.current;
    const draftKey = targetPaneId
      ? terminalComposerDraftKey(
          s.activeConnectionId,
          s.connectionGeneration,
          targetPaneId,
        )
      : null;
    const checkTarget = () => {
      const live = store.get();
      if (
        !pane ||
        !connectionClient.isCurrent() ||
        live.activeConnectionId !== s.activeConnectionId ||
        live.connectionGeneration !== s.connectionGeneration ||
        pane.pane_id !== refs.paneId.current ||
        !live.panes.some(
          (p) =>
            p.pane_id === pane.pane_id &&
            p.terminal_id === pane.terminal_id &&
            p.terminal_created_ms === pane.terminal_created_ms,
        ) ||
        (refs.desiredTerminal.current ?? refs.paneTerminalId.current) !==
          pane.terminal_id
      )
        throw new Error(t("No active pane"));
      assertInputAllowed();
      if (draftKey && readUncertainComposerSubmission(draftKey)) {
        throw new Error(
          t(
            "Submission status is uncertain; check the terminal before retrying",
          ),
        );
      }
    };
    if (!targetPaneId) throw new Error(t("No active pane"));
    checkTarget();
    const send = terminalComposerSend(targetPaneId, text, submit);
    if (text !== "" && send.kind === "type" && !send.text && !send.enter) {
      throw new Error(t("Prompt contained no printable characters"));
    }
    if (
      "require_bracketed_paste" in send.request.params &&
      send.request.params.require_bracketed_paste &&
      connectionClient.supports?.("pane_send_input_paste_control") !== true
    ) {
      throw new Error(
        t(
          "Multiline insert requires a newer server with bracketed paste enforcement",
        ),
      );
    }
    const terminalId =
      refs.desiredTerminal.current ?? refs.paneTerminalId.current;
    // Hold one serial slot on this terminal for the whole submission so live
    // keystrokes cannot interleave with the atomic server transaction.
    const runOrdered = <T,>(call: () => Promise<T>) =>
      terminalId
        ? queueTerminalCall(connectionClient, terminalId, () => {
            checkTarget();
            return call();
          })
        : call();
    let mayHaveMutated = false;
    try {
      await runOrdered(async () => {
        if (send.kind === "type" && !send.text && !send.enter) return;
        // Send BOTH paste and single-line typed submissions in ONE atomic
        // server-side `pane.send_input` transaction so the bridge holds one
        // per-terminal lock across text, core fence, quiet gap, mode recheck,
        // and Enter across all clients.
        mayHaveMutated = true;
        try {
          const reply = (await connectionClient.call(
            send.request.method,
            send.request.params,
          )) as { type?: unknown; ok?: unknown } | null | undefined;
          if (
            !reply ||
            typeof reply !== "object" ||
            Array.isArray(reply) ||
            reply.ok === false ||
            reply.type !== "ok"
          ) {
            throw new UncertainSubmissionError();
          }
        } catch (error) {
          if (isPartialSubmissionError(error)) {
            throw new PartialSubmissionError();
          }
          if (isUncertainSubmissionError(error)) {
            // Record uncertainty synchronously BEFORE releasing the ordered
            // terminal queue slot so any queued follow-up send immediately
            // aborts pre-dispatch without overwriting held recovery data.
            if (draftKey) {
              if (preserveDirect) {
                preserveUncertainComposerSubmission(draftKey, text);
              } else {
                recordActiveUncertainComposerSubmission(draftKey);
              }
            }
            throw new UncertainSubmissionError();
          }
          throw error;
        }
      });
    } finally {
      if (framesPaused && mayHaveMutated) {
        setInputEpoch((value) => value + 1);
      }
    }
  };
  // Ctrl+M: speak through the host's mic into the agent's own voice input,
  // or, for agents without one, into Claude Code's transcript pasted here.
  const remoteMic = useTerminalRemoteMic({
    enabled:
      isActivePane &&
      !!pane?.terminal_id &&
      !control.access.viewOnly &&
      s.status === "connected" &&
      !s.connectionPaused,
    container,
    client: connectionClient,
    assertInputAllowed,
    terminalId: () =>
      refs.desiredTerminal.current ?? refs.paneTerminalId.current ?? null,
    pressVoiceKey: async (terminalId) => {
      assertInputAllowed();
      await queueTerminalCall(connectionClient, terminalId, () =>
        connectionClient.call("terminal.key", {
          terminal_id: terminalId,
          keys: [REMOTE_MIC_VOICE_KEY],
        }),
      );
    },
    // Claude Code listens itself; other panes get Claude Code's transcript.
    dictate: agentKind(pane?.agent) !== "claude",
    insertText: (text) => insertDictation(text, false),
    fallback: () => voiceTyping.toggle(),
    onError: (message) =>
      store.notify({
        kind: "error",
        message: t("Host microphone"),
        detail: message,
      }),
  });
  const recording =
    (voiceTyping.recording && voiceTyping.state.phase !== "starting") ||
    remoteMic.phase === "recording";
  useEffect(() => {
    if (recording) takeOverOnInput();
  }, [recording, takeOverOnInput]);
  const voiceTypingDisabledReason = control.access.viewOnly
    ? t("This terminal is view only")
    : s.status !== "connected" || s.connectionPaused || terminalAttachError
      ? t("The terminal is not connected")
      : null;

  // iOS requires focus inside the tap. Open the keyboard synchronously
  // even when re-enabling a muted pane. The client still blocks writes
  // until the claim is granted, and a refusal closes the keyboard above.
  const openDeviceKeyboard = () => {
    if (composerInput.current) {
      composerInput.current.focus({ preventScroll: true });
      return;
    }
    const term = refs.term.current;
    if (
      !term ||
      !connectionClient.isCurrent() ||
      control.access.readOnly ||
      desiredTerminal.current !== pane?.terminal_id
    )
      return;
    openTerminalInput(term, false);
    term.focus();
  };

  const uploadErrorDialog = (
    <Latched open={!!uploadError}>
      <Dialog
        open={!!uploadError}
        onOpenChange={(open) => {
          if (!open) setUploadError("");
        }}
        title={t("Upload Failed")}
        size="sm"
        role="alertdialog"
        footer={
          <Button
            variant="primary"
            size="md"
            autoFocus
            onClick={() => setUploadError("")}
          >
            {t("OK")}
          </Button>
        }
      >
        {uploadError}
      </Dialog>
    </Latched>
  );

  if (!pane) {
    // Only a settled empty state asks whether Herdr is installed: a failed
    // refresh, or a refreshed connection without workspaces. A new browser
    // window or tab waiting for its first snapshot or pane shows no check.
    const setupCheck =
      !s.connectionPaused &&
      s.activeConnectionId === s.defaultConnectionId &&
      (!!s.error ||
        (s.status === "connected" &&
          s.refreshed &&
          !s.navigationLoading &&
          s.noWorkspaces));
    const empty = (
      <div className="terminal-empty">
        <HerdrSetupCard key={connectionScopeKey} enabled={setupCheck}>
          {s.error ? (
            <div className="terminal-empty-stack" role="alert">
              <span>{s.error}</span>
              <Button variant="secondary" onClick={() => void store.refresh()}>
                {t("Retry")}
              </Button>
            </div>
          ) : s.navigationLoading ? (
            // Stay blank for the grace window rather than falling through to
            // the prompt below, which would read as "nothing is happening".
            navigationLoadingSpinner ? (
              <TerminalStatus>{t("Loading terminal")}</TerminalStatus>
            ) : null
          ) : (
            <span className="muted">
              {t("Select a workspace or agent to open its terminal.")}
            </span>
          )}
        </HerdrSetupCard>
      </div>
    );
    return (
      <>
        {/* Loading keeps the pane header's row the real pane will have. */}
        {s.navigationLoading ? (
          <PanePlaceholder>{empty}</PanePlaceholder>
        ) : (
          empty
        )}
        {uploadErrorDialog}
      </>
    );
  }

  const composerDraftKey = terminalComposerDraftKey(
    s.activeConnectionId,
    s.connectionGeneration,
    pane.pane_id,
  );
  const composerDraftWarning = terminalComposerCloseWarning(
    terminalComposerDraftPaneIds(s.activeConnectionId, s.connectionGeneration, [
      pane.pane_id,
    ]).length,
  );
  const selecting = touchHandles.length > 0;

  return (
    <>
      {fileLinkMenu
        ? createPortal(
            <LazyBoundary fallback={<LazyPendingStatus />}>
              <TerminalFileLinkMenu
                state={fileLinkMenu}
                client={connectionClient}
                onClose={() => setFileLinkMenu(null)}
                onPreview={openPathInInspector}
                onWorkspace={setWorkspaceDirectory}
              />
            </LazyBoundary>,
            document.body,
          )
        : null}
      <Latched open={workspaceDirectory !== null}>
        <CreateWorkspaceDialog
          open={workspaceDirectory !== null}
          initialCwd={workspaceDirectory ?? ""}
          initialName={directoryPreviewName(workspaceDirectory ?? "")}
          onClose={() => setWorkspaceDirectory(null)}
        />
      </Latched>
      {selecting ? (
        <TerminalTouchSelectionBar
          handles={touchHandles}
          touchLink={touchLink}
          refs={refs}
          onTouchLinkChange={setTouchLink}
          onFileLinkMenu={setFileLinkMenu}
          onCopyError={setUploadError}
        />
      ) : null}
      <PaneToolbar
        pane={pane}
        paneName={paneName}
        placement={closingPane ? undefined : toolbar}
        splitTab={splitTab}
        control={control}
        onTakeControl={focusTerminalSoon}
        remoteMicButton={
          !voiceTyping.active && !voiceTypingDisabledReason ? (
            <TerminalRemoteMicButton
              mic={remoteMic}
              className="pane-toolbar-action"
            />
          ) : null
        }
        voiceTyping={voiceTyping}
        voiceTypingDisabledReason={voiceTypingDisabledReason}
        paneZoomed={paneZoomed}
        canClosePane={canClosePane}
        endpointAvailable={!!s.endpointAvailability[pane.terminal_id]}
        onClosePane={() => setClosePaneRequested(true)}
        previewMode={previewMode}
        onPreviewModeChange={canPreviewText ? changePreviewMode : undefined}
        agentView={agentView}
        promptEditor={
          promptEditorAvailable
            ? {
                open: promptEditorOpen,
                toggle: () => setPromptEditorOpen(!promptEditorOpen),
              }
            : undefined
        }
      />
      <div className="terminal-shell">
        <div className="terminal-main">
          {/* The follow scale edits classList, so React owns only this attribute. */}
          <div
            ref={setContainer}
            className="terminal-view"
            data-preview={framesPaused ? "text" : undefined}
          />
          {/* Shown by CSS while the followed grid does not fit this screen. */}
          {following &&
          !framesPaused &&
          !control.access.readOnly &&
          control.access.protectedUntil <= Date.now() ? (
            <Button
              className="terminal-fit-chip"
              variant="secondary"
              data-tooltip={
                control.access.display?.name
                  ? t(
                      "Controlled by {device}. Take control and fit the terminal to this screen.",
                      {
                        device: control.access.display.name,
                      },
                    )
                  : t("Take control and fit the terminal to this screen")
              }
              disabled={control.busy}
              onMouseDown={keepFocus}
              onClick={() => void control.takeControl()}
            >
              <Scaling size={12} aria-hidden="true" />
              {t("Fit here")}
            </Button>
          ) : null}
          {pane &&
          promptAgent === "unknown" &&
          localEditors &&
          !control.access.viewOnly &&
          startupSettled &&
          termInstance &&
          !composerOpen &&
          !framesPaused ? (
            <LazyBoundary>
              <ShellEditor
                key={promptEditorKey}
                client={connectionClient}
                paneId={pane.pane_id}
                draftKey={promptEditorKey}
                term={termInstance}
                terminalTheme={terminalTheme}
                active={isActivePane}
                focusAllowed={focusAllowed}
                controlRef={refs.promptEditor}
                onFocusTerminal={focusTerminal}
                onFollowLive={followLive}
                onSpanChange={setEditorSpan}
                onForward={(data) => {
                  const terminalId =
                    refs.desiredTerminal.current ?? pane.terminal_id;
                  if (terminalId)
                    queueTerminalInput(
                      connectionClient,
                      new TextEncoder().encode(data),
                      terminalId,
                    );
                }}
              />
            </LazyBoundary>
          ) : null}
          {termInstance && pane?.workspace_id && !framesPaused ? (
            <TerminalImagePreviews
              key={promptEditorKey}
              pastedImages={refs.pastedImages}
              term={termInstance}
              client={connectionClient}
              workspaceId={pane.workspace_id}
              paneId={pane.pane_id}
              onOpen={(path) =>
                onOpenWorkspaceFile?.({
                  connectionId: terminalIdentity.connectionId,
                  connectionGeneration: terminalIdentity.generation,
                  workspaceId: pane.workspace_id,
                  paneId: pane.pane_id,
                  path,
                })
              }
            />
          ) : null}
          {showPromptEditor && termInstance ? (
            <LazyBoundary>
              <PromptEditor
                key={promptEditorKey}
                draftKey={promptEditorKey}
                agent={promptAgent}
                agentStatus={pane?.agent_status}
                term={termInstance}
                terminalTheme={terminalTheme}
                active={isActivePane}
                coarsePointer={coarsePointer}
                focusAllowed={focusAllowed}
                enterSends={!coarsePointer || keyboardKind === "hardware"}
                dockOnly={framesPaused}
                imageUrl={promptImageUrl}
                controlRef={refs.promptEditor}
                onSubmit={(text) => submitTerminalComposer(text, true)}
                onFollowLive={followLive}
                onForward={(key) => {
                  sendPromptKey(termInstance, key);
                  if (framesPaused && key.kind !== "release")
                    setInputEpoch((value) => value + 1);
                }}
                onPage={(direction) => sessionBindings.scrollPage(direction)}
                onUploadImage={async (file) => {
                  assertInputAllowed();
                  return uploadTerminalImage(connectionClient, file, {
                    allowBackgroundCompletion:
                      terminalComposerDraftKeyCanPersist(composerDraftKey),
                  });
                }}
                onError={(message) =>
                  store.notify({
                    kind: "error",
                    message: t("Prompt editor"),
                    detail: message,
                  })
                }
                onClose={() => setPromptEditorOpen(false)}
                onFocusTerminal={focusTerminal}
                onSpanChange={setEditorSpan}
              />
            </LazyBoundary>
          ) : null}
          {zoomBadge !== null ? (
            <Button
              className="terminal-zoom-badge"
              variant="secondary"
              aria-label={t("Reset terminal zoom, currently {zoom}%", {
                zoom: zoomBadge,
              })}
              onClick={() => {
                setZoomBadge(null);
                setTerminalZoom(1);
              }}
            >
              {zoomBadge}%
            </Button>
          ) : null}
          {scrolledBack ? (
            <Button
              variant="secondary"
              className="terminal-live-button"
              style={
                editorSpan
                  ? { bottom: mainHeight - editorSpan.top + 8 }
                  : undefined
              }
              onClick={() => {
                followLive();
                focusTerminalSoon();
              }}
            >
              <ArrowDownToLine size={14} aria-hidden="true" />
              {t("Back to live")}
            </Button>
          ) : null}
          {historyLines !== null && refs.term.current ? (
            <LazyBoundary fallback={<LazyPendingStatus />}>
              <TerminalHistory
                client={connectionClient}
                paneId={pane.pane_id}
                live={refs.term.current}
                follow={refs.followShared.current}
                lines={historyLines}
                onClose={() => {
                  setHistoryLines(null);
                  focusTerminalSoon();
                }}
              />
            </LazyBoundary>
          ) : null}
          {framesPaused ? (
            <TerminalTextPreview
              client={connectionClient}
              paneId={pane.pane_id}
              inputEpoch={inputEpoch}
            />
          ) : null}
          {!selecting &&
          !control.access.readOnly &&
          ((!composerOpen && isActivePane) || voiceTyping.active) ? (
            <div
              className="terminal-mobile-input-actions"
              aria-label={t("Terminal input")}
              style={
                floatingActionsBottom === null
                  ? undefined
                  : { bottom: floatingActionsBottom }
              }
            >
              {!voiceTyping.active && !voiceTypingDisabledReason ? (
                <TerminalRemoteMicButton mic={remoteMic} iconSize={20} />
              ) : null}
              <TerminalVoiceButton
                voice={voiceTyping}
                iconSize={20}
                disabledReason={voiceTypingDisabledReason}
              />
              {!composerOpen && isActivePane ? (
                <IconButton
                  variant="secondary"
                  label={t("Open device keyboard")}
                  icon={<Keyboard size={20} />}
                  aria-pressed={inputActive}
                  disabled={
                    s.status !== "connected" ||
                    s.connectionPaused ||
                    !!terminalAttachError ||
                    control.access.viewOnly
                  }
                  onMouseDown={keepFocus}
                  onClick={openDeviceKeyboard}
                />
              ) : null}
            </div>
          ) : null}
          <TerminalVoicePanel voice={voiceTyping} />
          <TerminalRemoteMicIndicator mic={remoteMic} />
          {!selecting &&
          showMobileKeys &&
          !control.access.readOnly &&
          mobileSideShortcuts.some((shortcut) => shortcut !== null) ? (
            <TerminalSideShortcuts
              slots={mobileSideShortcuts}
              shortcuts={shortcuts}
            />
          ) : null}
          {control.error ? (
            <div className="pane-control-error" role="alert">
              {control.error}
            </div>
          ) : null}
          {s.connectionPaused ? (
            <TerminalStatus>{t("Connection paused")}</TerminalStatus>
          ) : terminalAttachError ? (
            <div
              className="terminal-loading is-error"
              role="alert"
              aria-live="assertive"
            >
              <span>{terminalAttachError}</span>
            </div>
          ) : terminalLoadingSpinner ? (
            <TerminalStatus>{t("Loading terminal")}</TerminalStatus>
          ) : pasteLoading ? (
            <div className="terminal-paste-progress" role="status">
              <span className="terminal-loading-dot" />
              {t("Pasting...")}
            </div>
          ) : null}
        </div>
        {!selecting &&
        showMobileKeys &&
        !control.access.readOnly &&
        mobileShortcuts.some((row) =>
          row.some((shortcut) => shortcut !== null),
        ) ? (
          <TerminalShortcutGrid
            rows={mobileShortcuts}
            open={mobileKeysOpen}
            onToggle={() => setMobileKeysOpen((value) => !value)}
            shortcuts={shortcuts}
          />
        ) : null}
        {composerOpen ? (
          <div className="terminal-composer-activity" ref={setComposerRoot}>
            <LazyBoundary fallback={<LazyPendingStatus />}>
              <TerminalComposer
                textareaRef={composerInput}
                key={composerDraftKey}
                imageUrl={promptImageUrl}
                draftKey={composerDraftKey}
                shortcutRows={mobileShortcuts}
                onRunShortcut={shortcuts.run}
                shortcutDisabledReason={shortcuts.disabledReason}
                onClose={() => setComposerOpen(false)}
                onSubmit={submitTerminalComposer}
                onUploadImage={async (file) => {
                  assertInputAllowed();
                  return uploadTerminalImage(connectionClient, file, {
                    allowBackgroundCompletion:
                      terminalComposerDraftKeyCanPersist(composerDraftKey),
                  });
                }}
                onError={(message) =>
                  store.notify({
                    kind: "error",
                    message: t("Terminal composer failed"),
                    detail: message,
                  })
                }
              />
            </LazyBoundary>
          </div>
        ) : null}
      </div>
      <Latched open={closePaneRequested}>
        <ConfirmDialog
          open={closePaneRequested}
          onOpenChange={setClosePaneRequested}
          title={t("Close Terminal")}
          message={`${t("Close this terminal pane?")}${composerDraftWarning}`}
          confirmLabel={t("Close")}
          tone="danger"
          onConfirm={() => {
            clearTerminalComposerDrafts(
              s.activeConnectionId,
              s.connectionGeneration,
              [pane.pane_id],
            );
            store.closePane(pane.pane_id);
          }}
        />
      </Latched>
      {uploadErrorDialog}
    </>
  );
}
