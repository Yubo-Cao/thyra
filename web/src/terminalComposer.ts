import type { DraftContent } from "./draftSync";
import {
  AGENT_DRAFT_PREFIX,
  discardComposerCopy,
  draftRouteActive,
  draftRouteKey,
  composerCopy,
} from "./composerPersistence";
import { thyraLocalStorage } from "./browserStorage";
import { t } from "./i18n";

/**
 * Draft storage shared by the terminal composers: the mobile bottom composer
 * and the desktop prompt editor edit the same per-pane draft.
 *
 * With prompt_drafts, the account database and a tab session mirror follow
 * the terminal address and creation time. Never put text in localStorage.
 * A legacy bridge lacks that identity, so its drafts stay in the page and
 * use the connection generation as a guard against reused pane IDs.
 */
const drafts = new Map<string, string>();
const selections = new Map<string, { start: number; end: number }>();
const retiredDraftKeys = new Set<string>();
let activeDraftScopePrefix: string | null = null;
type TerminalComposerDraftListener = (text: string) => void;
type TerminalComposerSubmissionListener = (pending: boolean) => void;
type TerminalComposerUploadListener = (count: number) => void;
const draftListeners = new Map<string, Set<TerminalComposerDraftListener>>();
const pendingSubmissions = new Map<string, object>();
const submissionListeners = new Map<
  string,
  Set<TerminalComposerSubmissionListener>
>();
const pendingUploads = new Map<string, Set<object>>();
const uploadListeners = new Map<string, Set<TerminalComposerUploadListener>>();
/** A pasted image: `ref` numbers it in the draft, `path` once uploaded. */
export type ComposerImage = {
  id: string;
  file?: File;
  path: string | null;
  ref: number;
};
const imagesByDraft = new Map<string, ComposerImage[]>();
const imageListeners = new Map<string, Set<() => void>>();
const NO_IMAGES: readonly ComposerImage[] = [];
export function readComposerImages(key: string): readonly ComposerImage[] {
  return imagesByDraft.get(key) ?? NO_IMAGES;
}
function subscribeKey<T>(map: Map<string, Set<T>>, key: string, listener: T) {
  const listeners = map.get(key) ?? new Set();
  listeners.add(listener);
  map.set(key, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) map.delete(key);
  };
}
function hasLiveDraftImageFile(file: File): boolean {
  for (const list of imagesByDraft.values()) {
    if (list.some((item) => item.file === file)) return true;
  }
  for (const held of uncertainSubmissions.values()) {
    if (held.images.some((item) => item.file === file)) return true;
  }
  return false;
}
function hasHistoryImageFile(file: File): boolean {
  if (!pastedHistory) return false;
  for (const list of pastedHistory.values()) {
    if (list.some((item) => item.file === file)) return true;
  }
  return false;
}
function revokeUnusedImages(
  previous: readonly { file?: File }[] | undefined,
  keptA?: readonly { file?: File }[],
  keptB?: readonly { file?: File }[],
) {
  for (const image of previous ?? []) {
    if (
      image.file &&
      !keptA?.some((kept) => kept.file === image.file) &&
      !keptB?.some((kept) => kept.file === image.file) &&
      !hasLiveDraftImageFile(image.file)
    ) {
      revokeComposerImageUrl(image.file);
    }
  }
}
function revokeHistoryImageUrls(key: string) {
  if (!pastedHistory) return;
  if (imagesByDraft.has(key) || uncertainSubmissions.has(key)) return;
  const items = pastedHistory.get(historyKey(key));
  if (!items?.length) return;
  for (const item of items) {
    if (item.file && !hasLiveDraftImageFile(item.file)) {
      revokeComposerImageUrl(item.file);
    }
  }
}
export function subscribeComposerImages(key: string, listener: () => void) {
  return subscribeKey(imageListeners, key, listener);
}
export function setComposerImages(
  key: string,
  images: readonly ComposerImage[],
) {
  const previous = imagesByDraft.get(key);
  if (images.length) imagesByDraft.set(key, [...images]);
  else imagesByDraft.delete(key);
  revokeUnusedImages(previous, images, uncertainSubmissions.get(key)?.images);
  if (!images.length) revokeHistoryImageUrls(key);
  for (const listener of imageListeners.get(key) ?? []) listener();
}

