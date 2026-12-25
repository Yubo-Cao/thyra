import { uiScaleFactor } from "../../appearance";
import { keepFocus } from "../ui/keepFocus";
import {
  type EditorSpan,
  measureTerminal,
  observeTerminalGeometry,
  sameTerminalMetrics,
  type TerminalMetrics,
  undimmedLine,
  useEditorSpan,
  useTerminalLift,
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
import { decidePromptEditor } from "../../promptEditorDecision";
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
// The thumbnail strip of attached images (ComposerImages.css).
const IMAGE_STRIP_HEIGHT = 72;
// The agent's own prompt glyph in the gutter, where it drew it.
const PROMPT_MARKERS: Partial<Record<AgentKind, string>> = {
  claude: "❯",
  codex: "›",
  cursor: "→",
};

/** How TerminalView reaches the editor of its pane. */
export type PromptEditorControl = {
  /** Focuses the editor; false while it is hidden. */
  focus(): boolean;
  hasFocus(): boolean;
  /** Shown over the pane (not hidden for an agent menu). */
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
  /** What the editor covers in the pane, or null while hidden. */
  onSpanChange: (span: EditorSpan | null) => void;
};

function visibleRows(term: TerminalEngine): string[] {
  const buffer = term.buffer.active;
  const rows: string[] = [];
  for (let row = 0; row < term.rows; row++)
    rows.push(
      buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "",
    );
  return rows;
}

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
  const [metrics, setMetrics] = useState<TerminalMetrics | null>(null);
  const [contentHeight, setContentHeight] = useState(0);
  /** What the agent suggests to send next. Its own box is under the editor. */
  const [suggestion, setSuggestion] = useState("");
  const boxSeen = useRef(false);
  const liftedPx = useRef(0);
  const sentAt = useRef(Number.NEGATIVE_INFINITY);
  const [enqueuePaste] = useState(createPromptPasteQueue);
  const afterComposition = useRef<(() => void)[]>([]);
  const paste = (source: PromptPasteSource) => {
    draft.surface.onUse();
    surfaceRef.current?.focus();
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
    const scan = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      scheduledAt = Number.POSITIVE_INFINITY;
      const now = performance.now();
      last = now;
      const rows = visibleRows(term);
      const result = dockOnly
        ? ({ state: "unsupported" } as const)
        : scanPromptBox(agent, rows, term.cols);
      // Text in the agent's own box yields to it once it has stayed a
      // moment, and never right after a send, whose paste briefly shows there.
      let agentText = false;
      let suggested = "";
      if (result.state === "box") {
        boxSeen.current = true;
        const { inputTop, inputBottom } = result.region;
        const undimmed = undimmedRows(term, inputTop, inputBottom);
        agentText = agentInputHasText(undimmed, result.region);
        if (agent === "claude" && agentStatus !== "working")
          suggested = agentSuggestion(rows, undimmed, result.region);
      }
      setSuggestion(suggested);
      agentTextSince = agentText ? (agentTextSince ?? now) : null;
      const menu = screenShowsSelection(rows);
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
        now < sentAt.current + SEND_GRACE_MS &&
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
    const parsed = term.onWriteParsed(() => schedule());
    const stopGeometry = observeTerminalGeometry(
      term,
      host,
      scanNow,
      geometry.request,
    );
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      parsed.dispose();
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
      focus: () => {
        if (hidden || !surfaceRef.current) return false;
        surfaceRef.current.focus();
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
          sentAt.current = Number.POSITIVE_INFINITY;
          try {
            await onSubmit(draft);
          } finally {
            sentAt.current = performance.now();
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
    if (!action) return false;
    if (action.type === "send") void send();
    else if (action.type === "newline")
      surfaceRef.current?.insertText("\n", "newline");
    else if (action.type === "suggestion")
      surfaceRef.current?.insertText(suggestion);
    else if (action.type === "forward") onForward(action.key);
    else if (action.type === "page") onPage(action.direction);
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

  let style: CSSProperties | undefined;
  if (metrics && frame) {
    const leftCol = frame.leftCol ?? 0;
    const rightCol = Math.min(
      metrics.cols - 1,
      frame.rightCol ?? metrics.cols - 1,
    );
    const boxCols = Math.max(1, rightCol - leftCol + 1);
    const leftInset = leftCol * metrics.cellWidth;
    style = {
      left: metrics.left + leftInset,
      top: metrics.top + frame.top * metrics.rowHeight,
      width: Math.min(
        boxCols * metrics.cellWidth,
        Math.max(0, metrics.width - leftInset),
      ),
      height: frame.rows * metrics.rowHeight,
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
  // Rows grown above the agent's box push its newest output up, not under.
  useTerminalLift(
    term,
    visible && frame && !dockOnly ? frame.lift : 0,
    metrics?.rowHeight ?? 0,
    liftedPx,
  );
  useEditorSpan(
    visible && metrics && frame ? (style?.top as number) : null,
    frame && metrics ? frame.rows * metrics.rowHeight : 0,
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
  const marker = PROMPT_MARKERS[agent] ?? ">";

  return (
    <div
      ref={rootRef}
      className="prompt-editor"
      onBlurCapture={keys.reset}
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
}
