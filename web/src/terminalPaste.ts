import { composerCopy } from "./composerPersistence";
import { t } from "./i18n";
import {
  beginTerminalComposerSubmission,
  COMPOSER_IMAGE_TOKEN,
  type ComposerImage,
  composerImageInDraft,
  expandComposerImageTokens,
  finishTerminalComposerSubmission,
  readComposerImages,
  readTerminalComposerDraft,
  readUncertainComposerSubmission,
  resolveComposerImages,
  restoreRetainedComposerDraft,
  saveComposerDraft,
  setComposerImages,
  setUncertainComposerSubmission,
  terminalComposerDraftKeyCanPersist,
  terminalComposerDraftKeyIsActive,
  terminalComposerUploadCount,
  writeTerminalComposerDraft,
} from "./terminalComposer";

// Quick pastes should finish before the loading overlay becomes visible.
const PASTE_LOADING_DELAY_MS = 200;

/** Serialize image pastes only. Editing stays live while the uplink is busy.
 * A failed image reports its own error without losing the next paste. */
export function createImagePasteQueue() {
  let tail: Promise<void> | undefined;
  return {
    get pending() {
      return !!tail;
    },
    async push(operation: () => Promise<void>) {
      const next = (tail ?? Promise.resolve()).then(operation);
      const done = next.catch(() => {});
      tail = done;
      try {
        await next;
      } finally {
        if (tail === done) tail = undefined;
      }
    },
  };
}

/** One runner per terminal effect; dispose it when that effect tears down. */
export function createTerminalPasteRunner(
  isCurrent: () => boolean,
  setLoading: (loading: boolean) => void,
) {
  let pending = 0;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancelTimer = () => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  };

  return {
    async run<T>(operation: () => Promise<T>): Promise<T> {
      if (disposed || !isCurrent()) {
        throw new Error(t("paste cancelled"));
      }
      pending += 1;
      // Concurrent pastes share the first operation's delay, not a new one.
      if (pending === 1) {
        timer = setTimeout(() => {
          timer = null;
          if (!disposed && isCurrent()) setLoading(true);
        }, PASTE_LOADING_DELAY_MS);
      }
      try {
        const result = await operation();
        if (disposed || !isCurrent()) {
          throw new Error(t("paste cancelled"));
        }
        return result;
      } finally {
        pending -= 1;
        if (pending === 0) {
          cancelTimer();
          if (!disposed && isCurrent()) setLoading(false);
        }
      }
    },
    dispose() {
      disposed = true;
      cancelTimer();
      // Reset even after the connection expires; old completions must not
      // hide a newer effect's loading overlay on the same connection.
      setLoading(false);
    },
  };
}

/**
 * Whether the platform's own paste chord reads through the Clipboard API.
 * Browsers ask before such a read (Safari shows a Paste callout) while their
 * paste event carries the payload unasked, even on insecure LAN URLs, so the
 * chord normally keeps the event. A host that reads the clipboard without
 * asking (Prothyra's `clipboard.read`) gets the API, images included.
 */
export function pasteChordReadsClipboard(
  silentClipboardRead: boolean,
  clipboard: Partial<Pick<Clipboard, "read" | "readText">> | undefined,
): boolean {
  return silentClipboardRead && !!(clipboard?.read || clipboard?.readText);
}

type TerminalPasteInputEvent = Pick<InputEvent, "inputType" | "isComposing">;

export type TerminalPasteTextareaSnapshot = {
  value: string;
  selectionStart: number;
  selectionEnd: number;
};

/**
 * Recovers text inserted by WebKit's native paste path from xterm's helper
 * textarea. Selection-aware prefix/suffix matching avoids replaying text that
 * merely survived a replacement paste.
 */
