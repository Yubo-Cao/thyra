import {
  routePromptPaste,
  type PromptPasteSource,
} from "../promptEditor/promptPaste";
import { t } from "../../i18n";
import {
  getShortcutSnapshot,
  shortcutMatches,
} from "../../shortcutPreferences";
import { copyTextFromUserGesture } from "../../terminalClipboard";
import { terminalSelectionContent } from "../../terminalRichCopy";
import { terminalClipboardRoot } from "./terminalSession";
import {
  uploadPaneImage,
  uploadTerminalImage,
} from "../../terminalImageUpload";
import { clipboardImageFiles } from "../../terminalComposer";
import { terminalShortcutKey } from "../../terminalKeys";
import {
  isMousePressReport,
  isMouseReport,
  isMouseWheelReport,
} from "../../terminalSmoothScroll";
import type { TerminalEngine } from "../../terminalEngine";
import type { TerminalKey } from "../../../../shared/terminalKey";
import type { TerminalModifiedInput } from "../../terminalModifiers";
import { installTerminalKeyEvents } from "./terminalKeyEvents";
import { keyboardKindNow } from "../../hardwareKeyboard";
import {
  queueTerminalCall,
  queueTerminalInput,
} from "../../terminalInputBatcher";
import {
  createImagePasteQueue,
  createTerminalPasteRunner,
  pasteChordReadsClipboard,
  type TerminalPasteTextareaSnapshot,
  terminalPasteInputText,
  terminalPasteRequest,
} from "../../terminalPaste";
import { hasProthyraCapability } from "../../prothyra";
import {
  cancelEvent,
  shouldAvoidVirtualKeyboard,
  swallowEvent,
  type TerminalSession,
} from "./terminalSession";
import { isEditableElement } from "../../utils";

const CLIPBOARD_READ_TIMEOUT_MS = 2000;
// One encoder for every keystroke.
const inputEncoder = new TextEncoder();

function withClipboardTimeout<T>(promise: Promise<T>, message: string) {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(
      () => reject(new Error(message)),
      CLIPBOARD_READ_TIMEOUT_MS,
    );
    const settle = () => window.clearTimeout(timer);
    promise.then(
      (value) => (settle(), resolve(value)),
      (err) => (settle(), reject(err)),
    );
  });
}

// The editor mounts independently of the keyboard session it overlays.
const promptSenders = new WeakMap<TerminalEngine, (key: TerminalKey) => void>();

export function sendPromptKey(term: TerminalEngine, key: TerminalKey) {
  promptSenders.get(term)?.(key);
}

/**
 * Keyboard shortcuts and paste for a session. The engine encodes keys, IME
 * composition and mouse reports itself; everything it sends passes through
 * `onData`, where input is gated, modified and forwarded to the pane.
 */