export type UncertainComposerSubmission = {
  readonly draft: string;
  readonly images: readonly ComposerImage[];
};
const uncertainSubmissions = new Map<string, UncertainComposerSubmission>();
const uncertainListeners = new Map<string, Set<() => void>>();

export function readUncertainComposerSubmission(
  key: string,
): UncertainComposerSubmission | null {
  return uncertainSubmissions.get(key) ?? null;
}

export function subscribeUncertainComposerSubmission(
  key: string,
  listener: () => void,
) {
  return subscribeKey(uncertainListeners, key, listener);
}

export function setUncertainComposerSubmission(
  key: string,
  submission: UncertainComposerSubmission | null,
) {
  const previous = uncertainSubmissions.get(key);
  if (submission) uncertainSubmissions.set(key, submission);
  else uncertainSubmissions.delete(key);
  revokeUnusedImages(
    previous?.images,
    submission?.images,
    imagesByDraft.get(key),
  );
  if (!submission) revokeHistoryImageUrls(key);
  for (const listener of uncertainListeners.get(key) ?? []) listener();
}

const imageUrls = new Map<File, string>();
/** A local URL for a pasted image's file. */
export function composerImageUrl(image: { file: File }): string {
  let url = imageUrls.get(image.file);
  if (!url) {
    url = URL.createObjectURL(image.file);
    imageUrls.set(image.file, url);
  }
  return url;
}
function revokeComposerImageUrl(file: File) {
  const url = imageUrls.get(file);
  if (!url) return;
  imageUrls.delete(file);
  URL.revokeObjectURL(url);
}

/** How a draft names its Nth pasted image, as Claude Code does. */
export function composerImageToken(ref: number): string {
  return `[Image #${ref}]`;
}
/** Claude Code's `[Image #2]` and Codex's `[image 2 ...]` placeholders. */
export const COMPOSER_IMAGE_TOKEN = /\[image #?(\d+)[^\]\n]*\]/gi;

/**
 * Whether the text still shows a pasted image. Images stay with the draft
 * until it is sent or cleared, so undoing a deletion brings them back.
 */
export function composerImageInDraft(image: ComposerImage, text: string) {
  if (image.path === null || text.includes(image.path)) return true;
  COMPOSER_IMAGE_TOKEN.lastIndex = 0;
  for (const match of text.matchAll(COMPOSER_IMAGE_TOKEN)) {
    if (Number(match[1]) === image.ref) return true;
  }
  return false;
}

/** An image pasted into a pane, numbered as the pane's agent numbers it. */
export type PastedImage = { ref: number; path: string | null; file?: File };

// Uploads per pane, oldest first, so a placeholder still finds its image
// after a send, a recalled prompt or a reload. Files stay for this page only.
const HISTORY_STORAGE_KEY = "pastedImages";
const HISTORY_PER_PANE = 30;
const HISTORY_PANES = 30;
let pastedHistory: Map<string, PastedImage[]> | null = null;

/** The pane a draft key belongs to, across reconnects. */
function historyKey(key: string): string {
  try {
    const [connection, , pane] = JSON.parse(key) as unknown[];
    return JSON.stringify([connection, pane]);
  } catch {
    return key;
  }
}

function readHistory(): Map<string, PastedImage[]> {
  if (pastedHistory) return pastedHistory;
  pastedHistory = new Map();
  try {
    const saved = JSON.parse(
      thyraLocalStorage.getItem(HISTORY_STORAGE_KEY) ?? "{}",
    ) as Record<string, { ref: number; path: string }[]>;
    for (const [pane, images] of Object.entries(saved))
      if (Array.isArray(images))
        pastedHistory.set(
          pane,
          images.filter(
            (image) =>
              Number.isInteger(image?.ref) && typeof image.path === "string",
          ),
        );
  } catch {
    /* A damaged entry only loses the history. */
  }
  return pastedHistory;
}

function rememberPastedImage(key: string, image: PastedImage) {
  const history = readHistory();
  const pane = historyKey(key);
  const existing = history.get(pane) ?? [];
  const evicted: PastedImage[] = [];
  const combined = [
    ...existing.filter((item) => {
      if (item.ref === image.ref) {
        evicted.push(item);
        return false;
      }
      return true;
    }),
    image,
  ];
  const overflow = Math.max(0, combined.length - HISTORY_PER_PANE);
  if (overflow > 0) evicted.push(...combined.slice(0, overflow));
  const images = combined.slice(-HISTORY_PER_PANE);
  history.delete(pane);
  history.set(pane, images);
  while (history.size > HISTORY_PANES) {
    const oldestKey = history.keys().next().value!;
    const oldestItems = history.get(oldestKey);
    if (oldestItems) evicted.push(...oldestItems);
    history.delete(oldestKey);
  }
  for (const item of evicted) {
    if (
      item.file &&
      !hasLiveDraftImageFile(item.file) &&
      !hasHistoryImageFile(item.file)
    ) {
      revokeComposerImageUrl(item.file);
    }
  }
  const saved: Record<string, { ref: number; path: string | null }[]> = {};
  for (const [name, items] of history)
    saved[name] = items.map(({ ref, path }) => ({ ref, path }));
  thyraLocalStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(saved));
}

