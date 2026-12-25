import { composerComposition } from "../composerPersistence";
import { thyraLocalStorage } from "../browserStorage";
import {
  shortcutMatches,
  shortcutTitle,
  useShortcutPreferences,
} from "../shortcutPreferences";
import {
  CircleHelp,
  CornerDownLeft,
  CornerDownRight,
  ImagePlus,
  Keyboard,
  Mic,
  MicOff,
  X,
} from "lucide-react";
import {
  type CSSProperties,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  type MobileTerminalShortcut,
  mobileTerminalShortcutOption,
} from "../mobileTerminalShortcuts";
import {
  appendToRetainedComposerDraft,
  clipboardImageFiles,
  commitTextComposition,
  composerImageInDraft,
  insertIntoTerminalComposerDraft,
  readTerminalComposerDraft,
  readTerminalComposerSelection,
  replaceTerminalComposerDraftRange,
  terminalComposerDraftKeyIsActive,
  uploadTerminalComposerImages,
  writeTerminalComposerDraft,
  writeTerminalComposerSelection,
} from "../terminalComposer";
import {
  dismissUncertainComposerSubmission,
  restoreUncertainComposerSubmission,
  submitTerminalComposerDraft,
} from "../terminalPaste";
import { useTerminalComposerDraft } from "../useTerminalComposerDraft";
import { msg, t } from "../i18n";
import { PASSWORD_MANAGER_IGNORE } from "../passwordManagerIgnore";
import { useVoiceDictation } from "../voice/useVoiceDictation";
import { Button } from "./ui/Button";
import { Dialog } from "./ui/Dialog";
import { IconButton } from "./ui/IconButton";
import { TextArea } from "./ui/TextArea";
import "./TerminalComposer.css";
import { ComposerImages, useComposerImages } from "./ComposerImages";
import {
  type DictationSpan,
  dictationCleanupEdit,
  extendDictationSpan,
} from "../voice/dictationSpan";
import { voiceCleanupMode } from "../voice/voicePreferences";

const TERMINAL_COMPOSER_HELP = msg(
  "Draft multiline text with your phone’s native editor before sending it. Adding an image inserts its uploaded path and may dismiss the keyboard; tap the editor to reopen it.",
);
const TERMINAL_COMPOSER_SHORTCUTS_OPEN_STORAGE_KEY =
  "terminalComposerShortcutsOpen";

/**
 * Bottom-docked mobile terminal composer. A plain textarea owns all editing
 * (IME, dictation, selection, autocorrect, multiline paste) and text only
 * reaches the PTY when the user explicitly chooses Insert or Send, which
 * sidesteps the xterm helper-textarea races described in the IME recovery
 * code. Drafts are written through to the shared store so pane switches and
 * virtual-keyboard resizes never lose text.
 *
 * The configurable mobile shortcut keys live at the top of the dock so the
 * composer is the single mobile control surface. The textarea only receives
 * focus when the user taps it or enables input, so opening the composer does not unexpectedly
 * summon the virtual keyboard or hide other mobile controls.
 *
 * Images arrive through clipboard paste or the file picker, upload once, and
 * land in the draft as plain paths at the caret; they reach the terminal only
 * through an explicit Insert or Send like any other text.
 */
