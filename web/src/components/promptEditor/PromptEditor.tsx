import { uiScaleFactor } from "../../appearance";
import { keepFocus } from "../ui/keepFocus";
import { editorClip, useEditorScroll } from "./editorScroll";
import { useEditorKeyboard } from "./editorKeyboard";
import { promptEditorTakesKey } from "./typingCapture";
import {
  editorBounds,
  type EditorSpan,
  liftOffset,
  measureTerminal,
  observeTerminalGeometry,
  sameTerminalMetrics,
  type TerminalMetrics,
  undimmedLine,
  useEditorSpan,
} from "./metrics";
import type { TerminalEngine, TerminalTheme } from "../../terminalEngine";
import { CornerDownLeft, X } from "lucide-react";
import {
  type CSSProperties,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { AgentKind } from "../../agentKind";
import { t } from "../../i18n";
import {
  type PromptEditorPlacement,
  promptEditorFrame,
  scanPromptBox,
  agentInputHasText,
  agentSuggestion,
  screenShowsSelection,
} from "termglide/agents";
import { decidePromptEditor, livePromptRows } from "../../promptEditorDecision";
import type { TerminalKey } from "../../../../shared/terminalKey";
import {
  createPromptEditorKeys,
  type PromptEditorKeyState,
} from "../../promptEditorKeys";
import { shortcutFromEvent } from "../../shortcutBindings";
import {
  getShortcutSnapshot,
  shortcutLabel,
  shortcutTitle,
} from "../../shortcutPreferences";
import { editorMayTakeFocus } from "../../localEditorPolicy";
import {
  clipboardImageFiles,
  readTerminalComposerDraft,
} from "../../terminalComposer";
import {
  dismissUncertainComposerSubmission,
  restoreUncertainComposerSubmission,
  submitTerminalComposerDraft,
} from "../../terminalPaste";
import { IconButton } from "../ui/IconButton";
import { frameCoalescer } from "../../utils";
import { PromptSurface, usePromptDraft } from "./promptDraft";
import type { PromptEditorFont, PromptEditorSurfaceProps } from "./surface";
import "./PromptEditor.css";
import { pastePromptImages } from "./draftImages";
import {
  createPromptPasteQueue,
  pastePromptText,
  type PromptPasteSource,
} from "./promptPaste";
import { ComposerImages } from "../ComposerImages";

// Frames can arrive at display rate; the agent's box moves far less often.
const SCAN_INTERVAL_MS = 100;
// Text the agent shows in its own box must stay this long to take over, and
// a send (whose paste passes through the box) holds that off for a while.
const AGENT_TEXT_SETTLE_MS = 250;
const SEND_GRACE_MS = 1500;
const SEND_ABSENT_GRACE_MS = 250;
const EXIT_COMMAND = /^\/(?:exit|quit|q)\b/i;
// The thumbnail strip of attached images (ComposerImages.css).
const IMAGE_STRIP_HEIGHT = 72;
// The agent's own prompt glyph in the gutter, where it drew it.
const PROMPT_MARKERS: Partial<Record<AgentKind, string>> = {
  claude: "❯",
  codex: "›",
  cursor: "→",
  grok: "❯",
};

/** How TerminalView reaches the editor of its pane. */
export type PromptEditorControl = {
  /** Only explicit focus or typing may bring a scrolled-away editor back. */
  focus(followLive?: boolean): boolean;
  hasFocus(): boolean;
  /** Owns the live prompt, even in scrollback. False for agent menus/dialogs. */
  visible(): boolean;
  /** Shows a prompt that the agent suggests. */
  suggests?(): boolean;
  paste?(source: PromptPasteSource): Promise<void>;
  insertText?(text: string, submit: boolean): Promise<void>;
};

export type PromptEditorProps = {
  draftKey: string;
  agent: AgentKind;
  /** Herdr's agent status for the pane (`blocked` while it asks for input). */
  agentStatus: string | undefined;
  term: TerminalEngine;
  terminalTheme: TerminalTheme;
  /** The pane is the selected one; only it takes focus. */
  active: boolean;
  /** Touch first: a plain textarea and a send button. */
  coarsePointer: boolean;
  /** Focus may move on the user's behalf (see programmaticFocusAllowed). */
  focusAllowed: boolean;
  /** Enter sends; false with an on-screen keyboard, whose Return has no Shift. */
  enterSends: boolean;
  /** The pane shows a text preview instead of the screen: dock at the bottom. */
  dockOnly: boolean;
  /** Where local Markdown images in the draft load from. */
  imageUrl?: (source: string) => string | null;
  controlRef: RefObject<PromptEditorControl | null>;
  onSubmit: (text: string) => Promise<void>;
  onForward: (key: TerminalKey) => void;
  onPage: (direction: "up" | "down") => void;
  onUploadImage: (file: File) => Promise<string>;
  onError: (message: string) => void;
  onClose: () => void;
  onFocusTerminal: () => void;
  onFollowLive: () => void;
  /** What the editor covers in the pane, or null while hidden. */
  onSpanChange: (span: EditorSpan | null) => void;
};

/** Rows `from`..`to` with dim cells (agent placeholder hints) blanked. */
function undimmedRows(
  term: TerminalEngine,
  from: number,
  to: number,
): string[] {
  const buffer = term.buffer.active;
  const rows: string[] = [];
  for (let row = from; row <= to; row++)
    rows[row] = undimmedLine(buffer.getLine(buffer.viewportY + row));
  return rows;
}

function samePlacement(a: PromptEditorPlacement, b: PromptEditorPlacement) {
  if (a.mode !== b.mode) return false;
  if (a.mode !== "overlay" || b.mode !== "overlay") return true;
  return (
    a.region.top === b.region.top &&
    a.region.bottom === b.region.bottom &&
    a.region.inputTop === b.region.inputTop &&
    a.region.inputBottom === b.region.inputBottom &&
    a.region.leftCol === b.region.leftCol &&
    a.region.rightCol === b.region.rightCol &&
    a.region.markerCol === b.region.markerCol &&
    a.region.textCol === b.region.textCol &&
    a.region.rightPadCols === b.region.rightPadCols
  );
}

/** "Ctrl+↵" or "⌘↵" for the composer send shortcut. */
function sendKeys() {
  const keys = shortcutLabel("composer.send").split(" / ")[0];
  return keys.replace(/Enter/g, "↵").replace(/^Cmd\+/, "⌘");
}

/**
 * A local prompt editor laid over a coding agent's own input box. Typing is
 * instant because draft saves happen in the background. On slow
 * links every keystroke into the agent's box would wait for a round trip and
 * a repaint. The terminal grid is scanned as frames arrive to find the box;
 * the editor covers it in the terminal's font and colours, grows upward with
 * the draft (lifting the terminal so the newest output stays above it),
 * hides while the agent shows a menu or dialog (so keys reach it), and docks
 * at the bottom for agents without a detector.
 */
export function PromptEditor({
  draftKey,
  agent,
  agentStatus,
  term,
  terminalTheme,
  active,
  coarsePointer,
  enterSends,
  focusAllowed,
  dockOnly,
  imageUrl,
  controlRef,
  onSubmit,
  onForward,
  onPage,
  onUploadImage,
  onError,
  onClose,
  onFocusTerminal,
  onFollowLive,
  onSpanChange,
}: PromptEditorProps) {
  const draft = usePromptDraft({
    editorOpen: active,
    draftKey,
    imageUrl,
    onUploadImage,
    onError,
  });
  const { text, submissionPending, uploadCount, surfaceRef, composingRef } =
    draft;
  const strip = draft.rich ? [] : draft.strip;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [placement, setPlacement] = useState<PromptEditorPlacement>({
    mode: "hidden",
  });
  const [liveMarker, setLiveMarker] = useState("");
  const [metrics, setMetrics] = useState<TerminalMetrics | null>(null);
  const [contentHeight, setContentHeight] = useState(0);
  /** What the agent suggests to send next. Its own box is under the editor. */
  const [suggestion, setSuggestion] = useState("");
  const boxSeen = useRef(false);
  const liftedPx = useRef(0);
  const sentAt = useRef(Number.NEGATIVE_INFINITY);
  const [enqueuePaste] = useState(createPromptPasteQueue);
  const afterComposition = useRef<(() => void)[]>([]);
  const follow = () => {
    if (term.scrollPresentation().backRows) onFollowLive();
  };
  const focusSurface = () => {
    follow();
    const root = rootRef.current;
    if (!root) return;
    // The browser must be able to focus the surface synchronously, before
    // the first keystroke's default action. The clip stays in place.
    root.style.visibility = "visible";
    surfaceRef.current?.focus();
    root.style.visibility = "";
  };
  const paste = (source: PromptPasteSource) => {
    draft.surface.onUse();
    focusSurface();
    return enqueuePaste(source, async (contents) => {
      if (composingRef.current)
        await new Promise<void>((resolve) =>
          afterComposition.current.push(resolve),
        );
      const surface = surfaceRef.current;
      if (!surface) return;
      if (typeof contents === "string") pastePromptText(surface, contents);
      else {
        const files = contents.map((blob) =>
          blob instanceof File
            ? blob
            : new File([blob], "clipboard-image.png", {
                type: blob.type || "image/png",
              }),
        );
        void pastePromptImages(draftKey, files, onUploadImage, surface).catch(
          (error) =>
            onError(
              error instanceof Error ? error.message : t("Image upload failed"),
            ),
        );
      }
    });
  };
  // The pane asks for a choice: an empty draft passes choice keys to it.
  const selection = useRef(false);
  const anchor = useRef<{
    term: TerminalEngine;
    agent: AgentKind;
    cols: number;
    rows: number;
    dockOnly: boolean;
  } | null>(null);

  // Scan the grid for the agent's box as frames land, and follow resizes.
  useEffect(() => {
    const host = rootRef.current?.parentElement ?? null;
    const remeasure = () => {
      const measured = measureTerminal(term, host, liftedPx.current);
      setMetrics((current) =>
        sameTerminalMetrics(current, measured) ? current : measured,
      );
    };
    const geometry = frameCoalescer(remeasure);
    let timer: number | null = null;
    let scheduledAt = Number.POSITIVE_INFINITY;
    let last = 0;
    let agentTextSince: number | null = null;
    let back = !!term.scrollPresentation().backRows;
    const scan = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      scheduledAt = Number.POSITIVE_INFINITY;
      const now = performance.now();
      last = now;
      const live = livePromptRows(term);
      if (!live && !dockOnly) {
        back = true;
        const previous = anchor.current;
        if (
          previous?.term !== term ||
          previous.agent !== agent ||
          previous.cols !== term.cols ||
          previous.rows !== term.rows ||
          previous.dockOnly !== dockOnly ||
          agentStatus === "blocked"
        ) {
          anchor.current = null;
          boxSeen.current = false;
          setPlacement((current) =>
            current.mode === "hidden" ? current : { mode: "hidden" },
          );
          setSuggestion("");
        }
        return;
      }
      const rows = live ?? [];
      anchor.current = {
        term,
        agent,
        cols: term.cols,
        rows: term.rows,
        dockOnly,
      };
      const cursor = term.currentRenderState?.()?.cursor;
      const result = dockOnly
        ? ({ state: "unsupported" } as const)
        : scanPromptBox(agent, rows, term.cols, {
            cursorRow: cursor?.row ?? term.buffer.active.cursorY,
            cursorVisible: cursor ? Boolean(cursor.visible) : undefined,
          });
      // Text in the agent's own box yields to it once it has stayed a
      // moment, and never right after a send, whose paste briefly shows there.
      let agentText = false;
      let suggested = "";
      if (result.state === "box") {
        boxSeen.current = true;
        const {
          inputTop,
          inputBottom,
          leftCol = 0,
          markerCol = 0,
        } = result.region;
        setLiveMarker(rows[inputTop]?.[leftCol + markerCol]?.trim() ?? "");
        const undimmed = undimmedRows(term, inputTop, inputBottom);
        agentText = agentInputHasText(
          undimmed,
          result.region,
          term.buffer.active.cursorX,
        );
        if (agent === "claude" && agentStatus !== "working")
          suggested = agentSuggestion(rows, undimmed, result.region);
      }
      setSuggestion(suggested);
      agentTextSince = agentText ? (agentTextSince ?? now) : null;
      // Scrolling can put a previous approval directly above Claude's
      // current rule. Match the live prompt/echo scanner's menu boundary.
      const menu = screenShowsSelection(
        rows,
        result.state === "box" &&
          (agent === "claude" || result.region.rightPadCols === 2)
          ? result.region.inputTop - 1
          : -1,
      );
      const settleAt =
        agentTextSince === null
          ? now
          : Math.max(
              agentTextSince + AGENT_TEXT_SETTLE_MS,
              sentAt.current + SEND_GRACE_MS,
            );
      // An in-flight send can last longer than the echo grace period.
      if (settleAt > now)
        schedule(Number.isFinite(settleAt) ? settleAt : now + SCAN_INTERVAL_MS);
      if (
        result.state === "absent" &&
        now < sentAt.current + SEND_ABSENT_GRACE_MS &&
        agentStatus !== "blocked" &&
        !menu
      ) {
        schedule(now + SCAN_INTERVAL_MS);
        return;
      }
      const decision = decidePromptEditor({
        scan: result,
        boxSeen: boxSeen.current,
        agentHasText: agentText && settleAt <= now,
        status: agentStatus,
        menu,
      });
      selection.current = decision.selection;
      const next = decision.placement;
      setPlacement((current) =>
        samePlacement(current, next) ? current : next,
      );
    };
    const schedule = (deadline = last + SCAN_INTERVAL_MS) => {
      if (scheduledAt <= deadline) return;
      if (timer !== null) window.clearTimeout(timer);
      scheduledAt = deadline;
      timer = window.setTimeout(
        scan,
        Math.max(0, deadline - performance.now()),
      );
    };
    const scanNow = () => {
      scan();
      remeasure();
    };
    scanNow();
    let wasAlternate = term.buffer.active.type === "alternate";
    const parsed = term.onWriteParsed(() => {
      const isAlternate = term.buffer.active.type === "alternate";
      if (wasAlternate && !isAlternate) {
        // Leaving the alternate screen means a full-screen TUI (e.g. Grok
        // Build) exited back to the shell; drop the overlay immediately.
        wasAlternate = false;
        sentAt.current = Number.NEGATIVE_INFINITY;
        scan();
        return;
      }
      wasAlternate = isAlternate;
      schedule();
    });
    const scroll = term.onScroll(() => {
      const wasBack = back;
      back = !!term.scrollPresentation().backRows;
      if (wasBack && !back) scan();
    });
    const stopGeometry = observeTerminalGeometry(
      term,
      host,
      scanNow,
      geometry.request,
    );
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      parsed.dispose();
      scroll.dispose();
      stopGeometry();
      geometry.cancel();
    };
  }, [agent, agentStatus, dockOnly, term]);

  const hidden = placement.mode === "hidden";

  // A menu took the agent's box: hand its keys to the terminal, and take
  // them back when the box returns if the terminal still has them.
  const handedToTerminal = useRef(false);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (hidden) {
      if (root?.contains(document.activeElement)) {
        handedToTerminal.current = true;
        onFocusTerminal();
      }
      return;
    }
    if (!handedToTerminal.current) return;
    handedToTerminal.current = false;
    if (
      editorMayTakeFocus(
        document.activeElement,
        document.body,
        term.element,
        focusAllowed,
      )
    )
      surfaceRef.current?.focus();
  }, [focusAllowed, hidden, onFocusTerminal, surfaceRef, term]);

  // The active pane's editor takes over from the terminal once it first
  // shows; a touch device without a hardware keyboard waits for a tap.
  const visible = !hidden && !!metrics;
  const shown = useRef(false);
  useLayoutEffect(() => {
    if (!visible || !active || shown.current) return;
    shown.current = true;
    if (
      editorMayTakeFocus(
        document.activeElement,
        document.body,
        term.element,
        focusAllowed,
      )
    )
      surfaceRef.current?.focus();
  }, [active, focusAllowed, surfaceRef, term, visible]);

  useLayoutEffect(() => {
    controlRef.current = {
      focus: (followLive) => {
        if (!visible || !surfaceRef.current) return false;
        if (followLive) focusSurface();
        else {
          if (term.scrollPresentation().backRows) return false;
          surfaceRef.current.focus();
        }
        // False sends the caller on to the terminal rather than leave the
        // keyboard with nothing.
        const focused = document.activeElement;
        return (
          !!focused &&
          focused !== rootRef.current &&
          !!rootRef.current?.contains(focused)
        );
      },
      hasFocus: () => !!rootRef.current?.contains(document.activeElement),
      visible: () => visible,
      suggests: () => !!suggestion,
      paste,
    };
  });
  useEffect(
    () => () => {
      controlRef.current = null;
    },
    [controlRef],
  );

  const send = async () => {
    if (composingRef.current) return;
    try {
      await submitTerminalComposerDraft(
        draftKey,
        readTerminalComposerDraft(draftKey),
        async (draft) => {
          const exiting = EXIT_COMMAND.test(draft.trim());
          sentAt.current = exiting
            ? Number.NEGATIVE_INFINITY
            : Number.POSITIVE_INFINITY;
          try {
            await onSubmit(draft);
          } finally {
            sentAt.current = exiting
              ? Number.NEGATIVE_INFINITY
              : performance.now();
          }
        },
      );
    } catch (error) {
      onError(
        error instanceof Error ? error.message : t("Failed to send input"),
      );
    }
  };
  const [keys] = useState(createPromptEditorKeys);
  useEffect(() => {
    window.addEventListener("blur", keys.reset);
    return () => window.removeEventListener("blur", keys.reset);
  }, [keys]);
  const onKey = (
    event: KeyboardEvent,
    empty: boolean,
    state: PromptEditorKeyState,
  ) => {
    const action = keys.keyDown(event, {
      ...state,
      composing: composingRef.current,
      working: agentStatus === "working",
      // Pending images count as content even if Backspace just removed the
      // last letter. Never forward Enter to the pane during the upload.
      empty,
      uploadPending: uploadCount > 0,
      bindings: getShortcutSnapshot().preset.bindings,
      enterSends,
      selection: selection.current,
      suggestion: !!suggestion,
    });
    if (!action) {
      // A key copied by capturePromptTyping already woke the surface.
      if (
        event.isTrusted &&
        term.scrollPresentation().backRows &&
        promptEditorTakesKey(event, "terminal", false)
      )
        onFollowLive();
      return false;
    }
    if (action.type === "newline" || action.type === "suggestion") follow();
    if (action.type === "send") void send();
    else if (action.type === "newline")
      surfaceRef.current?.insertText("\n", "newline");
    else if (action.type === "suggestion")
      surfaceRef.current?.insertText(suggestion);
    else if (action.type === "forward") {
      if (
        action.key.key === "Char" &&
        ((action.key.mods ?? 0) & 2) !== 0 &&
        (action.key.char === "c" || action.key.char === "d")
      ) {
        sentAt.current = Number.NEGATIVE_INFINITY;
      }
      onForward(action.key);
    } else if (action.type === "page") onPage(action.direction);
    return true;
  };
  const frame =
    metrics &&
    promptEditorFrame(
      placement,
      metrics.rows,
      // Allow rounding on an empty line and preserve room for search panels.
      !text && contentHeight <= metrics.rowHeight * 1.5
        ? 1
        : Math.max(1, Math.ceil((contentHeight - 1) / metrics.rowHeight)),
      strip.length
        ? Math.ceil((IMAGE_STRIP_HEIGHT * uiScaleFactor()) / metrics.rowHeight)
        : 0,
    );
  const font: PromptEditorFont = {
    family: metrics?.fontFamily ?? term.cssFontFamily,
    size: metrics?.fontSize ?? term.options.fontSize,
    lineHeight: metrics?.rowHeight ?? 17,
  };
  const surfaceProps: PromptEditorSurfaceProps = {
    ...draft.surface,
    onCompositionChange: (active) => {
      if (active) follow();
      draft.surface.onCompositionChange(active);
      if (!active) {
        const waiting = afterComposition.current.splice(0);
        if (waiting.length)
          requestAnimationFrame(() => {
            for (const resume of waiting) resume();
          });
      }
    },
    placeholder: suggestion || t("Write a prompt for the agent"),
    label: t("Prompt editor"),
    font,
    onKey,
    onContentHeight: setContentHeight,
  };

  const bounds =
    metrics &&
    frame &&
    editorBounds(
      metrics,
      frame.top * metrics.rowHeight,
      frame.rows * metrics.rowHeight,
      frame.leftCol,
      frame.rightCol,
    );
  let style: CSSProperties | undefined;
  if (metrics && frame && bounds) {
    style = {
      ...bounds,
      "--prompt-editor-row": `${metrics.rowHeight}px`,
      "--prompt-editor-cell": `${metrics.cellWidth}px`,
      "--prompt-editor-marker-left": `${frame.markerCol * metrics.cellWidth}px`,
      "--prompt-editor-text-left": `${frame.textCol * metrics.cellWidth}px`,
      "--prompt-editor-right-pad": `${frame.rightPadCols * metrics.cellWidth}px`,
      "--prompt-editor-pad-top": `${frame.padTop * metrics.rowHeight}px`,
      "--prompt-editor-pad-bottom": `${frame.padBottom * metrics.rowHeight}px`,
      "--prompt-editor-font-size": `${font.size}px`,
      "--prompt-editor-bg": terminalTheme.background,
      "--prompt-editor-fg": terminalTheme.foreground,
      "--prompt-editor-caret": terminalTheme.cursor,
      "--prompt-editor-selection": terminalTheme.selectionBackground,
      ...Object.fromEntries(
        (["red", "green", "yellow", "blue", "magenta", "cyan"] as const).map(
          (name) => [`--prompt-editor-${name}`, terminalTheme[name]],
        ),
      ),
      fontFamily: font.family,
    } as CSSProperties;
  }
  const scrolledOff = useEditorScroll(term, rootRef, metrics, liftedPx, {
    row: placement.mode === "overlay" ? placement.region.top : null,
    end: frame ? frame.top + frame.rows : 0,
    top: bounds?.top ?? 0,
    height: bounds?.height ?? 0,
    lift:
      metrics && frame && !dockOnly
        ? liftOffset(frame.lift, metrics.rowHeight, metrics.dpr)
        : 0,
  });
  useEditorKeyboard(
    term.element,
    active && visible && !!bounds,
    bounds ? bounds.top + bounds.height : 0,
  );
  useEditorSpan(
    !scrolledOff && bounds ? bounds.top : null,
    bounds?.height ?? 0,
    onSpanChange,
  );
  const uncertain = draft.uncertainSubmission;

  const busy = uploadCount > 0 || submissionPending;
  const status =
    uncertain !== null
      ? t("Submission status is uncertain; check the terminal before retrying")
      : uploadCount > 0
        ? t("Uploading image…")
        : submissionPending
          ? t("Sending…")
          : enterSends
            ? `↵ ${t("Send")} · ⇧↵ ${t("New line")}`
            : `${sendKeys()} ${t("Send")}`;
  const hint =
    suggestion && !text && !busy && !uncertain && !coarsePointer
      ? `⇥ ${t("Use suggestion")}`
      : status;
  const marker =
    (placement.mode === "overlay" && liveMarker) ||
    PROMPT_MARKERS[agent] ||
    ">";

  const editor = (
    <div
      ref={rootRef}
      className="prompt-editor"
      onBlurCapture={keys.reset}
      onBeforeInputCapture={coarsePointer ? follow : undefined}
      onPasteCapture={(event) => {
        if ((event.target as HTMLElement).closest(".cm-panels")) return;
        const files = clipboardImageFiles(event.clipboardData);
        const contents = files.length
          ? files
          : event.clipboardData.getData("text/plain");
        if (!contents) return;
        event.preventDefault();
        event.stopPropagation();
        void paste(contents);
      }}
      onDragOverCapture={(event) => {
        if (
          Array.from(event.dataTransfer.items).some((item) =>
            item.type.startsWith("image/"),
          )
        )
          event.preventDefault();
      }}
      onDropCapture={(event) => {
        const files = Array.from(event.dataTransfer.files).filter((file) =>
          file.type.startsWith("image/"),
        );
        if (!files.length) return;
        event.preventDefault();
        event.stopPropagation();
        void paste(files);
      }}
      onKeyUpCapture={(event) => {
        const release = keys.keyUp(event.nativeEvent);
        if (release) onForward(release);
      }}
      onKeyDown={(event) => {
        // The search panel and toolbar are outside the editing surface.
        if (event.ctrlKey && shortcutFromEvent(event.nativeEvent) === "Ctrl+S")
          event.preventDefault();
      }}
      role="group"
      aria-label={t("Prompt editor")}
      data-mode={placement.mode}
      data-images={strip.length > 0 || undefined}
      hidden={!visible}
      style={style}
    >
      <span className="prompt-editor-marker" aria-hidden="true">
        {marker}
      </span>
      <div className="prompt-editor-body">
        <PromptSurface rich={draft.rich} {...surfaceProps} />
      </div>
      <ComposerImages imageUrl={imageUrl} images={strip} />
      <div className="prompt-editor-actions">
        <span
          className="prompt-editor-hint"
          aria-live="polite"
          data-busy={busy || undefined}
        >
          {hint}
        </span>
        {uncertain ? (
          <>
            <button
              type="button"
              className="prompt-editor-action prompt-editor-text-action"
              onMouseDown={keepFocus}
              onClick={() => restoreUncertainComposerSubmission(draftKey)}
            >
              {t("Restore draft")}
            </button>
            <button
              type="button"
              className="prompt-editor-action prompt-editor-text-action"
              onMouseDown={keepFocus}
              onClick={() => dismissUncertainComposerSubmission(draftKey)}
            >
              {t("Dismiss")}
            </button>
          </>
        ) : null}
        {coarsePointer ? (
          // The on-screen keyboard has no send shortcut: its Return breaks
          // the line, so touch gets a button. The buttons keep focus in the
          // editor (and the keyboard up) on mousedown, not pointerdown:
          // WebKit drops a tap's click when its pointerdown is cancelled.
          <IconButton
            className="prompt-editor-action"
            label={shortcutTitle(
              t("Send draft to the terminal"),
              "composer.send",
            )}
            tooltip={false}
            icon={<CornerDownLeft size={12} />}
            disabled={busy || !!uncertain || !text.trim()}
            onMouseDown={keepFocus}
            onClick={() => void send()}
          />
        ) : null}
        <IconButton
          className="prompt-editor-action"
          label={shortcutTitle(t("Hide prompt editor"), "promptEditor.toggle")}
          tooltip={false}
          icon={<X size={12} />}
          onMouseDown={keepFocus}
          onClick={onClose}
        />
      </div>
    </div>
  );
  return (
    <div className="terminal-editor-clip" style={editorClip(metrics)}>
      {editor}
    </div>
  );
}