/** Images pasted into the draft's pane, oldest first. */
export function pastedImageHistory(key: string): readonly PastedImage[] {
  return readHistory().get(historyKey(key)) ?? [];
}

/** Test hook: forgets the in-memory history so storage is read again. */
export function resetPastedImageHistory() {
  const previous = pastedHistory;
  pastedHistory = null;
  if (!previous) return;
  for (const items of previous.values()) {
    for (const item of items) {
      if (item.file && !hasLiveDraftImageFile(item.file)) {
        revokeComposerImageUrl(item.file);
      }
    }
  }
}

/**
 * The images the text's placeholders name: the draft's own, then earlier
 * pastes in the pane with that number. Any still unknown (an agent that
 * numbered them itself, a cleared history) take the pane's latest pastes,
 * in order: `[Image #1] [Image #2]` with no match are the last two.
 */
export function resolveComposerImages(
  key: string,
  text: string,
): Map<number, PastedImage> {
  const refs = [
    ...new Set(
      [...text.matchAll(COMPOSER_IMAGE_TOKEN)].map((match) => Number(match[1])),
    ),
  ].sort((a, b) => a - b);
  const own = readComposerImages(key);
  const history = pastedImageHistory(key);
  const resolved = new Map<number, PastedImage>();
  const unknown: number[] = [];
  for (const ref of refs) {
    const image =
      own.find((item) => item.ref === ref) ??
      history.find((item) => item.ref === ref);
    if (image) resolved.set(ref, image);
    else unknown.push(ref);
  }
  if (unknown.length) {
    const used = new Set([...resolved.values()].map((image) => image.path));
    const latest = history
      .filter((image) => !used.has(image.path))
      .slice(-unknown.length);
    unknown
      .slice(unknown.length - latest.length)
      .forEach((ref, index) => resolved.set(ref, latest[index]!));
  }
  return resolved;
}

/** The draft as sent: each pasted image's placeholder becomes its path. */
export function expandComposerImageTokens(
  text: string,
  images: ReadonlyMap<number, PastedImage>,
): string {
  return text.replace(
    COMPOSER_IMAGE_TOKEN,
    (token, ref: string) => images.get(Number(ref))?.path ?? token,
  );
}

function notifyTerminalComposerDraft(key: string, text: string): void {
  for (const listener of draftListeners.get(key) ?? []) listener(text);
}

function notifyTerminalComposerSubmission(key: string, pending: boolean): void {
  for (const listener of submissionListeners.get(key) ?? []) listener(pending);
}

function notifyTerminalComposerUpload(key: string, count: number): void {
  for (const listener of uploadListeners.get(key) ?? []) listener(count);
}

function clearTerminalComposerUploads(key: string): void {
  if (!pendingUploads.delete(key)) return;
  notifyTerminalComposerUpload(key, 0);
}

