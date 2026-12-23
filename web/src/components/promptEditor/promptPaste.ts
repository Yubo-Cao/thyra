import { createImagePasteQueue } from "../../terminalPaste";
import type { PromptEditorSurface } from "./surface";

export type PromptPaste = string | readonly Blob[];
export type PromptPasteSource = PromptPaste | Promise<PromptPaste>;

/** Reserve the order of Clipboard API reads, never wait on the network.
 * Native pastes without a preceding read edit synchronously like typing. */
export function createPromptPasteQueue() {
  const reads = createImagePasteQueue();
  return (
    source: PromptPasteSource,
    insert: (contents: PromptPaste) => void | Promise<void>,
  ) => {
    if (!(source instanceof Promise) && !reads.pending) {
      return Promise.resolve(insert(source));
    }
    const payload = Promise.resolve(source);
    void payload.catch(() => {});
    return reads.push(async () => insert(await payload));
  };
}

export function pastePromptText(surface: PromptEditorSurface, text: string) {
  if (!text) return;
  const range = surface.selection();
  if (
    range &&
    range.start !== range.end &&
    /^(?:https?:\/\/|mailto:)\S+$/i.test(text)
  ) {
    const label = surface.text().slice(range.start, range.end);
    surface.insertText(`[${label}](${text})`);
  } else surface.insertText(text);
}

export function routePromptPaste(
  editor: {
    visible(): boolean;
    paste?: (source: PromptPasteSource) => Promise<void>;
  } | null,
  source: PromptPasteSource,
) {
  return editor?.visible() ? editor.paste?.(source) : undefined;
}