export function TerminalComposer({
  textareaRef,
  draftKey,
  imageUrl,
  shortcutRows,
  onRunShortcut,
  shortcutDisabledReason,
  onClose,
  onSubmit,
  onUploadImage,
  onError,
}: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  draftKey: string;
  imageUrl: (source: string) => string | null;
  shortcutRows: (MobileTerminalShortcut | null)[][];
  onRunShortcut: (shortcut: MobileTerminalShortcut) => void;
  shortcutDisabledReason?: (shortcut: MobileTerminalShortcut) => string | null;
  onClose: () => void;
  onSubmit: (text: string, submit: boolean) => Promise<void>;
  onUploadImage: (file: File) => Promise<string>;
  onError: (message: string) => void;
}) {
  useShortcutPreferences();
  const {
    text,
    setText,
    submissionPending,
    uploadCount,
    uncertainSubmission: uncertain,
  } = useTerminalComposerDraft(draftKey);
  const images = useComposerImages(draftKey);
  const [helpOpen, setHelpOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(
    () =>
      thyraLocalStorage.getItem(
        TERMINAL_COMPOSER_SHORTCUTS_OPEN_STORAGE_KEY,
      ) !== "false",
  );
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  useEffect(() => () => composerComposition(draftKey, false), [draftKey]);
  const focusSelectionAfterInsertRef = useRef(false);
  const activeDraftKeyRef = useRef(draftKey);
  activeDraftKeyRef.current = draftKey;

  // Autosize within the CSS max-height. Growing needs only one measurement;
  // collapsing to measure forces an extra layout per keystroke, so do that
  // only when the text got shorter.
  const autosizedLengthRef = useRef(0);
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const shrank = text.length < autosizedLengthRef.current;
    autosizedLengthRef.current = text.length;
    if (shrank) textarea.style.height = "0px";
    else if (textarea.scrollHeight <= textarea.clientHeight) return;
    textarea.style.height = `${textarea.scrollHeight}px`;
  }, [text, textareaRef]);

  // Restore the shared selection after a programmatic insertion. The shared
  // value belongs to the draft key, so an upload started by an older mount can
  // place its path at the current mount's completion-time caret.
  useEffect(() => {
    const textarea = textareaRef.current;
    const selection = readTerminalComposerSelection(draftKey);
    const shouldFocus = focusSelectionAfterInsertRef.current;
    focusSelectionAfterInsertRef.current = false;
    if (!textarea || !selection) return;
    if (shouldFocus && !helpOpen) textarea.focus({ preventScroll: true });
    // Typing already leaves the caret here; resetting it anyway disturbs
    // mobile autocorrect and IME composition on every keystroke.
    if (
      textarea.selectionStart === selection.start &&
      textarea.selectionEnd === selection.end
    )
      return;
    textarea.setSelectionRange(selection.start, selection.end);
  }, [draftKey, helpOpen, text, textareaRef]);

  // No visualViewport lift here: app/viewport.tsx owns keyboard geometry and exposes
  // the measured inset through shared CSS variables.
  const updateText = (textarea: HTMLTextAreaElement) => {
    setText(textarea.value);
    writeTerminalComposerDraft(draftKey, textarea.value);
    writeTerminalComposerSelection(
      draftKey,
      textarea.selectionStart,
      textarea.selectionEnd,
    );
  };

  const insertAtCaret = (targetDraftKey: string, insertion: string) => {
    if (!terminalComposerDraftKeyIsActive(targetDraftKey)) {
      appendToRetainedComposerDraft(targetDraftKey, insertion);
      return;
    }
    const textarea =
      activeDraftKeyRef.current === targetDraftKey ? textareaRef.current : null;
    focusSelectionAfterInsertRef.current = textarea !== null;
    insertIntoTerminalComposerDraft(
      targetDraftKey,
      insertion,
      textarea?.selectionStart,
      textarea?.selectionEnd,
    );
  };

  // Dictation lands verbatim as each segment is recognized; on stop the whole
  // session is rewritten once by the cleanup model, unless the user has since
  // edited that text.
  const dictationRef = useRef<{ key: string; span: DictationSpan | null }>({
    key: draftKey,
    span: null,
  });
  const voice = useVoiceDictation({
    onStart: () => {
      dictationRef.current = { key: draftKey, span: null };
    },
    onText: (spoken, join) => {
      const key = dictationRef.current.key;
      const textarea =
        activeDraftKeyRef.current === key ? textareaRef.current : null;
      const draft = readTerminalComposerDraft(key);
      const stored = readTerminalComposerSelection(key);
      const start = Math.min(
        textarea?.selectionStart ?? stored?.start ?? draft.length,
        draft.length,
      );
      const end = Math.max(
        start,
        Math.min(textarea?.selectionEnd ?? stored?.end ?? start, draft.length),
      );
      const insertion = join(draft.slice(0, start), spoken);
      if (!insertion) return;
      // No focus: summoning the phone keyboard mid-dictation hides the dock.
      if (!replaceTerminalComposerDraftRange(key, start, end, insertion))
        return;
      dictationRef.current.span = extendDictationSpan(
        dictationRef.current.span,
        start,
        insertion,
      );
    },
    // `final` is the whole dictation re-recognized with full context; it
    // replaces the segment-by-segment text, tidied when cleanup is on.
    onFinish: async (tidy, final) => {
      const { key, span } = dictationRef.current;
      dictationRef.current.span = null;
      if (!span || span.broken) return;
      const spoken = (final ?? span.text).trim();
      if (!spoken) return;
      const mode = voiceCleanupMode();
      let replacement = spoken;
      if (tidy && mode !== "off") {
        try {
          replacement = await tidy(spoken, mode);
        } catch (error) {
          onError(
            t("Cleanup failed; kept the dictation. {error}", {
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      }
      if (replacement.trim() === span.text.trim()) return;
      const edit = dictationCleanupEdit(
        readTerminalComposerDraft(key),
        span,
        replacement,
      );
      if (edit)
        replaceTerminalComposerDraftRange(key, edit.start, edit.end, edit.text);
      else
        onError(t("The draft changed while tidying; kept the raw dictation."));
    },
    onError,
  });

  const uploadAndInsert = async (files: File[]) => {
    try {
      await uploadTerminalComposerImages(
        draftKey,
        files,
        onUploadImage,
        insertAtCaret,
      );
    } catch (error) {
      onError(
        error instanceof Error ? error.message : t("Image upload failed"),
      );
    }
  };

  const committingRef = useRef(false);
  const submit = async (sendEnter: boolean, commitComposition = false) => {
    // A second press while the IME is still committing the first.
    if (committingRef.current) return;
    let draft = text;
    if (composingRef.current) {
      // The IME owns Enter while it composes; only the buttons commit.
      if (!commitComposition) return;
      // Android keyboards keep the word being typed in composition until a
      // space follows. Leaving the field makes the IME commit it as shown;
      // a desktop IME may do so just after the blur, so wait for it rather
      // than send the unconverted pre-edit text.
      const textarea = textareaRef.current;
      if (textarea) {
        committingRef.current = true;
        try {
          await commitTextComposition(textarea, () => composingRef.current);
        } finally {
          committingRef.current = false;
        }
        // The pane changed while waiting: this draft is no longer shown.
        if (activeDraftKeyRef.current !== draftKey) return;
        composingRef.current = false;
        updateText(textarea);
        draft = textarea.value;
      } else {
        composingRef.current = false;
      }
      composerComposition(draftKey, false);
    }
    try {
      await submitTerminalComposerDraft(draftKey, draft, (draft) =>
        onSubmit(draft, sendEnter),
      );
    } catch (error) {
      onError(
        error instanceof Error ? error.message : t("Failed to send input"),
      );
    } finally {
      textareaRef.current?.focus({ preventScroll: true });
    }
  };

  const keepTextareaFocus = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.currentTarget.blur();
  };

  const busy = submissionPending || uploadCount > 0;
  const submitDisabled = !text || busy || !!uncertain;
  const hasShortcuts = shortcutRows.some((row) =>
    row.some((shortcut) => shortcut !== null),
  );
  const shortcutColumns = Math.max(1, ...shortcutRows.map((row) => row.length));

  return (
    <>
      <div
        className="terminal-composer"
        role="dialog"
        aria-label={t("Terminal composer")}
      >
        {uncertain ? (
          <div className="terminal-composer-uncertain" role="status">
            <span>
              {t(
                "Submission status is uncertain; check the terminal before retrying",
              )}
            </span>
            <Button
              variant="secondary"
              onMouseDown={keepTextareaFocus}
              onClick={() => restoreUncertainComposerSubmission(draftKey)}
            >
              {t("Restore draft")}
            </Button>
            <Button
              variant="secondary"
              onMouseDown={keepTextareaFocus}
              onClick={() => dismissUncertainComposerSubmission(draftKey)}
            >
              {t("Dismiss")}
            </Button>
          </div>
        ) : null}
        {hasShortcuts && shortcutsOpen ? (
          <div
            className="terminal-composer-shortcuts"
            style={
              {
                "--mobile-shortcut-columns": shortcutColumns,
              } as CSSProperties
            }
            aria-label={t("Terminal shortcuts")}
          >
            {shortcutRows.map((row, rowIndex) => (
              <div
                className="terminal-composer-shortcut-row"
                key={`composer-shortcut-row-${rowIndex}`}
              >
                {row.map((shortcut, slotIndex) => {
                  if (!shortcut) {
                    return (
                      <span
                        className="terminal-composer-shortcut-spacer"
                        aria-hidden="true"
                        key={`composer-shortcut-${rowIndex}-${slotIndex}`}
                      />
                    );
                  }
                  const option = mobileTerminalShortcutOption(shortcut.action);
                  return (
                    <Button
                      variant="secondary"
                      className="terminal-mobile-key"
                      aria-label={t("Send {key}", {
                        key: option ? t(option.label) : shortcut.label,
                      })}
                      onMouseDown={keepTextareaFocus}
                      disabled={!!shortcutDisabledReason?.(shortcut)}
                      title={
                        shortcutDisabledReason?.(shortcut) ??
                        (option ? t(option.label) : shortcut.label)
                      }
                      onClick={() => onRunShortcut(shortcut)}
                      key={shortcut.id}
                    >
                      {shortcut.label}
                    </Button>
                  );
                })}
              </div>
            ))}
          </div>
        ) : null}
        <TextArea
          ref={textareaRef}
          fullWidth
          textareaClassName="terminal-composer-input"
          value={text}
          rows={1}
          placeholder={t("Compose input for the terminal…")}
          autoComplete="off"
          {...PASSWORD_MANAGER_IGNORE}
          aria-label={t("Terminal input draft")}
          onChange={(e) => updateText(e.currentTarget)}
          onSelect={(e) =>
            writeTerminalComposerSelection(
              draftKey,
              e.currentTarget.selectionStart,
              e.currentTarget.selectionEnd,
            )
          }
          onCompositionStart={() => {
            composingRef.current = true;
            composerComposition(draftKey, true);
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
            composerComposition(draftKey, false);
          }}
          onPaste={(e) => {
            const images = clipboardImageFiles(e.clipboardData);
            // No image on the clipboard: let the native text paste proceed.
            if (images.length === 0) return;
            e.preventDefault();
            void uploadAndInsert(images);
          }}
          onKeyDown={(e) => {
            if (
              !e.nativeEvent.isComposing &&
              !composingRef.current &&
              shortcutMatches(e.nativeEvent, "composer.send")
            ) {
              e.preventDefault();
              void submit(true);
            }
          }}
        />
        <ComposerImages
          imageUrl={imageUrl}
          images={images.filter((image) => composerImageInDraft(image, text))}
        />
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            // Reset so picking the same file again still fires change.
            e.target.value = "";
            if (files.length > 0) void uploadAndInsert(files);
          }}
        />
        <div className="terminal-composer-actions">
          <IconButton
            size="md"
            label={t("Close composer")}
            icon={<X size={15} />}
            onMouseDown={keepTextareaFocus}
            onClick={onClose}
          />
          {hasShortcuts ? (
            <IconButton
              size="md"
              className="terminal-composer-shortcuts-toggle"
              label={
                shortcutsOpen
                  ? t("Hide terminal shortcuts")
                  : t("Show terminal shortcuts")
              }
              tooltip={
                shortcutsOpen ? t("Hide shortcuts") : t("Show shortcuts")
              }
              icon={<Keyboard size={15} />}
              aria-expanded={shortcutsOpen}
              onMouseDown={keepTextareaFocus}
              onClick={() => {
                const open = !shortcutsOpen;
                thyraLocalStorage.setItem(
                  TERMINAL_COMPOSER_SHORTCUTS_OPEN_STORAGE_KEY,
                  String(open),
                );
                setShortcutsOpen(open);
              }}
            />
          ) : null}
          <IconButton
            size="md"
            label={t("Add an image")}
            icon={<ImagePlus size={15} />}
            disabled={busy}
            onMouseDown={keepTextareaFocus}
            onClick={() => fileInputRef.current?.click()}
          />
          <IconButton
            size="md"
            className={`terminal-composer-voice ${
              voice.state.phase === "speaking" ? "is-speaking" : ""
            }`}
            style={{ "--voice-level": voice.state.level } as CSSProperties}
            label={
              voice.active ? t("Stop voice input") : t("Start voice input")
            }
            icon={voice.active ? <MicOff size={15} /> : <Mic size={15} />}
            aria-pressed={voice.active}
            disabled={
              voice.state.phase === "stopping" ||
              voice.state.phase === "tidying"
            }
            onMouseDown={keepTextareaFocus}
            onClick={voice.toggle}
          />
          <IconButton
            size="md"
            label={t("About Input Composer")}
            icon={<CircleHelp size={15} />}
            aria-haspopup="dialog"
            aria-expanded={helpOpen}
            onMouseDown={keepTextareaFocus}
            onClick={() => setHelpOpen(true)}
          />
          <span className="terminal-composer-hint">
            {uploadCount > 0
              ? t("Uploading image…")
              : submissionPending
                ? t("Sending…")
                : voice.state.phase === "tidying"
                  ? t("Tidying…")
                  : voice.state.phase === "starting"
                    ? t("Starting microphone…")
                    : voice.state.pending > 0
                      ? t("Transcribing…")
                      : voice.state.phase === "speaking"
                        ? t("Listening: speech")
                        : voice.state.phase === "listening"
                          ? t("Listening…")
                          : ""}
          </span>
          <Button
            variant="secondary"
            size="md"
            title={t("Insert into the terminal without executing")}
            aria-label={t("Insert draft into the terminal")}
            disabled={submitDisabled}
            onMouseDown={keepTextareaFocus}
            onClick={() => void submit(false, true)}
          >
            <CornerDownRight size={14} />
            {t("Insert")}
          </Button>
          <Button
            variant="primary"
            size="md"
            title={shortcutTitle(
              t("Insert into the terminal and send Enter"),
              "composer.send",
            )}
            aria-label={t("Send draft to the terminal")}
            disabled={submitDisabled}
            onMouseDown={keepTextareaFocus}
            onClick={() => void submit(true, true)}
          >
            <CornerDownLeft size={14} />
            {t("Send")}
          </Button>
        </div>
      </div>
      <Dialog
        open={helpOpen}
        onOpenChange={setHelpOpen}
        title={t("About Input Composer")}
        size="sm"
        footer={
          <Button
            variant="primary"
            size="md"
            autoFocus
            onClick={() => setHelpOpen(false)}
          >
            {t("OK")}
          </Button>
        }
      >
        {t(TERMINAL_COMPOSER_HELP)}
      </Dialog>
    </>
  );
}