function terminalComposerDraftScopePrefix(
  connectionId: string,
  connectionGeneration: number,
): string {
  return `${JSON.stringify([connectionId, connectionGeneration]).slice(0, -1)},`;
}

export function terminalComposerDraftKeyIsActive(key: string): boolean {
  return (
    !retiredDraftKeys.has(key) &&
    (activeDraftScopePrefix === null ||
      key.startsWith(activeDraftScopePrefix) ||
      draftRouteActive(key) ||
      (key.startsWith(AGENT_DRAFT_PREFIX) && !persistentKey(key)))
  );
}

function persistentKey(key: string) {
  return (
    key.startsWith("draft:") || key.startsWith(AGENT_DRAFT_PREFIX + "draft:")
  );
}

/**
 * Whether `key` may still receive retained draft state (e.g. a pre-dispatch
 * failure, rejected dictation, or uncertain submission). Persistent keys
 * survive connection switches until retired by pane close; ephemeral keys stay
 * strictly within the active scope.
 */
export function terminalComposerDraftKeyCanPersist(key: string): boolean {
  return (
    !retiredDraftKeys.has(key) &&
    (persistentKey(key) || terminalComposerDraftKeyIsActive(key))
  );
}

/**
 * Restores retained draft text and images onto `key`, including persistent
 * keys temporarily outside the active connection scope.
 */
export function restoreRetainedComposerDraft(
  key: string,
  text: string,
  images: readonly ComposerImage[],
): boolean {
  if (!terminalComposerDraftKeyCanPersist(key)) return false;
  remoteEdits.delete(key);
  setComposerImages(key, images);
  if (text) {
    drafts.set(key, text);
    notifyTerminalComposerDraft(key, text);
  } else {
    clearDraftText(key);
  }
  saveComposerDraft(key);
  return true;
}

/** Appends a token/path/dictation onto a retained persistent draft while inactive. */
export function appendToRetainedComposerDraft(
  key: string,
  insertion: string,
): boolean {
  if (!terminalComposerDraftKeyCanPersist(key)) return false;
  const current = readTerminalComposerDraft(key);
  const next = terminalComposerInsertAtCaret(
    current,
    current.length,
    current.length,
    insertion,
  );
  return restoreRetainedComposerDraft(key, next.text, readComposerImages(key));
}
const remoteEdits = new Set<string>();

export function remoteComposerEdit(key: string) {
  return remoteEdits.has(key);
}

export function applyComposerDraft(
  key: string,
  { text, images }: DraftContent,
) {
  if (retiredDraftKeys.has(key)) return;
  // Do not drop local files still uploading when a clean copy arrives.
  const pending = readComposerImages(key).filter(
    (image) => image.path === null,
  );
  setComposerImages(key, [
    ...images.map((image) => ({ ...image, id: crypto.randomUUID() })),
    ...pending,
  ]);
  remoteEdits.add(key);
  if (text) {
    drafts.set(key, text);
    const selection = selections.get(key);
    if (selection)
      writeTerminalComposerSelection(key, selection.start, selection.end);
    notifyTerminalComposerDraft(key, text);
  } else clearDraftText(key);
}

export function saveComposerDraft(key: string) {
  const sync = composerCopy(key);
  if (!sync) return;
  const text = readTerminalComposerDraft(key);
  const images = readComposerImages(key).flatMap((image) =>
    image.path && composerImageInDraft(image, text)
      ? [{ ref: image.ref, path: image.path }]
      : [],
  );
  sync.edit({ text, images });
}

export function agentComposerDraftKey(
  connectionId: string,
  paneId: string,
): string {
  const stable = draftRouteKey(connectionId, paneId);
  if (stable) return AGENT_DRAFT_PREFIX + stable;
  return `${AGENT_DRAFT_PREFIX}${JSON.stringify([connectionId, paneId])}`;
}

export function terminalComposerDraftKey(
  connectionId: string,
  connectionGeneration: number,
  paneId: string,
): string {
  const stable = draftRouteKey(connectionId, paneId, connectionGeneration);
  if (stable) return stable;
  // Structured key: plain concatenation would let a digit-ending connection
  // ID collide across generations ("srv1"+2 vs "srv"+12).
  return JSON.stringify([connectionId, connectionGeneration, paneId]);
}

