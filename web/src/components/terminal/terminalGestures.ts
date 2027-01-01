import { AgentSelection, hasAgentPrompt } from "../../terminalAgentSelection";
import {
  shortcutMatches,
  terminalLinkModifierMatches,
} from "../../shortcutPreferences";
import { store } from "../../store";
import {
  type ClipboardContent,
  copyTextFromUserGesture,
  type PendingClipboardWrite,
  reserveClipboardWrite,
  TERMINAL_CLIPBOARD_WINDOW_MS,
} from "../../terminalClipboard";
import { terminalMouseUsesSelection } from "../../terminalEndpointPresentation";
import {
  terminalPointerShouldBlurInput,
  terminalTapOpensInput,
  terminalTouchShouldDismissInput,
} from "../../terminalFocus";
import { terminalWheelScroll } from "../../terminalScroll";
import { terminalSelectedText } from "../../terminalTouchSelection";
import {
  cancelEvent,
  copyFinishedSelection,
  isSafariBrowser,
  terminalClipboardRoot,
  shouldAvoidVirtualKeyboard,
  swallowEvent,
  type TerminalSession,
} from "./terminalSession";
import { TouchScroll } from "./terminalTouchScroll";
import { editorPan } from "./editorPan";
import { isEditableElement } from "../../utils";
import {
  terminalSelectionContent,
  terminalAgentCopyContent,
} from "../../terminalRichCopy";

/** How long the program's own copy may take to replace the drawn one. */
const REFINE_COPY_MS = 1500;

const TERMINAL_TOUCH_TAP_SLOP_PX = 8;

/** Let a draft or completion list consume its own vertical scroll first. */
export function editorWheelToTerminal(event: WheelEvent) {
  const target = event.target as Element | null;
  if (
    event.defaultPrevented ||
    !target?.closest?.(".prompt-editor, .shell-editor")
  )
    return false;
  // Firefox chooses wheel units on the first delta access.
  void event.deltaMode;
  const dy = event.deltaY;
  if (!dy) return false;
  const scroller = target.closest(
    ".prompt-editor-textarea, .cm-scroller, [role=listbox]",
  );
  return (
    !scroller ||
    (dy < 0
      ? scroller.scrollTop <= 0
      : scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1)
  );
}

/**
 * The terminal's touch scroll, shared by one-finger drags and two-finger
 * pans (terminalPinch): the engine's own scrollback moves on a herdr-core
 * main screen; otherwise Herdr scrolls its scrollback, or forwards wheel
 * input to a mouse-reporting or full-screen app, and a read-only viewer's
 * request opens its local history view (paneControl).
 */
export function terminalTouchScroll(session: TerminalSession): TouchScroll {
  const { refs, ui, term, presentation, signal, smoothScroll } = session;
  let panning = false;
  const scroll = new TouchScroll({
    touch(time) {
      panning = false;
      smoothScroll.touch(time);
    },
    drag(pixels, at, time) {
      const id = refs.desiredTerminal.current;
      if (
        !id ||
        presentation.selectionDrag ||
        term.hasSelection() ||
        store.terminalScrollReason(id, presentation.mouseReporting)
      )
        return;
      session.invalidateLinks(true);
      ui.setFileLinkMenu(null);
      const pan = editorPan.get(session.container);
      if (pan && (pixels > 0 || !term.scrollPresentation().backRows))
        pixels = pan(pixels);
      panning = pixels === 0;
      if (panning) return;
      smoothScroll.drag(pixels, at, time);
    },
    release(speed, time) {
      smoothScroll.release(panning ? 0 : speed, time);
    },
  });
  signal.addEventListener("abort", () => scroll.stop());
  return scroll;
}