export function terminalPasteInputText(
  input: TerminalPasteInputEvent,
  before: TerminalPasteTextareaSnapshot,
  textareaValue: string,
): string | null {
  if (input.isComposing || input.inputType !== "insertFromPaste") return null;
  if (
    before.selectionStart < 0 ||
    before.selectionEnd < before.selectionStart ||
    before.selectionEnd > before.value.length
  ) {
    return null;
  }
  if (
    before.selectionStart === before.selectionEnd &&
    textareaValue === before.value
  ) {
    return null;
  }

  const prefix = before.value.slice(0, before.selectionStart);
  const suffix = before.value.slice(before.selectionEnd);
  if (!textareaValue.startsWith(prefix) || !textareaValue.endsWith(suffix)) {
    return null;
  }
  const insertedEnd = textareaValue.length - suffix.length;
  if (insertedEnd < prefix.length) return null;
  return textareaValue.slice(prefix.length, insertedEnd) || null;
}

export function prepareTerminalPasteText(text: string) {
  // Match xterm's paste normalization while letting Herdr apply bracketed
  // paste from the authoritative PTY mode instead of the browser's stale copy.
  return text.replace(/\r?\n|[\u2028\u2029]/g, "\r");
}

/**
 * Whether inserting `text` without submitting requires live bracketed-paste
 * mode (DECSET 2004) so line breaks or control characters cannot execute
 * commands unexpectedly.
 */
export function needsBracketedPasteForInsert(text: string): boolean {
  return /[\r\n\u2028\u2029\x00-\x1f\x7f-\x9f]/.test(text);
}

export function terminalPasteRequest(paneId: string, text: string) {
  const requireBracketedPaste = needsBracketedPasteForInsert(text);
  return {
    method: "pane.send_input" as const,
    params: {
      pane_id: paneId,
      text: prepareTerminalPasteText(text),
      keys: [] as string[],
      ...(requireBracketedPaste ? { require_bracketed_paste: true } : {}),
    },
  };
}

/**
 * Request sent when submitting a composer draft to a terminal pane. Herdr
 * inserts the whole draft in one write, wraps it only when the PTY has
 * bracketed paste enabled, and encodes the Enter key for the active terminal
 * mode. `submit: false` inserts the draft without executing it.
 */
export function terminalComposerRequest(
  paneId: string,
  text: string,
  submit: boolean,
) {
  const prepared = prepareTerminalPasteText(text);
  const requireBracketedPaste = !submit && needsBracketedPasteForInsert(text);
  return {
    method: "pane.send_input" as const,
    params: {
      pane_id: paneId,
      text: prepared,
      keys: submit ? ["enter"] : ([] as string[]),
      ...(requireBracketedPaste ? { require_bracketed_paste: true } : {}),
    },
  };
}

/**
 * A single line as typed characters: control characters (Tab, Escape, and
 * the like) would act as keys, so Tab becomes a space and the rest are
 * dropped.
 */