export function readTerminalComposerDraft(key: string): string {
  return drafts.get(key) ?? "";
}

export function readTerminalComposerSelection(
  key: string,
): { start: number; end: number } | null {
  return selections.get(key) ?? null;
}

/** Records the live textarea selection so async uploads use the latest mount. */
export function writeTerminalComposerSelection(
  key: string,
  selectionStart: number,
  selectionEnd: number,
): void {
  if (!terminalComposerDraftKeyIsActive(key)) return;
  const length = readTerminalComposerDraft(key).length;
  if (length === 0) {
    selections.delete(key);
    return;
  }
  const start = Math.max(0, Math.min(selectionStart, length));
  const end = Math.max(start, Math.min(selectionEnd, length));
  selections.set(key, { start, end });
}

export function writeTerminalComposerDraft(key: string, text: string): void {
  if (!terminalComposerDraftKeyIsActive(key)) return;
  if (readTerminalComposerDraft(key) === text) return;
  remoteEdits.delete(key);
  if (!text) {
    // Backspacing to empty edits the text only. An upload has no token to
    // delete yet; its completion still belongs at the latest caret.
    const images = readComposerImages(key);
    if (images.length)
      setComposerImages(
        key,
        images.filter((image) => image.path === null),
      );
    clearDraftText(key);
    saveComposerDraft(key);
    return;
  }
  drafts.set(key, text);
  saveComposerDraft(key);
  notifyTerminalComposerDraft(key, text);
}

export function clearTerminalComposerDraft(key: string): void {
  remoteEdits.delete(key);
  setComposerImages(key, []);
  clearDraftText(key);
  saveComposerDraft(key);
}

function clearDraftText(key: string) {
  selections.delete(key);
  revokeHistoryImageUrls(key);
  if (!drafts.delete(key)) return;
  notifyTerminalComposerDraft(key, "");
}

/** Keeps mounted composers synchronized with async updates to their draft. */
export function subscribeTerminalComposerDraft(
  key: string,
  listener: TerminalComposerDraftListener,
): () => void {
  return subscribeKey(draftListeners, key, listener);
}

export function terminalComposerSubmissionPending(key: string): boolean {
  return pendingSubmissions.has(key);
}

/** Starts at most one submission for a pane draft, even across remounts. */
export function beginTerminalComposerSubmission(
  key: string,
  owner: object = {},
): boolean {
  if (!terminalComposerDraftKeyIsActive(key)) return false;
  if (pendingSubmissions.has(key)) return false;
  pendingSubmissions.set(key, owner);
  notifyTerminalComposerSubmission(key, true);
  return true;
}

export function finishTerminalComposerSubmission(
  key: string,
  owner?: object,
): void {
  if (owner !== undefined && pendingSubmissions.get(key) !== owner) return;
  if (!pendingSubmissions.delete(key)) return;
  notifyTerminalComposerSubmission(key, false);
}

export function subscribeTerminalComposerSubmission(
  key: string,
  listener: TerminalComposerSubmissionListener,
): () => void {
  return subscribeKey(submissionListeners, key, listener);
}

export function terminalComposerUploadCount(key: string): number {
  return pendingUploads.get(key)?.size ?? 0;
}

/** Tracks uploads across composer remounts for the same pane draft. */
export function beginTerminalComposerUpload(
  key: string,
  owner: object = {},
): boolean {
  if (!terminalComposerDraftKeyIsActive(key)) return false;
  let owners = pendingUploads.get(key);
  if (!owners) {
    owners = new Set();
    pendingUploads.set(key, owners);
  }
  owners.add(owner);
  notifyTerminalComposerUpload(key, owners.size);
  return true;
}

export function finishTerminalComposerUpload(
  key: string,
  owner?: object,
): void {
  const owners = pendingUploads.get(key);
  if (!owners || owners.size === 0) return;
  if (owner !== undefined) {
    if (!owners.delete(owner)) return;
  } else {
    const first = owners.values().next().value;
    if (first !== undefined) owners.delete(first);
  }
  if (owners.size === 0) {
    clearTerminalComposerUploads(key);
    return;
  }
  notifyTerminalComposerUpload(key, owners.size);
}