// Mouse selections copy on release and extend through history. Touch drags
// scroll, a long-press selects, and a tap on the input rows opens the keyboard.
export function installTerminalGestures(
  session: TerminalSession,
  scroll: TouchScroll,
): () => void {
  const { refs, ui, container, term } = session;
  const { desiredTerminal } = refs;
  const { signal, applePlatform, presentation, history, touch } = session;
  const { smoothScroll } = session;
  const { openTerminalInput, closeTerminalInput } = session;
  const agent = new AgentSelection(term, applePlatform);
  let lastPointerType = "";
  // WebKit lacks sourceCapabilities. Compatibility mouse events retain the
  // touch pointer type until a genuine mouse pointerdown replaces it.
  const isTouchMouse = (e: MouseEvent) => {
    const capabilities = (
      e as MouseEvent & { sourceCapabilities?: { firesTouchEvents: boolean } }
    ).sourceCapabilities;
    return capabilities?.firesTouchEvents ?? lastPointerType === "touch";
  };
  const capture = { capture: true, signal };
  const selectionChange = term.onSelectionChange(() => {
    if (
      !presentation.selectionDrag &&
      !presentation.writePending &&
      !term.hasSelection()
    )
      history.reset();
    presentation.flush();
  });
  const selectionResize = term.onResize(() => {
    session.invalidateLinks();
    refs.linkReady.current = false;
    session.latestLinkFrame = undefined;
    ui.setFileLinkMenu(null);
    touch.reset();
    history.reset();
    smoothScroll.reset();
    onSelectionBlur();
    term.clearSelection();
    presentation.cancelSelection();
  });

  const onCopy = (e: ClipboardEvent) => {
    if ((!term.hasSelection() && !history.active) || !e.clipboardData) return;
    const selectedText =
      history.text ??
      (touch.active ? terminalSelectedText(term) : term.getSelection());
    if (!selectedText) return;
    cancelEvent(e);
    const content = terminalSelectionContent(
      selectedText,
      term,
      terminalClipboardRoot(refs),
      refs.agentPane.current,
    );
    refs.localCopyUntil.current =
      performance.now() + TERMINAL_CLIPBOARD_WINDOW_MS;
    e.clipboardData.setData("text/plain", content.text);
    if (content.html) e.clipboardData.setData("text/html", content.html);
  };
  container.addEventListener("copy", onCopy, capture);
  // WebKit enables Copy only for a DOM range selection unless beforecopy is
  // cancelled; the terminal's input holds just a caret, so opt in explicitly.
  const onBeforeCopy = (e: Event) => {
    if (term.hasSelection() || history.active) e.preventDefault();
  };
  container.addEventListener("beforecopy", onBeforeCopy, capture);

  let selectionDragActive = false;
  // A drag handed to the pane app (mouse reporting) may end in an OSC 52
  // copy that arrives after the gesture; reserve the write while it lasts.
  let appDragStart: { x: number; y: number } | null = null;
  // The engine selects on pointer events; these capture listeners run first.
  const onTerminalPointerDown = (e: PointerEvent) => {
    if (e.pointerType === "touch") clearAgentSelection();
    if (touch.active && e.pointerType !== "touch") touch.reset();
    if (
      e.pointerType === "touch" ||
      (e.pointerType !== "mouse" &&
        window.matchMedia("(pointer: coarse)").matches)
    ) {
      // Touch gestures (below) own fingers; the engine never sees them.
      swallowEvent(e);
      if (e.pointerType !== "touch") closeTerminalInput();
      return;
    }
    // A physical mouse on a hybrid desktop retains normal terminal input.
    openTerminalInput(
      term,
      refs.composerOpen.current || refs.touchSelection.current?.active === true,
    );
    // Shift-extension, native selection and application presses all read
    // the unshifted grid. Resolve its origin before any of them hit-test.
    smoothScroll.snap(e.clientY);
    if (
      e.button === 0 &&
      e.target === term.screen &&
      presentation.mouseReporting &&
      term.modes.mouseTrackingMode !== "none" &&
      (refs.agentPane.current || hasAgentPrompt(term))
    ) {
      history.reset();
      if (agent.start(e)) {
        swallowEvent(e);
        term.focus();
        if (e.isTrusted) term.screen.setPointerCapture(e.pointerId);
        presentation.beginSelection(() => {});
        return;
      }
    }
    clearAgentSelection();
    if (
      e.button === 0 &&
      e.shiftKey &&
      history.extendTo(e.clientX, e.clientY)
    ) {
      // Shift-click after scrolling extends a selection across history.
      swallowEvent(e);
      if (history.text) copyFinishedSelection(history.text, refs);
      return;
    }
    if (
      !terminalMouseUsesSelection(presentation.mouseReporting, e, applePlatform)
    ) {
      appDragStart =
        e.button === 0 && presentation.mouseReporting
          ? { x: e.clientX, y: e.clientY }
          : null;
      return;
    }
    appDragStart = null;
    if (e.button !== 0) return;
    selectionDragActive = true;
    history.reset();
    // Frames hold while the drag selects, so it copies what was displayed.
    presentation.beginSelection(() => {});
  };
  const onDocumentPointerMove = (e: PointerEvent) => {
    if (agent.owns(e)) {
      swallowEvent(e);
      if (!(e.buttons & 1)) onSelectionBlur();
      else {
        agent.move(e);
        if (agent.reporting) presentation.cancelSelection();
      }
      return;
    }
    if (
      e.pointerType === "mouse" &&
      history.move(
        e,
        presentation.selectionDrag && !(e.altKey && !applePlatform),
      )
    )
      swallowEvent(e);
  };
  const reserveAppCopy = () => {
    refs.localCopyUntil.current = 0;
    session.reservedClipboard?.cancel();
    const root = terminalClipboardRoot(refs);
    session.reservedClipboard = reserveClipboardWrite(
      TERMINAL_CLIPBOARD_WINDOW_MS,
      (text) => terminalAgentCopyContent(text, root),
    );
  };
  // What the screen shows is copied at once. The program gets the drag as well
  // and copies its own text, which knows the Markdown behind the rows; that
  // replaces the first copy when it arrives, and its highlight replaces ours.
  let copied: ClipboardContent | undefined;
  const copyAgentSelection = (text: string) => {
    session.refining?.reserved?.cancel();
    session.refining = null;
    const root = terminalClipboardRoot(refs);
    // WebKit writes only what a gesture began: one write waits for the better
    // text, a moment at most.
    let reserved: PendingClipboardWrite | null = null;
    copied = copyFinishedSelection(text, refs, async (content) => {
      if (isSafariBrowser())
        reserved = reserveClipboardWrite(
          REFINE_COPY_MS,
          (markdown) => terminalAgentCopyContent(markdown, root),
          content,
        );
      if (!reserved)
        await copyTextFromUserGesture(content.text, { html: content.html });
    });
    if (!copied || !agent.replay()) return;
    const refining = {
      copied,
      until: performance.now() + REFINE_COPY_MS,
      reserved,
      done(content: ClipboardContent) {
        copied = content;
        if (agent.active && !agent.pending) {
          agent.handOff();
          presentation.flush();
        }
      },
    };
    session.refining = refining;
  };
  const onDocumentPointerUp = (e: PointerEvent) => {
    if (agent.owns(e)) {
      swallowEvent(e);
      const action = agent.finish(e);
      if (action === "app") reserveAppCopy();
      if (action === "copy" && term.hasSelection())
        copyAgentSelection(term.getSelection());
      presentation.cancelSelection();
      return;
    }
    history.finish();
    if (
      appDragStart &&
      e.button === 0 &&
      Math.hypot(e.clientX - appDragStart.x, e.clientY - appDragStart.y) > 4
    ) {
      reserveAppCopy();
    }
    appDragStart = null;
  };
  // After the engine finished the gesture: its selection is final.
  const onSelectionReleased = (e: PointerEvent) => {
    if (
      selectionDragActive &&
      e.button === 0 &&
      !terminalLinkModifierMatches(e)
    ) {
      // Copy inside the release itself: Safari only allows clipboard
      // writes during the gesture.
      const selected = history.text ?? term.getSelection();
      if (selected) copyFinishedSelection(selected, refs);
    }
    selectionDragActive = false;
    presentation.cancelSelection();
  };
  const onSelectionBlur = () => {
    touch.cancelPending();
    history.finish();
    if (selectionDragActive || agent.pending) presentation.cancelSelection();
    agent.cancel();
    appDragStart = null;
    selectionDragActive = false;
  };
  container.addEventListener("pointerdown", onTerminalPointerDown, capture);
  window.addEventListener(
    "blur",
    () => {
      scroll.stop();
      resetTouch();
      onSelectionBlur();
    },
    { signal },
  );
  term.screen.addEventListener("pointercancel", onSelectionBlur, { signal });
  term.screen.addEventListener(
    "lostpointercapture",
    (e) => {
      if (agent.owns(e) || selectionDragActive) onSelectionBlur();
    },
    { signal },
  );
  const clearAgentSelection = () => {
    if (!agent.active || agent.pending) return;
    agent.clear();
    presentation.flush();
  };
  document.addEventListener(
    "keydown",
    (e) => {
      if (
        !agent.active ||
        !container.contains(e.target as Node) ||
        ["Shift", "Alt", "Control", "Meta"].includes(e.key)
      )
        return;
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key.toLowerCase() === "c" || e.code === "KeyC")
      ) {
        swallowEvent(e);
        if (agent.handed && copied)
          void copyTextFromUserGesture(copied.text, { html: copied.html });
        else copyFinishedSelection(term.getSelection(), refs);
      } else if (!shortcutMatches(e, "terminal.copy")) clearAgentSelection();
    },
    capture,
  );
  document.addEventListener(
    "pointerdown",
    (e) => {
      // A new physical gesture anywhere ends a history drag.
      if (e.isTrusted && history.active) history.finish();
    },
    capture,
  );
  document.addEventListener("pointerup", onDocumentPointerUp, capture);
  document.addEventListener("pointerup", onSelectionReleased, { signal });
  document.addEventListener("pointermove", onDocumentPointerMove, capture);

  const onWheel = (e: WheelEvent) => {
    if (session.replayingWheel) return;
    const fromEditor = !container.contains(e.target as Node);
    if (fromEditor && !editorWheelToTerminal(e)) return;
    if (agent.pending && !agent.reporting) {
      cancelEvent(e);
      return;
    }
    clearAgentSelection();
    session.invalidateLinks(true);
    ui.setFileLinkMenu(null);
    touch.cancelPending();
    if (touch.active) {
      swallowEvent(e);
      return;
    }
    // Read the unit before either axis: Firefox can expose legacy pixel
    // conversions when a listener first touches deltaY.
    const { deltaMode, deltaY } = e;
    const selectionScroll = terminalWheelScroll(deltaY, deltaMode, term.rows);
    if (
      selectionScroll &&
      history.wheel(
        selectionScroll.direction,
        selectionScroll.lines,
        (e.buttons & 1) === 1 || presentation.selectionDrag,
      )
    ) {
      smoothScroll.snap();
      cancelEvent(e);
      return;
    }
    if (presentation.mouseReporting !== undefined) {
      // The local scrollback scrolls under a selection, which keeps its text.
      if (
        presentation.selectionDrag ||
        (term.hasSelection() && !smoothScroll.local)
      ) {
        cancelEvent(e);
        return;
      }
      // Only modified wheels still need the engine's mouse encoder.
      if (
        presentation.mouseReporting &&
        !refs.composerOpen.current &&
        !refs.viewOnly.current &&
        term.modes.mouseTrackingMode !== "none"
      ) {
        if (!session.acceptsEndpointInput()) {
          swallowEvent(e);
          return;
        }
        if (e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) {
          smoothScroll.snap();
          if (!fromEditor && session.acceptsInput()) return;
          swallowEvent(e);

          // Let the engine encode only this wheel event, not keyboard input.
          session.replayingWheel = true;
          try {
            term.screen.dispatchEvent(new WheelEvent("wheel", e));
          } finally {
            session.replayingWheel = false;
          }
          return;
        }
      }
    }
    const terminalId = desiredTerminal.current;
    if (
      !terminalId ||
      store.terminalScrollReason(terminalId, presentation.mouseReporting)
    ) {
      smoothScroll.snap();
      cancelEvent(e);
      return;
    }
    if (deltaY === 0) return;
    smoothScroll.wheel(deltaY, deltaMode, { x: e.clientX, y: e.clientY }, e);
    cancelEvent(e);
  };
  // The editors are siblings of the canvas. Keep the original event (including
  // trackpad and detent hints) and the terminal's selection/input gates.
  (container.parentElement ?? container).addEventListener("wheel", onWheel, {
    ...capture,
    passive: false,
  });

  const onTouchSelectionEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !touch.active) return;
    swallowEvent(event);
    touch.reset();
  };
  document.addEventListener("keydown", onTouchSelectionEscape, capture);

  let touchStartX: number | null = null;
  let touchStartY: number | null = null;
  // One finger drives the shared touch scroll; two drive it from the pinch.
  let touchScrolls = false;
  let touchMoved = false;
  let touchSelectionBeforeTouch = false;
  const resetTouch = () => {
    touchStartX = null;
    touchStartY = null;
    touchScrolls = false;
    touchMoved = false;
  };
  const onTouchStart = (e: TouchEvent) => {
    lastPointerType = "touch";
    if (e.touches.length !== 1) {
      session.retireTouchLink();
      touchMoved = true;
      // A finger left over from a pinch or swipe must not scroll.
      touchScrolls = false;
      touch.cancelPending();
      if (!touch.active) presentation.cancelSelection();
      return;
    }
    e.stopPropagation();
    const point = e.touches[0];
    const at = { x: point.clientX, y: point.clientY };
    touchStartX = at.x;
    touchStartY = at.y;
    touchScrolls = true;
    touchMoved = false;
    touchSelectionBeforeTouch = touch.active;
    scroll.begin(at.y, performance.now());
    touch.start(at);
  };
  const onTouchMove = (e: TouchEvent) => {
    if (e.touches.length !== 1 || !touchScrolls) return;
    const point = e.touches[0];
    const at = { x: point.clientX, y: point.clientY };
    touch.move(at);
    if (
      touchStartX !== null &&
      touchStartY !== null &&
      Math.hypot(at.x - touchStartX, at.y - touchStartY) >
        TERMINAL_TOUCH_TAP_SLOP_PX
    ) {
      touchMoved = true;
      if (!touch.active) presentation.cancelSelection();
    }
    if (touchMoved && !touch.active) scroll.move(at.y, at, performance.now());
    cancelEvent(e);
  };
  const onTouchEnd = (e: TouchEvent) => {
    // A drag flings on; a tap or a selection drag stops.
    if (touchScrolls) {
      if (touchMoved && !touch.active) scroll.release(performance.now());
      else scroll.stop();
    }
    touch.cancelPending();
    // A long-press that just selected a word copies it on release.
    if (touch.active && !touchSelectionBeforeTouch)
      copyFinishedSelection(terminalSelectedText(term), refs);
    touchSelectionBeforeTouch = touch.active;
    if (!touch.active) presentation.cancelSelection();
    const tapped = touchStartX !== null && touchStartY !== null && !touchMoved;
    const endTouch = e.changedTouches[0];
    const screen = term.screenBounds();
    // Taps on the agent input rows mean "type here": open the keyboard, or
    // keep it open. Taps higher up are for reading and dismiss it.
    const inInputZone =
      tapped &&
      !touch.active &&
      !!endTouch &&
      screen.height > 0 &&
      terminalTapOpensInput(
        Math.floor(
          ((endTouch.clientY - screen.top) / screen.height) * term.rows,
        ),
        term.rows,
        term.buffer.active.cursorY,
      );
    const openInput =
      inInputZone &&
      !refs.inputActive.current &&
      !refs.composerOpen.current &&
      !refs.viewOnly.current &&
      session.acceptsEndpointInput() &&
      refs.isActivePane.current;
    const dismissInput =
      !inInputZone &&
      terminalTouchShouldDismissInput(
        touchStartX !== null && touchStartY !== null,
        touchMoved,
        refs.inputActive.current,
      );
    resetTouch();
    // Cancel compatibility mouse events before the engine can see them.
    swallowEvent(e);
    if (dismissInput) closeTerminalInput();
    if (openInput) {
      // Focus inside touchend: iOS only raises the keyboard for a focus()
      // made during the gesture.
      openTerminalInput(term, false);
      term.focus();
    }
  };
  const onTouchCancel = () => {
    if (touchScrolls) scroll.stop();
    session.retireTouchLink();
    touch.cancelPending();
    if (!touch.active) presentation.cancelSelection();
    resetTouch();
  };
  const onDocumentPointerDown = (e: PointerEvent) => {
    if (e.pointerType) lastPointerType = e.pointerType;
    const targetInsideTerminal =
      e.target instanceof Node && container.contains(e.target);
    if (
      !targetInsideTerminal &&
      !(
        e.target instanceof Element &&
        e.target.closest(".terminal-touch-selection-ui")
      )
    ) {
      clearAgentSelection();
      touch.cancelPending();
      if (touch.active) touch.reset();
    }
    if (
      !terminalPointerShouldBlurInput(
        shouldAvoidVirtualKeyboard(),
        isEditableElement(e.target),
        targetInsideTerminal,
      )
    )
      return;
    term.textarea.blur();
  };
  const onTerminalFocus = () => {
    if (touch.active) {
      term.blur();
      return;
    }
    if (!shouldAvoidVirtualKeyboard() || refs.inputActive.current) return;
    // Fine-mouse/physical-keyboard focus restoration also works in a narrow layout.
    if (
      lastPointerType === "mouse" ||
      (!window.matchMedia("(any-pointer: coarse)").matches &&
        lastPointerType !== "touch")
    ) {
      openTerminalInput(
        term,
        refs.composerOpen.current ||
          refs.touchSelection.current?.active === true,
      );
    } else {
      term.blur();
    }
  };
  const blockMobileMouse = (e: MouseEvent) => {
    if (
      (lastPointerType === "mouse" ||
        !window.matchMedia("(pointer: coarse)").matches) &&
      !isTouchMouse(e)
    )
      return;
    swallowEvent(e);
  };
  // A click beside the grid (the letterbox of a followed, smaller grid, or
  // the padding) still aims at the terminal: focus its input, so the next
  // keystroke goes there and takes control. The click itself takes nothing.
  container.addEventListener(
    "mousedown",
    (e) => {
      const target = e.target;
      if (
        e.button !== 0 ||
        isTouchMouse(e) ||
        !(target instanceof Element) ||
        target === term.screen ||
        target === term.textarea ||
        target.closest("a, button, input, textarea, [contenteditable]")
      )
        return;
      e.preventDefault();
      term.focus();
    },
    { signal },
  );
  term.textarea.addEventListener("focus", onTerminalFocus, { signal });
  for (const event of ["mouseup", "click", "dblclick", "contextmenu"] as const)
    container.addEventListener(event, blockMobileMouse, capture);
  container.addEventListener("touchstart", onTouchStart, {
    ...capture,
    passive: true,
  });
  container.addEventListener("touchmove", onTouchMove, {
    ...capture,
    passive: false,
  });
  container.addEventListener("touchend", onTouchEnd, {
    ...capture,
    passive: false,
  });
  container.addEventListener("touchcancel", onTouchCancel, capture);
  document.addEventListener("pointerdown", onDocumentPointerDown, capture);
  return () => {
    selectionChange.dispose();
    selectionResize.dispose();
  };
}
