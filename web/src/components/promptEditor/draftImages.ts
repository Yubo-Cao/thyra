import {
  type ComposerImage,
  composerImageInDraft,
  composerImageToken,
  composerImageUrl,
  insertIntoTerminalComposerDraft,
  readComposerImages,
  readTerminalComposerDraft,
  readTerminalComposerSelection,
  writeTerminalComposerDraft,
  writeTerminalComposerSelection,
  terminalComposerInsertAtCaret,
  resolveComposerImages,
  uploadTerminalComposerImages,
} from "../../terminalComposer";
import type { PromptImages } from "./livePreview";
import type { PromptEditorSelection, PromptEditorSurface } from "./surface";

// The images of a composer-store draft, as the prompt editors use them.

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
      const range = key === draftKey ? selection() : null;
      insertIntoTerminalComposerDraft(
        key,
        composerImageToken(image.ref),
        range?.start,
        range?.end,
      );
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
  const unfinished = new Set<string>();
  const before = surface.text();
  let inserted: string | undefined;
  try {
    await uploadTerminalComposerImages(
      key,
      files,
      upload,
      (_key, _path, image) => {
        unfinished.delete(composerImageToken(image.ref));
      },
      true,
      (pending) => {
        for (const image of pending)
          unfinished.add(composerImageToken(image.ref));
        const { start, end } = surface.selection() ?? {
          start: before.length,
          end: before.length,
        };
        const next = terminalComposerInsertAtCaret(
          before,
          start,
          end,
          [...unfinished].join(" "),
        );
        inserted = next.text;
        surface.insertText(next.text.slice(start, next.caret));
      },
    );
  } catch (error) {
    if (
      unfinished.size === files.length &&
      readTerminalComposerDraft(key) === inserted
    ) {
      writeTerminalComposerDraft(key, before);
      throw error;
    }
    // Remove only failed placeholders, keeping edits made during the upload.
    for (const token of unfinished) {
      const text = readTerminalComposerDraft(key);
      const at = text.indexOf(token);
      if (at < 0) continue;
      const end = at + token.length;
      const caret = readTerminalComposerSelection(key);
      const adjust = (pos: number) =>
        pos <= at ? pos : Math.max(at, pos - token.length);
      if (caret)
        writeTerminalComposerSelection(
          key,
          adjust(caret.start),
          adjust(caret.end),
        );
      writeTerminalComposerDraft(key, text.slice(0, at) + text.slice(end));
    }
    throw error;
  }
}