export function subscribeTerminalComposerUpload(
  key: string,
  listener: TerminalComposerUploadListener,
): () => void {
  return subscribeKey(uploadListeners, key, listener);
}

/**
 * Activates the app's single browser routing scope. Drafts and submissions
 * outside it are unreachable, and retired async work cannot write them back.
 */
export function activateTerminalComposerDraftScope(
  connectionId: string,
  connectionGeneration: number,
): void {
  activeDraftScopePrefix = terminalComposerDraftScopePrefix(
    connectionId,
    connectionGeneration,
  );
  for (const key of drafts.keys()) {
    if (!persistentKey(key) && !terminalComposerDraftKeyIsActive(key))
      clearDraftText(key);
  }
  for (const key of selections.keys()) {
    if (!terminalComposerDraftKeyIsActive(key)) selections.delete(key);
  }
  for (const key of [...pendingSubmissions.keys()]) {
    if (!persistentKey(key) && !terminalComposerDraftKeyIsActive(key)) {
      finishTerminalComposerSubmission(key);
    }
  }
  for (const key of [...pendingUploads.keys()]) {
    if (!persistentKey(key) && !terminalComposerDraftKeyIsActive(key)) {
      clearTerminalComposerUploads(key);
    }
  }
  for (const key of imagesByDraft.keys()) {
    if (!persistentKey(key) && !terminalComposerDraftKeyIsActive(key))
      setComposerImages(key, []);
  }
  for (const key of uncertainSubmissions.keys()) {
    if (!persistentKey(key) && !terminalComposerDraftKeyIsActive(key))
      setUncertainComposerSubmission(key, null);
  }
}

/**
 * Puts a sent prompt back in a draft to be edited, in place of what it held:
 * `text` names its Nth image `[Image #N]`, and `images` are those images,
 * already on the host, in order.
 */
export function replaceComposerDraft(
  key: string,
  text: string,
  images: readonly { file: File; path: string }[],
): void {
  if (!terminalComposerDraftKeyIsActive(key)) return;
  clearTerminalComposerDraft(key);
  setComposerImages(
    key,
    images.map((image, index) => ({
      id: crypto.randomUUID(),
      file: image.file,
      path: image.path,
      ref: index + 1,
    })),
  );
  selections.set(key, { start: text.length, end: text.length });
  writeTerminalComposerDraft(key, text);
}

/** Inserts into the latest shared draft so async completions cannot overwrite it. */
export function insertIntoTerminalComposerDraft(
  key: string,
  insertion: string,
  selectionStart?: number,
  selectionEnd?: number,
): { text: string; caret: number } {
  const current = readTerminalComposerDraft(key);
  if (!terminalComposerDraftKeyIsActive(key)) {
    return { text: current, caret: current.length };
  }
  const storedSelection = readTerminalComposerSelection(key);
  const start = selectionStart ?? storedSelection?.start ?? current.length;
  const end = selectionEnd ?? storedSelection?.end ?? start;
  const next = terminalComposerInsertAtCaret(current, start, end, insertion);
  // Publish the selection before the draft notification so a remounted
  // subscriber restores this caret when it renders the inserted path.
  selections.set(key, { start: next.caret, end: next.caret });
  writeTerminalComposerDraft(key, next.text);
  return next;
}

/**
 * Replaces a range of the latest shared draft verbatim, without the path
 * spacing rules, and leaves the caret after the replacement. Returns null when
 * the draft belongs to an inactive scope.
 */
export function replaceTerminalComposerDraftRange(
  key: string,
  start: number,
  end: number,
  replacement: string,
): { text: string; caret: number } | null {
  if (!terminalComposerDraftKeyIsActive(key)) return null;
  const current = readTerminalComposerDraft(key);
  const text = `${current.slice(0, start)}${replacement}${current.slice(end)}`;
  const caret = start + replacement.length;
  selections.set(key, { start: caret, end: caret });
  writeTerminalComposerDraft(key, text);
  return { text, caret };
}