export function installTerminalKeyboard(session: TerminalSession): () => void {
  const { client, refs, ui, container, term } = session;
  const { desiredTerminal } = refs;
  const { signal, applePlatform, presentation, history } = session;
  const { acceptsInput, applyModifiers, applyKeyModifiers } = session;
  const readTerminalTextareaSnapshot = (): TerminalPasteTextareaSnapshot => {
    const { textarea } = term;
    const value = textarea.value;
    const selectionStart = textarea.selectionStart ?? value.length;
    return {
      value,
      selectionStart,
      selectionEnd: textarea.selectionEnd ?? selectionStart,
    };
  };
  let nativePasteFallbackTimer: number | null = null;
  let pasteTextareaBeforeInput: TerminalPasteTextareaSnapshot | null = null;
  let pastePaneIdBeforeInput: string | null = null;

  const images = createImagePasteQueue();
  const rememberImage = (path: string, file: File) => {
    const urls = refs.pastedImages;
    if (urls.has(path) || !path.startsWith("/")) return;
    if (urls.size >= 3) {
      const oldest = urls.keys().next().value!;
      URL.revokeObjectURL(urls.get(oldest)!.src);
      urls.delete(oldest);
    }
    urls.set(path, {
      paneId: refs.paneId.current,
      src: URL.createObjectURL(file),
    });
  };
  const data = term.onData((data) => {
    if (images.pending && (data === "\r" || data === "\n")) return;
    // Until its first modes apply, the engine may report a click to a
    // program that never asked for the mouse: a shell would print it.
    if (presentation.mouseReporting !== true && isMouseReport(data)) return;
    if (!isMouseWheelReport(data)) session.invalidateLinks();
    if (session.replayingWheel && session.acceptsEndpointInput()) {
      if (isMousePressReport(data)) session.takeControlOnInput();
      queueTerminalInput(
        client,
        inputEncoder.encode(data),
        desiredTerminal.current!,
      );
      return;
    }
    if (!acceptsInput()) return;
    if (history.active) {
      history.reset();
      term.clearSelection();
      presentation.cancelSelection();
    }
    const terminalId = desiredTerminal.current;
    if (!terminalId) return;
    // A click or scroll the program receives is input like a key is.
    if (isMousePressReport(data)) session.takeControlOnInput();
    const modified = applyModifiers(data);
    const seq = sendInput(modified, terminalId);
    if ("key" in modified) session.echo.key(modified.key, seq);
    else if (!isMouseReport(data)) session.echo.data(modified.bytes, seq);
    else if (isMousePressReport(data) && !isMouseWheelReport(data))
      session.echo.reset(seq);
  });

  const sendInput = (input: TerminalModifiedInput, terminalId: string) =>
    queueTerminalInput(
      client,
      "key" in input ? [input.key] : inputEncoder.encode(input.bytes),
      terminalId,
    );
  const sendText = (text: string) => {
    if (!acceptsInput()) return;
    const terminalId = desiredTerminal.current;
    if (!terminalId) return;
    sendInput(applyModifiers(text), terminalId);
  };
  const sendKey = (key: TerminalKey) => {
    const terminalId = desiredTerminal.current;
    if (!terminalId) return;
    session.invalidateLinks();
    if (key.kind !== "release" && history.active) {
      history.reset();
      term.clearSelection();
      presentation.cancelSelection();
    }
    const modified = applyKeyModifiers(key);
    // Don't submit half a message or replay a delayed Enter into another prompt.
    if (modified.key === "Enter" && !modified.mods && images.pending) return;
    session.echo.key(
      modified,
      queueTerminalInput(client, [modified], terminalId),
    );
  };
  promptSenders.set(term, (key) => {
    // A focused editor can accept a hardware keyboard on a tablet even
    // when the terminal's hidden input is closed.
    if (
      session.acceptsEndpointInput() &&
      refs.isActivePane.current &&
      !refs.viewOnly.current
    )
      sendKey(key);
  });
  const pasteText = async (
    text: string,
    destinationPaneId: string | null = refs.paneId.current ?? null,
    inputSession = refs.inputSession.current,
  ) => {
    if (
      !text ||
      !acceptsInput() ||
      inputSession !== refs.inputSession.current ||
      destinationPaneId !== (refs.paneId.current ?? null)
    )
      return;
    session.echo.reset();
    if (destinationPaneId) {
      const request = terminalPasteRequest(destinationPaneId, text);
      if (
        request.params.require_bracketed_paste &&
        client.supports?.("pane_send_input_paste_control") !== true
      ) {
        throw new Error(
          t(
            "Multiline paste requires a newer server with bracketed paste enforcement",
          ),
        );
      }
      const terminalId = desiredTerminal.current;
      const send = async () => {
        if (
          signal.aborted ||
          !acceptsInput() ||
          destinationPaneId !== refs.paneId.current ||
          inputSession !== refs.inputSession.current ||
          terminalId !== desiredTerminal.current
        )
          return;
        await client.call(request.method, request.params);
      };
      // Behind the keys already typed: on a slow link they may still be
      // waiting their turn, and a direct call would overtake them.
      await (terminalId ? queueTerminalCall(client, terminalId, send) : send());
      return;
    }
    const activeTerm = refs.term.current;
    if (activeTerm) {
      activeTerm.paste(text);
      return;
    }
    sendText(text);
  };
  const reportTextPasteError = (error: unknown) =>
    ui.setUploadError(
      t("Text paste failed: {error}", { error: (error as Error).message }),
    );
  const cancelNativePasteFallback = () => {
    if (nativePasteFallbackTimer === null) return;
    window.clearTimeout(nativePasteFallbackTimer);
    nativePasteFallbackTimer = null;
  };
  const cancelPasteRecovery = () => {
    cancelNativePasteFallback();
    pasteTextareaBeforeInput = null;
    pastePaneIdBeforeInput = null;
  };
  const { run: runPasteOperation, dispose: disposePasteOperations } =
    createTerminalPasteRunner(() => client.isCurrent(), ui.setPasteLoading);
  const pasteAtPane = (
    source: PromptPasteSource,
    destinationPaneId: string | null,
    inputSession = refs.inputSession.current,
  ) => {
    if (
      destinationPaneId !== (refs.paneId.current ?? null) ||
      inputSession !== refs.inputSession.current
    )
      return Promise.resolve();
    const editorPaste = routePromptPaste(refs.promptEditor.current, source);
    if (editorPaste) return editorPaste;
    if (typeof source === "string")
      return pasteText(source, destinationPaneId, inputSession);
    const terminalId = desiredTerminal.current;
    session.echo.reset();
    // Start Clipboard API reads in the user gesture, but reserve their place
    // immediately. A later screenshot may decode before this one.
    const payload = Promise.resolve(source);
    void payload.catch(() => {});
    return images.push(async () => {
      const current = () =>
        !signal.aborted &&
        client.isCurrent() &&
        inputSession === refs.inputSession.current &&
        destinationPaneId === (refs.paneId.current ?? null) &&
        terminalId === desiredTerminal.current;
      const contents = await payload;
      if (!current()) return;
      if (typeof contents === "string") {
        await pasteText(contents, destinationPaneId, inputSession);
        return;
      }
      const paths: string[] = [];
      for (const image of contents) {
        if (!current()) return;
        session.assertInputAllowed();
        const file =
          image instanceof File
            ? image
            : new File([image], "clipboard-image.png", {
                type: image.type || "image/png",
              });
        const path =
          destinationPaneId && /^image\/(png|jpeg)$/.test(file.type)
            ? await uploadPaneImage(client, destinationPaneId, file)
            : await uploadTerminalImage(client, file);
        if (!current()) return;
        rememberImage(path, file);
        paths.push(path);
      }
      // Separate consecutive images and text typed during either upload.
      if (current() && paths.length)
        await pasteText(
          " " + paths.join(" ") + " ",
          destinationPaneId,
          inputSession,
        );
    });
  };
  const readClipboard = async (): Promise<Blob[] | string> => {
    const clipboard = navigator.clipboard;
    if (!clipboard) throw new Error(t("browser clipboard API is unavailable"));
    if (!clipboard.read)
      return withClipboardTimeout(
        clipboard.readText(),
        t("Clipboard text read timed out"),
      );
    const items = await withClipboardTimeout(
      clipboard.read(),
      t("Clipboard read timed out"),
    );
    const pictures: Promise<Blob>[] = [];
    for (const item of items) {
      const type = item.types.find((type) => type.startsWith("image/"));
      if (type)
        pictures.push(
          withClipboardTimeout(
            item.getType(type),
            t("Clipboard image read timed out"),
          ),
        );
    }
    if (pictures.length) return Promise.all(pictures);
    const item = items.find((item) => item.types.includes("text/plain"));
    if (!item) return "";
    return withClipboardTimeout(
      item.getType("text/plain").then((blob) => blob.text()),
      t("Clipboard text read timed out"),
    );
  };
  let suppressChordPaste = false;
  const pasteFromBrowserClipboard = async () => {
    if (!acceptsInput() && !refs.promptEditor.current?.hasFocus()) return;
    // Deduplicate only the same gesture. An upload may last for minutes.
    suppressChordPaste = true;
    window.setTimeout(() => {
      suppressChordPaste = false;
    }, 0);
    await runPasteOperation(() =>
      pasteAtPane(readClipboard(), refs.paneId.current ?? null),
    );
  };
  const appleTouchPlatform = applePlatform && navigator.maxTouchPoints > 0;
  const chordReadsClipboard = pasteChordReadsClipboard(
    hasProthyraCapability("clipboard.read"),
    navigator.clipboard,
  );

  // The platform's own copy/paste chord: Cmd on Apple, Ctrl elsewhere.
  const isNativeChord = (e: KeyboardEvent, key: "c" | "v") =>
    !e.altKey &&
    !e.shiftKey &&
    (e.key.toLowerCase() === key || e.code === `Key${key.toUpperCase()}`) &&
    (applePlatform ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);

  // Thyra's own terminal shortcuts. True when the key was handled here; the
  // native copy and paste chords keep their default action.
  const handleShortcut = (e: KeyboardEvent): boolean => {
    const key = terminalShortcutKey(e, getShortcutSnapshot().preset.bindings);
    if (key) {
      cancelEvent(e);
      sendKey(key);
      return true;
    }
    if (e.type === "keydown" && shortcutMatches(e, "terminal.copy")) {
      // Keep native copy on the terminal textarea so Safari's IME focus is
      // not interrupted by the clipboard fallback's temporary readonly input;
      // the copy listener (terminalGestures) writes the rich content.
      if (isNativeChord(e, "c")) return true;
      cancelEvent(e);
      const copied = terminalSelectionContent(
        history.text ?? term.getSelection(),
        term,
        terminalClipboardRoot(refs),
      );
      if (copied.text) {
        void copyTextFromUserGesture(copied.text, { html: copied.html }).catch(
          (error) => {
            ui.setUploadError(
              t("Copy failed: {error}", { error: (error as Error).message }),
            );
          },
        );
      }
      return true;
    }
    if (e.type === "keydown" && shortcutMatches(e, "terminal.paste")) {
      // Native paste events carry clipboard payloads even on insecure LAN URLs.
      // Keep the platform's native gesture; custom combinations use the API.
      if (isNativeChord(e, "v") && !chordReadsClipboard) return true;
      cancelEvent(e);
      pasteFromBrowserClipboard().catch((err) => {
        ui.setUploadError(
          t("Paste failed: {error}", { error: (err as Error).message }),
        );
      });
      return true;
    }
    if (e.type === "keydown") {
      for (const [id, direction, amount] of [
        ["terminal.pageUp", "up", "full"],
        ["terminal.pageDown", "down", "full"],
        ["terminal.halfPageUp", "up", "half"],
        ["terminal.halfPageDown", "down", "half"],
      ] as const) {
        if (!shortcutMatches(e, id)) continue;
        cancelEvent(e);
        session.scrollPage(direction, amount);
        return true;
      }
    }
    return false;
  };
  // The editor is a sibling of the terminal. Keep custom paste bindings and
  // silent host reads there too. A parked draft can still own keyboard focus
  // while the user pages through history or copies a terminal selection.
  document.addEventListener(
    "keydown",
    (event) => {
      const editor = refs.promptEditor.current;
      if (
        !editor?.paste ||
        !editor.hasFocus() ||
        !editor.visible() ||
        event.defaultPrevented ||
        event.isComposing ||
        !(event.target instanceof HTMLElement) ||
        event.target.closest(".cm-panels")
      )
        return;
      if (
        shortcutMatches(event, "terminal.paste") ||
        (term.scrollPresentation().backRows &&
          (shortcutMatches(event, "terminal.pageUp") ||
            shortcutMatches(event, "terminal.pageDown") ||
            shortcutMatches(event, "terminal.halfPageUp") ||
            shortcutMatches(event, "terminal.halfPageDown") ||
            (term.hasSelection() && shortcutMatches(event, "terminal.copy"))))
      )
        handleShortcut(event);
    },
    { capture: true, signal },
  );

  // Hardware keys go to Herdr as semantic keys before the engine sees them.
  installTerminalKeyEvents(container, {
    apple: applePlatform,
    signal,
    accepts: acceptsInput,
    shortcut: handleShortcut,
    send: sendKey,
  });

  // What the engine still receives: IME, dead keys and on-screen keyboards.
  term.attachCustomKeyEventHandler((e) => {
    if (!acceptsInput()) {
      cancelEvent(e);
      return false;
    }
    return !handleShortcut(e);
  });

  const onTerminalBlur = () => {
    cancelPasteRecovery();
    // Leaving the window (an app switch) keeps the input as activeElement;
    // focus moving within the page does not. A touch device typing on a
    // hardware keyboard keeps its input open across the switch, so the
    // browser's own focus restoration resumes typing as on a desktop.
    if (
      shouldAvoidVirtualKeyboard() &&
      keyboardKindNow() === "hardware" &&
      document.activeElement === term.textarea
    )
      return;
    // Desktop window blur retains activeElement for native focus restoration.
    // Explicitly blurring it would discard that target when switching apps.
    session.closeTerminalInput(shouldAvoidVirtualKeyboard());
  };
  // Capture listeners on the input run before the engine's own; stopping
  // them there keeps it from also inserting what Thyra pastes.
  const onTerminalBeforeInput = (e: Event) => {
    if (!acceptsInput()) {
      swallowEvent(e);
      return;
    }
    const input = e as InputEvent;
    if (input.inputType === "insertFromPaste" && !input.isComposing) {
      e.stopImmediatePropagation();
      if (!pasteTextareaBeforeInput) {
        pasteTextareaBeforeInput = readTerminalTextareaSnapshot();
        pastePaneIdBeforeInput = refs.paneId.current ?? null;
      }
    }
  };
  const onTerminalTextInput = (e: Event) => {
    if (!acceptsInput()) {
      e.stopImmediatePropagation();
      return;
    }
    const input = e as InputEvent;
    if (input.inputType !== "insertFromPaste") return;
    e.stopImmediatePropagation();
    const before = pasteTextareaBeforeInput;
    const destinationPaneId = before
      ? pastePaneIdBeforeInput
      : (refs.paneId.current ?? null);
    const pastedText = before
      ? terminalPasteInputText(input, before, term.textarea.value)
      : null;
    term.textarea.value = "";
    if (pastedText === null) {
      // The native insertion exposed nothing; the clipboard event's text
      // follows from its fallback timer.
      if (nativePasteFallbackTimer === null) cancelPasteRecovery();
      return;
    }
    cancelPasteRecovery();
    void runPasteOperation(() =>
      pasteAtPane(pastedText, destinationPaneId),
    ).catch(reportTextPasteError);
  };
  const capture = { capture: true, signal };
  const { textarea } = term;
  textarea.addEventListener("blur", onTerminalBlur, capture);
  textarea.addEventListener("beforeinput", onTerminalBeforeInput, capture);
  textarea.addEventListener("input", onTerminalTextInput, capture);

  const onPaste = async (e: ClipboardEvent) => {
    if (!acceptsInput()) {
      if (container.contains(e.target as Node | null)) {
        cancelEvent(e);
      }
      return;
    }
    const files = clipboardImageFiles(e.clipboardData);
    const img = files.length > 0;
    const text = img ? "" : (e.clipboardData?.getData("text/plain") ?? "");
    const active = document.activeElement;
    const target = e.target;
    const isTerminalPaste =
      target === document ||
      container.contains(target as Node | null) ||
      (active ? container.contains(active) : false);
    // The chord's own Clipboard API read already carries this paste.
    if (
      suppressChordPaste &&
      (isTerminalPaste || refs.promptEditor.current?.hasFocus())
    ) {
      cancelEvent(e);
      return;
    }
    if (!isTerminalPaste && isEditableElement(target)) return;
    const destinationPaneId = refs.paneId.current ?? null;
    if (!img && appleTouchPlatform && isTerminalPaste) {
      cancelNativePasteFallback();
      const beforePaste = readTerminalTextareaSnapshot();
      pasteTextareaBeforeInput = beforePaste;
      pastePaneIdBeforeInput = destinationPaneId;

      // Keep WebKit's native insertion so insertFromPaste can expose the full
      // text, but stop the engine's listener from consuming truncated
      // ClipboardEvent data and clearing the input first.
      e.stopPropagation();
      if (text) {
        nativePasteFallbackTimer = window.setTimeout(() => {
          nativePasteFallbackTimer = null;
          if (pasteTextareaBeforeInput !== beforePaste) return;
          pasteTextareaBeforeInput = null;
          pastePaneIdBeforeInput = null;
          void runPasteOperation(() =>
            pasteAtPane(text, destinationPaneId),
          ).catch(reportTextPasteError);
        }, 0);
      }
      return;
    }
    if (!img && !text) return;
    cancelPasteRecovery();
    cancelEvent(e);
    try {
      await runPasteOperation(() =>
        pasteAtPane(img ? files : text, destinationPaneId),
      );
    } catch (err) {
      if (!img) reportTextPasteError(err);
      else
        ui.setUploadError(
          t("Image upload failed: {error}", { error: (err as Error).message }),
        );
    }
  };
  container.addEventListener(
    "dragover",
    (e) => {
      if (
        Array.from(e.dataTransfer?.items ?? []).some((i) =>
          i.type.startsWith("image/"),
        )
      )
        e.preventDefault();
    },
    { signal },
  );
  container.addEventListener(
    "drop",
    (e) => {
      const files = Array.from(e.dataTransfer?.files ?? []).filter((file) =>
        file.type.startsWith("image/"),
      );
      if (!files.length) return;
      e.preventDefault();
      const editor = refs.promptEditor.current;
      if (!acceptsInput() && !(editor?.paste && editor.visible())) return;
      const pane = refs.paneId.current ?? null;
      const input = refs.inputSession.current;
      void runPasteOperation(async () => {
        await pasteAtPane(files, pane, input);
      }).catch((e) => ui.setUploadError(String(e)));
    },
    { signal },
  );
  container.addEventListener("paste", onPaste, { signal });
  document.addEventListener("paste", onPaste, capture);

  return () => {
    promptSenders.delete(term);
    data.dispose();
    for (const { src } of refs.pastedImages.values()) URL.revokeObjectURL(src);
    refs.pastedImages.clear();
    cancelNativePasteFallback();
    disposePasteOperations();
  };
}
