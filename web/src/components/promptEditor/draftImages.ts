import {
  appendToRetainedComposerDraft,
  type ComposerImage,
  composerImageInDraft,
  composerImageToken,
  composerImageUrl,
  insertIntoTerminalComposerDraft,
  readComposerImages,
  readTerminalComposerDraft,
  readTerminalComposerSelection,
  restoreRetainedComposerDraft,
  saveComposerDraft,
  terminalComposerDraftKeyCanPersist,
  terminalComposerDraftKeyIsActive,
  writeTerminalComposerDraft,
  writeTerminalComposerSelection,
  terminalComposerInsertAtCaret,
  resolveComposerImages,
  uploadTerminalComposerImages,
} from "../../terminalComposer";
import type { PromptImages } from "./livePreview";
import type { PromptEditorSelection, PromptEditorSurface } from "./surface";

// The images of a composer-store draft, as the prompt editors use them.

function writeDraftTextForKey(key: string, text: string): void {
  if (terminalComposerDraftKeyIsActive(key)) {
    writeTerminalComposerDraft(key, text);
  } else if (terminalComposerDraftKeyCanPersist(key)) {
    restoreRetainedComposerDraft(key, text, readComposerImages(key));
  }
}

function replacePlaceholderInDraft(
  key: string,
  fromToken: string,
  toToken: string,
): void {
  if (fromToken === toToken) return;
  const text = readTerminalComposerDraft(key);
  const at = text.indexOf(fromToken);
  if (at < 0) return;
  const end = at + fromToken.length;
  const delta = toToken.length - fromToken.length;
  const caret = terminalComposerDraftKeyIsActive(key)
    ? readTerminalComposerSelection(key)
    : null;
  const adjust = (pos: number) =>
    pos <= at ? pos : Math.max(at + toToken.length, pos + delta);
  if (caret) {
    writeTerminalComposerSelection(key, adjust(caret.start), adjust(caret.end));
  }
  writeDraftTextForKey(key, text.slice(0, at) + toToken + text.slice(end));
}

/**
 * Uploads images into a draft. Each one, once uploaded, becomes an
 * `[Image #N]` placeholder at the selection the draft's editor has then
 * (`selection`; an editor of another draft says nothing), as in Claude Code.
 */
export function attachDraftImages(
  draftKey: string,
  files: readonly File[],
  upload: (file: File) => Promise<string>,
  selection: () => PromptEditorSelection | null | undefined,
  paneHistory = true,
): Promise<void> {
  return uploadTerminalComposerImages(
    draftKey,
    files,
    upload,
    (key, _path, image) => {
      const token = composerImageToken(image.ref);
      if (terminalComposerDraftKeyIsActive(key)) {
        const range = key === draftKey ? selection() : null;
        insertIntoTerminalComposerDraft(key, token, range?.start, range?.end);
      } else {
        appendToRetainedComposerDraft(key, token);
      }
    },
    paneHistory,
  );
}

/**
 * Where a draft's images load from: pasted ones from their files, and what
 * the text names by path through `imageUrl`.
 */
export function draftPromptImages(
  draftKey: string,
  imageUrl?: (source: string) => string | null,
): PromptImages {
  return {
    url: (source) => {
      const pasted = readComposerImages(draftKey).find(
        (image) => image.path === source,
      );
      return pasted?.file
        ? composerImageUrl({ file: pasted.file })
        : (imageUrl?.(source) ?? null);
    },
    pasted: (ref, doc) => {
      const pasted = resolveComposerImages(draftKey, doc).get(ref);
      if (pasted?.file) return composerImageUrl({ file: pasted.file });
      return pasted?.path ? (imageUrl?.(pasted.path) ?? null) : null;
    },
    revision: readComposerImages(draftKey),
    pending: (ref) =>
      readComposerImages(draftKey).some(
        (image) => image.ref === ref && image.path === null,
      ),
  };
}

/**
 * The images for the thumbnail strip. The rich surface shows pasted images
 * in the text, so the strip keeps the ones still uploading; under the plain
 * textarea it shows every image the draft still names.
 */
export function draftImageStrip(
  images: readonly ComposerImage[],
  rich: boolean,
  text: string,
): ComposerImage[] {
  return images.filter((image) =>
    rich ? image.path === null : composerImageInDraft(image, text),
  );
}

/** Reserve all placeholders in one undoable paste before any upload finishes.
 * Later typing, deletion or a surface swap never moves or reinserts them. */
export async function pastePromptImages(
  key: string,
  files: File[],
  upload: (file: File) => Promise<string>,
  surface: PromptEditorSurface,
) {
  const unfinishedIds = new Set<string>();
  const before = surface.text();
  let inserted: string | undefined;
  await uploadTerminalComposerImages(
    key,
    files,
    upload,
    (targetKey, _path, image, previousRef) => {
      unfinishedIds.delete(image.id);
      if (previousRef !== undefined && previousRef !== image.ref) {
        replacePlaceholderInDraft(
          targetKey,
          composerImageToken(previousRef),
          composerImageToken(image.ref),
        );
      } else {
        saveComposerDraft(targetKey);
      }
    },
    true,
    (pending) => {
      const tokens: string[] = [];
      for (const image of pending) {
        unfinishedIds.add(image.id);
        tokens.push(composerImageToken(image.ref));
      }
      const { start, end } = surface.selection() ?? {
        start: before.length,
        end: before.length,
      };
      const next = terminalComposerInsertAtCaret(
        before,
        start,
        end,
        tokens.join(" "),
      );
      inserted = next.text;
      surface.insertText(next.text.slice(start, next.caret));
    },
    (abandoned) => {
      if (
        abandoned.length === files.length &&
        unfinishedIds.size === files.length &&
        readTerminalComposerDraft(key) === inserted
      ) {
        writeDraftTextForKey(key, before);
        return;
      }
      // Remove only failed/abandoned placeholders using each image's LIVE ref
      // (Restore may have renumbered it while upload was in flight), keeping
      // both restored placeholders and user edits made during the upload.
      for (const image of abandoned) {
        replacePlaceholderInDraft(key, composerImageToken(image.ref), "");
      }
    },
  );
}