/** Image files among clipboard or drop items (unnamed types count). */
export function terminalComposerImageFiles(
  files: readonly (File | null)[],
): File[] {
  return files.filter(
    (file): file is File =>
      file !== null && (file.type === "" || file.type.startsWith("image/")),
  );
}

/** Image files on a paste event's clipboard; empty for text pastes. */
export function clipboardImageFiles(data: DataTransfer | null): File[] {
  return terminalComposerImageFiles(
    Array.from(data?.items ?? [])
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile()),
  );
}

/**
 * Uploads images one by one and inserts each path into the draft as it
 * lands. The count is tracked on the draft key, so a remounted editor still
 * shows the upload and send waits for it. `paneHistory` false numbers the
 * images within the draft alone and keeps them out of the pane's history:
 * for a draft whose images go with the prompt instead of into a pane.
 */
export async function uploadTerminalComposerImages(
  key: string,
  files: readonly File[],
  upload: (file: File) => Promise<string>,
  insertPath: (
    key: string,
    path: string,
    image: ComposerImage,
    previousRef?: number,
  ) => void,
  paneHistory = true,
  onPending?: (images: readonly ComposerImage[]) => void,
  onAbandoned?: (images: readonly ComposerImage[]) => void,
): Promise<void> {
  const images = terminalComposerImageFiles(files);
  const uploadOwner = {};
  if (images.length === 0 || !beginTerminalComposerUpload(key, uploadOwner))
    return;
  // Numbered on from the pane's earlier pastes, as its agent numbers them.
  let ref = Math.max(
    0,
    ...readComposerImages(key).map((image) => image.ref),
    ...(uncertainSubmissions.get(key)?.images ?? []).map((image) => image.ref),
    ...(paneHistory ? pastedImageHistory(key) : []).map((image) => image.ref),
  );
  const pending = images.map((file) => ({
    id: crypto.randomUUID(),
    file,
    path: null,
    ref: ++ref,
  }));
  setComposerImages(key, [...readComposerImages(key), ...pending]);
  try {
    onPending?.(pending);
    for (const image of pending) {
      if (!readComposerImages(key).some((item) => item.id === image.id))
        continue;
      const path = await upload(image.file);
      const currentImages = readComposerImages(key);
      const live = currentImages.find((item) => item.id === image.id);
      if (
        !live ||
        (!terminalComposerDraftKeyIsActive(key) &&
          !terminalComposerDraftKeyCanPersist(key))
      )
        continue;
      // Use the live entry's ref (Restore may have renumbered it while upload
      // was in flight) and avoid colliding with any other current, uncertain,
      // or historical image ref.
      const usedRefs = new Set<number>([
        ...currentImages
          .filter((item) => item.id !== image.id)
          .map((item) => item.ref),
        ...(uncertainSubmissions.get(key)?.images ?? []).map(
          (item) => item.ref,
        ),
        ...(paneHistory ? pastedImageHistory(key) : []).map((item) => item.ref),
      ]);
      const finalRef = usedRefs.has(live.ref)
        ? Math.max(0, live.ref, ...usedRefs) + 1
        : live.ref;
      const completed: ComposerImage = { ...live, ref: finalRef, path };
      setComposerImages(
        key,
        currentImages.map((item) => (item.id === image.id ? completed : item)),
      );
      if (paneHistory)
        rememberPastedImage(key, {
          ref: completed.ref,
          path,
          file: image.file,
        });
      insertPath(key, path, completed, live.ref);
    }
  } finally {
    const current = readComposerImages(key);
    const stillPending = current.filter(
      (item) =>
        item.path === null && pending.some((image) => image.id === item.id),
    );
    if (stillPending.length > 0) {
      onAbandoned?.(stillPending);
    }
    const remaining = readComposerImages(key).filter(
      (item) =>
        item.path !== null || !pending.some((image) => image.id === item.id),
    );
    setComposerImages(key, remaining);
    finishTerminalComposerUpload(key, uploadOwner);
  }
}

/** Test hook: number of retained drafts. */
export function terminalComposerDraftCount(): number {
  return drafts.size;
}