export function terminalComposerTypedText(text: string): string {
  return text.replace(/\t/g, " ").replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

export type TerminalComposerSend =
  /** Multi-line: one paste, so the agent cannot submit at the first break. */
  | {
      kind: "paste";
      request: ReturnType<typeof terminalComposerRequest>;
    }
  /** One line: typed atomically on the server like keystrokes, then Enter. */
  | {
      kind: "type";
      text: string;
      enter: boolean;
      request: {
        method: "pane.send_input";
        params: {
          pane_id: string;
          text: string;
          keys: string[];
          paste: false;
        };
      };
    };

/**
 * How a draft reaches the pane. Agents treat a bracketed paste as pasted
 * content (Claude Code quotes it back as "[Pasted text]"), so a single line
 * is sent as ordinary typing (`paste: false`) and only multi-line drafts use
 * the bracketed paste path — both executed as one atomic server transaction.
 */
export function terminalComposerSend(
  paneId: string,
  text: string,
  submit: boolean,
): TerminalComposerSend {
  if (/[\r\n\u2028\u2029]/.test(text))
    return {
      kind: "paste",
      request: terminalComposerRequest(paneId, text, submit),
    };
  const typed = terminalComposerTypedText(text);
  // If non-empty input consisted solely of dropped control bytes, do not press
  // a bare Enter on its own.
  const enter = submit && (!text || !!typed);
  return {
    kind: "type",
    text: typed,
    enter,
    request: {
      method: "pane.send_input",
      params: {
        pane_id: paneId,
        text: typed,
        keys: enter ? ["enter"] : [],
        paste: false,
      },
    },
  };
}

const activeUncertainRecorders = new Map<string, () => void>();

function mergeComposerDraftAndImages(
  firstDraft: string,
  firstImages: readonly ComposerImage[],
  secondDraft: string,
  secondImages: readonly ComposerImage[],
  separator = "",
): { draft: string; images: ComposerImage[] } {
  const images = [...firstImages];
  const ids = new Set(firstImages.map((i) => i.id));
  const refs = new Set(firstImages.map((i) => i.ref));
  let nextRef = Math.max(
    0,
    ...firstImages.map((i) => i.ref),
    ...secondImages.map((i) => i.ref),
  );
  const remap = new Map<number, number>();
  for (const image of secondImages) {
    if (ids.has(image.id)) continue;
    ids.add(image.id);
    const ref = refs.has(image.ref) ? ++nextRef : image.ref;
    if (ref !== image.ref) remap.set(image.ref, ref);
    refs.add(ref);
    images.push(ref === image.ref ? image : { ...image, ref });
  }
  const tail = remap.size
    ? secondDraft.replace(COMPOSER_IMAGE_TOKEN, (token, ref: string) => {
        const mapped = remap.get(Number(ref));
        return mapped === undefined
          ? token
          : token.replace(/^(\[image #?)\d+/i, `$1${mapped}`);
      })
    : secondDraft;
  return {
    draft:
      firstDraft && tail
        ? `${firstDraft}${separator}${tail}`
        : `${firstDraft}${tail}`,
    images,
  };
}

/**
 * Explicitly restores a preserved uncertain submission (draft text + images)
 * into the composer box so the user can retry after inspecting the terminal.
 */
export function restoreUncertainComposerSubmission(key: string): boolean {
  const held = readUncertainComposerSubmission(key);
  if (!held) return false;
  if (!terminalComposerDraftKeyIsActive(key)) {
    if (!terminalComposerDraftKeyCanPersist(key)) {
      setUncertainComposerSubmission(key, null);
    }
    return false;
  }
  const merged = mergeComposerDraftAndImages(
    held.draft,
    held.images,
    readTerminalComposerDraft(key),
    readComposerImages(key),
  );
  setComposerImages(key, merged.images);
  writeTerminalComposerDraft(key, merged.draft);
  saveComposerDraft(key);
  setUncertainComposerSubmission(key, null);
  return true;
}

/** Explicitly discards a preserved uncertain submission after reconciliation. */
export function dismissUncertainComposerSubmission(key: string): void {
  if (!readUncertainComposerSubmission(key)) return;
  setUncertainComposerSubmission(key, null);
}

/**
 * Preserves a submission separately when wire delivery succeeded but
 * confirmation failed, merging defensively with any already-held draft/images.
 */
export function preserveUncertainComposerSubmission(
  key: string,
  draft: string,
  images: readonly ComposerImage[] = [],
): void {
  if (!draft || !terminalComposerDraftKeyCanPersist(key)) return;
  const existing = readUncertainComposerSubmission(key);
  if (existing) {
    setUncertainComposerSubmission(
      key,
      mergeComposerDraftAndImages(
        existing.draft,
        existing.images,
        draft,
        images,
        "\n",
      ),
    );
    return;
  }
  setUncertainComposerSubmission(key, { draft, images: [...images] });
}

/**
 * Synchronously triggers preservation for the active composer submission on
 * `key` before an ordered terminal queue advances to the next queued send.
 */
export function recordActiveUncertainComposerSubmission(key: string): void {
  activeUncertainRecorders.get(key)?.();
}

/**
 * Thrown when prompt text already reached the terminal, so restoring the draft
 * into the composer would risk pasting a duplicate on retry.
 */
export class PartialSubmissionError extends Error {
  constructor(message = t("Prompt text was sent, but Enter failed")) {
    super(message);
  }
}

/**
 * Thrown when the submission request was already dispatched onto the wire
 * before a transport/protocol failure or timeout, so neither delivery nor
 * execution can be confirmed. The draft and images are preserved separately
 * until explicitly reconciled.
 */
export class UncertainSubmissionError extends Error {
  constructor(
    message = t(
      "Submission status is uncertain; check the terminal before retrying",
    ),
  ) {
    super(message);
  }
}

export function isPartialSubmissionError(error: unknown): boolean {
  return (
    error instanceof PartialSubmissionError ||
    (error instanceof Error && error.message.includes("[partial_submission]"))
  );
}

export function isUncertainSubmissionError(error: unknown): boolean {
  return (
    error instanceof UncertainSubmissionError ||
    (error as { uncertainDelivery?: unknown } | null)?.uncertainDelivery ===
      true
  );
}

/**
 * Sends a pane draft at most once. The submitted text leaves the draft before
 * the request, so a remount cannot show it for a second send, and it returns
 * ahead of anything typed meanwhile if the request fails.
 */
export async function submitTerminalComposerDraft(
  key: string,
  draft: string,
  send: (text: string) => Promise<void>,
): Promise<boolean> {
  const sent = expandComposerImageTokens(
    draft,
    resolveComposerImages(key, draft),
  );
  return submitComposerDraft(key, draft, () => send(sent));
}

/**
 * Take `draft` out of its box and send it, so the box is free for the next
 * prompt at once. A pre-dispatch failure puts the draft back with its images;
 * a confirmed {@link PartialSubmissionError} leaves it cleared so retries
 * never double-paste; an {@link UncertainSubmissionError} preserves the draft
 * and images separately until explicitly reconciled.
 */
export async function submitComposerDraft(
  key: string,
  draft: string,
  send: () => Promise<unknown>,
): Promise<boolean> {
  const submissionOwner = {};
  if (
    !draft ||
    readUncertainComposerSubmission(key) !== null ||
    terminalComposerUploadCount(key) > 0 ||
    !beginTerminalComposerSubmission(key, submissionOwner)
  )
    return false;
  const current = readTerminalComposerDraft(key);
  const rest = current.startsWith(draft)
    ? current.slice(draft.length)
    : current;
  const sentImages = readComposerImages(key);
  const heldImages = sentImages.filter((image) =>
    composerImageInDraft(image, draft),
  );
  const recordUncertain = () => {
    if (activeUncertainRecorders.get(key) !== recordUncertain) return;
    activeUncertainRecorders.delete(key);
    preserveUncertainComposerSubmission(key, draft, heldImages);
  };
  activeUncertainRecorders.set(key, recordUncertain);
  writeTerminalComposerDraft(key, rest);
  const keepRemainingImages = () => {
    void composerCopy(key)?.flush();
    const kept = readTerminalComposerDraft(key);
    setComposerImages(
      key,
      readComposerImages(key).filter((i) => composerImageInDraft(i, kept)),
    );
  };
  try {
    await send();
    keepRemainingImages();
    return true;
  } catch (error) {
    if (isPartialSubmissionError(error)) {
      keepRemainingImages();
      throw error instanceof PartialSubmissionError
        ? error
        : new PartialSubmissionError();
    }
    if (isUncertainSubmissionError(error)) {
      recordUncertain();
      keepRemainingImages();
      throw error instanceof UncertainSubmissionError
        ? error
        : new UncertainSubmissionError();
    }
    const restored = mergeComposerDraftAndImages(
      draft,
      sentImages,
      readTerminalComposerDraft(key),
      readComposerImages(key),
    );
    restoreRetainedComposerDraft(key, restored.draft, restored.images);
    throw error;
  } finally {
    if (activeUncertainRecorders.get(key) === recordUncertain) {
      activeUncertainRecorders.delete(key);
    }
    finishTerminalComposerSubmission(key, submissionOwner);
  }
}