/**
 * Returns the subset of paneIds that currently hold a non-empty draft. Close
 * flows use this to warn before the draft becomes unreachable.
 */
export function terminalComposerDraftPaneIds(
  connectionId: string,
  connectionGeneration: number,
  paneIds: readonly string[],
): string[] {
  const hasDraft = (k: string) =>
    !!readTerminalComposerDraft(k) || uncertainSubmissions.has(k);
  return paneIds.filter(
    (paneId) =>
      hasDraft(
        terminalComposerDraftKey(connectionId, connectionGeneration, paneId),
      ) || hasDraft(agentComposerDraftKey(connectionId, paneId)),
  );
}

/** Discards drafts and retires async work for panes confirmed closing. */
export function clearTerminalComposerDrafts(
  connectionId: string,
  connectionGeneration: number,
  paneIds: readonly string[],
): void {
  for (const paneId of paneIds) {
    for (const key of [
      terminalComposerDraftKey(connectionId, connectionGeneration, paneId),
      agentComposerDraftKey(connectionId, paneId),
    ]) {
      if (persistentKey(key)) discardComposerCopy(key);
      retiredDraftKeys.add(key);
      setUncertainComposerSubmission(key, null);
      clearTerminalComposerDraft(key);
      finishTerminalComposerSubmission(key);
      clearTerminalComposerUploads(key);
    }
  }
}

/**
 * Sentence appended to a close-confirmation message when the close would
 * discard composer drafts. Returns "" when there is nothing to warn about.
 */
export function terminalComposerCloseWarning(draftCount: number): string {
  if (draftCount <= 0) return "";
  return draftCount === 1
    ? ` ${t("The unsent composer draft will be discarded.")}`
    : ` ${t("{count} unsent composer drafts will be discarded.", { count: draftCount })}`;
}

/**
 * Inserts an uploaded image path at the composer caret, replacing the current
 * selection. A single space is added before the path when it would otherwise
 * touch non-whitespace text, and always after it unless whitespace follows,
 * so the path stays a separate shell word and continued typing cannot merge
 * into it. Returns the next draft text and the caret position after it.
 */
export function terminalComposerInsertAtCaret(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  insertion: string,
): { text: string; caret: number } {
  const before = text.slice(0, selectionStart);
  const after = text.slice(selectionEnd);
  const needsLeadingSpace = before !== "" && !/\s$/.test(before);
  const needsTrailingSpace = !/^\s/.test(after);
  const inserted = `${needsLeadingSpace ? " " : ""}${insertion}${
    needsTrailingSpace ? " " : ""
  }`;
  return {
    text: `${before}${inserted}${after}`,
    caret: before.length + inserted.length,
  };
}

/** How long Send waits for an IME to finish committing after the blur. */
export const COMPOSITION_COMMIT_TIMEOUT_MS = 300;

/**
 * Makes the IME commit what it is composing in `input` and resolves once the
 * field holds the committed text. Leaving the field commits: Android
 * keyboards do it inside `blur()`, while desktop IMEs may end the composition
 * a moment later, where reading the value at once returns the pre-edit text
 * (unconverted kana or pinyin). `composing` reports whether a composition is
 * still open, as tracked from the field's composition events. Gives up after
 * `timeoutMs` and lets the caller send what is there.
 */
export function commitTextComposition(
  input: Pick<HTMLElement, "blur" | "addEventListener" | "removeEventListener">,
  composing: () => boolean,
  timeoutMs = COMPOSITION_COMMIT_TIMEOUT_MS,
): Promise<void> {
  input.blur();
  if (!composing()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      input.removeEventListener("compositionend", done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    input.addEventListener("compositionend", done);
  });
}

/** Forgets every draft, scope and pending state. Tests only. */
export function resetTerminalComposerForTest(): void {
  remoteEdits.clear();
  activeDraftScopePrefix = null;
  drafts.clear();
  selections.clear();
  retiredDraftKeys.clear();
  pendingSubmissions.clear();
  pendingUploads.clear();
  imagesByDraft.clear();
  uncertainSubmissions.clear();
  for (const url of imageUrls.values()) URL.revokeObjectURL(url);
  imageUrls.clear();
}
