import { isInstanceAdmin } from "../../principal";
import type { ProtocolClient } from "../../api";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { normalizeTerminalFontFamily } from "../../appearance";
import { t } from "../../i18n";
import { keyboardKindNow } from "../../hardwareKeyboard";
import { activePaneIdForSnapshot } from "../../paneJump";
import { onProthyraResume } from "../../prothyra";
import { noteTerminalAttached } from "../../startupGate";
import { store } from "../../store";
import { terminalConnectionKey } from "../../terminalConnection";
import {
  type ResolvedTerminalFile,
  TerminalFileResolutionCache,
} from "../../terminalFileLinks";
import { terminalFocusBlockedByOverlay } from "../../terminalFocus";
import {
  readTerminalRecoveryReloadAt,
  shouldArmTerminalRecoveryResume,
  shouldReloadTerminalAfterResume,
  writeTerminalRecoveryReloadAt,
} from "../../terminalRecovery";
import {
  terminalAttachWatchdogMs,
  terminalEndpointViewportSize,
} from "../../terminalResize";
import type { TerminalEngine, TerminalTheme } from "../../terminalEngine";
import { attachHostTheme } from "../../terminalThemes";
import { terminalPageScroll } from "../../terminalScroll";
import { terminalScreens } from "../../touchGestures";
import { installTerminalKeyboard } from "./terminalKeyboard";
import {
  installTerminalGestures,
  terminalTouchScroll,
} from "./terminalGestures";
import { installTerminalPinch } from "./terminalPinch";
import {
  applyTerminalFollowScale,
  detachTerminal,
  focusTerminalEndpoint,
  openTerminalSession,
  shouldAvoidVirtualKeyboard,
  terminalDensity,
  terminalLocalHistory,
  type TerminalSessionBindings,
  type TerminalViewInputs,
} from "./terminalSession";
import { isEditableElement } from "../../utils";

/** The view callbacks a session runs: fit, focus, scroll, file paths. */
export function useTerminalBindings(
  view: TerminalViewInputs,
): TerminalSessionBindings {
  const { container, client, identity, refs, ui } = view;
  const { applyModifiers, applyKeyModifiers } = view;
  const { assertInputAllowed, closeTerminalInput, openTerminalInput } = view;
  const { takeControlOnInput } = view;
  // One deferred focus attempt at a time: every frame asks for one.
  const focusPending = useRef(false);
  const focusTerminalSoon = useCallback(() => {
    if (focusPending.current || !refs.isActivePane.current) return;
    // Touch devices keep the terminal's input shut until a tap there; with a
    // hardware keyboard only a local editor may take focus for the user.
    const blocked = () =>
      shouldAvoidVirtualKeyboard() && keyboardKindNow() !== "hardware";
    if (
      refs.composerOpen.current ||
      refs.touchSelection.current?.active === true ||
      blocked()
    )
      return;
    // Already typing here, as while frames stream in: nothing to schedule.
    const focused = document.activeElement;
    if (
      refs.promptEditor.current?.hasFocus() ||
      (focused && refs.term.current?.element.contains(focused))
    )
      return;
    focusPending.current = true;
    requestAnimationFrame(() => {
      window.setTimeout(() => {
        focusPending.current = false;
        if (
          !client.isCurrent() ||
          !refs.isActivePane.current ||
          refs.composerOpen.current ||
          refs.touchSelection.current?.active === true ||
          blocked()
        )
          return;
        const term = refs.term.current;
        const active = document.activeElement;
        const activeElement = active instanceof HTMLElement ? active : null;
        // A terminal or a prompt editor (of any pane) is input this pane may
        // take over; other editable fields keep their focus.
        const activeIsTerminalInput = !!activeElement?.closest(
          ".terminal-engine, .prompt-editor, .shell-editor",
        );
        if (!term || (isEditableElement(active) && !activeIsTerminalInput))
          return;
        // Streaming frames must not steal focus from an open popover, dialog,
        // or menu: moving focus out of an overlay dismisses it.
        if (terminalFocusBlockedByOverlay(activeElement, document)) return;
        // Keep whichever of this pane's inputs has focus; otherwise its
        // prompt editor, when shown, is where typing goes.
        const editor = refs.promptEditor.current;
        if (editor?.hasFocus() || term.element.contains(activeElement)) return;
        refs.automaticFocus.current = true;
        try {
          if (editor?.focus() || shouldAvoidVirtualKeyboard()) return;
          term.focus();
        } finally {
          refs.automaticFocus.current = false;
        }
      }, 0);
    });
  }, [client, refs]);
  // Fits the terminal to its container, unless the container is hidden or
  // unmounted (e.g. the diff/files view covers it with display:none). Fitting
  // a hidden container would collapse the terminal to a 2x1 minimum and leak a
  // bogus resize to the server, so callers must treat null as "keep the last
  // known size everywhere".
  const fitVisibleTerminal = useCallback(
    (forAttach = false) => {
      const term = refs.term.current;
      if (!term) return null;
      if (!container || !container.isConnected) return null;
      if (container.clientWidth === 0 || container.clientHeight === 0) {
        return null;
      }
      // Another device sizes the pane: keep the grid at its size and scale it
      // to fit. There is no size of ours to send.
      if (refs.followShared.current && !forAttach) {
        applyTerminalFollowScale(term, container, true, refs.followPan.current);
        return null;
      }
      applyTerminalFollowScale(term, container, false);
      term.fit();
      return { cols: term.cols, rows: term.rows };
    },
    [container, refs],
  );
  const scrollPage = useCallback(
    (direction: "up" | "down", amount: "full" | "half" = "full") => {
      const term = refs.term.current;
      if (!term) return;
      if (shouldAvoidVirtualKeyboard()) term.textarea.blur();
      const page = terminalPageScroll(direction, term.rows, amount);
      // A herdr-core main screen pages through its own scrollback.
      if (
        refs.smoothScroll.current?.page(
          page.direction === "up" ? page.lines : -page.lines,
        )
      ) {
        ui.setFileLinkMenu(null);
        return;
      }
      refs.smoothScroll.current?.snap();
      const targetTerminalId =
        refs.desiredTerminal.current ?? refs.paneTerminalId.current;
      if (
        !targetTerminalId ||
        (amount === "half" && store.terminalScrollReason(targetTerminalId))
      )
        return;
      refs.linkRevision.current++;
      term.refresh();
      ui.setFileLinkMenu(null);
      client
        .call("terminal.scroll", { terminal_id: targetTerminalId, ...page })
        .catch(() => {});
    },
    [client, refs, ui],
  );
  const fileResolution = useMemo(
    () =>
      new TerminalFileResolutionCache(
        async (_scopeId, workspaceId, candidates) => {
          const pane_id = refs.paneId.current;
          const absolute = (path: string) =>
            isInstanceAdmin() && /^(?:~?\/|[a-z]:[\\/])/i.test(path);
          const batches = await Promise.all(
            [false, true].map(async (host) => {
              const paths = candidates.filter(
                (path) => absolute(path) === host,
              );
              if (!paths.length) return [];
              const result = (await client.call("file.resolve", {
                workspace_id: workspaceId,
                pane_id,
                paths,
                scope: host ? "filesystem" : undefined,
              })) as { files?: unknown[] };
              return result.files ?? [];
            }),
          );
          const result = { files: batches.flat() };
          if (!client.isCurrent() || !Array.isArray(result?.files)) {
            return [];
          }
          return result.files.flatMap((value): ResolvedTerminalFile[] => {
            if (!value || typeof value !== "object") return [];
            const file = value as Record<string, unknown>;
            return typeof file.candidate === "string" &&
              typeof file.path === "string"
              ? [
                  {
                    candidate: file.candidate,
                    path:
                      typeof file.absolute_path === "string"
                        ? file.absolute_path
                        : file.path,
                  },
                ]
              : [];
          });
        },
        { isScopeCurrent: () => client.isCurrent() },
      ),
    [client, refs],
  );
  const scopeKey = terminalConnectionKey(identity);
  const resolveFilePaths = useCallback(
    async (paths: string[]) => {
      const workspaceId = refs.workspaceId.current;
      if (!workspaceId) return new Map<string, string>();
      const pane = refs.paneId.current;
      const resolved = await fileResolution.resolve(
        scopeKey + "\0" + pane,
        workspaceId,
        paths,
      );
      return client.isCurrent() &&
        refs.paneId.current === pane &&
        refs.workspaceId.current === workspaceId
        ? resolved
        : new Map<string, string>();
    },
    [client, scopeKey, refs, fileResolution],
  );
  return useMemo(
    () => ({
      container,
      client,
      identity,
      refs,
      ui,
      applyModifiers,
      applyKeyModifiers,
      assertInputAllowed,
      takeControlOnInput,
      closeTerminalInput,
      openTerminalInput,
      fitVisibleTerminal,
      focusTerminalSoon,
      resolveFilePaths,
      scrollPage,
    }),
    [
      applyKeyModifiers,
      applyModifiers,
      assertInputAllowed,
      takeControlOnInput,
      closeTerminalInput,
      client,
      container,
      fitVisibleTerminal,
      focusTerminalSoon,
      openTerminalInput,
      refs,
      resolveFilePaths,
      scrollPage,
      identity,
      ui,
    ],
  );
}

/** Owns the terminal, recreated whenever the bindings change. */
export function useTerminalSession(bindings: TerminalSessionBindings) {
  useEffect(() => {
    if (!bindings.container) return;
    const session = openTerminalSession(bindings);
    const disposeKeyboard = installTerminalKeyboard(session);
    // One finger and two scroll alike, through one driver.
    const touchScroll = terminalTouchScroll(session);
    // Before the gestures, whose touchend stops later listeners.
    const disposePinch = installTerminalPinch(session, touchScroll);
    const disposeGestures = installTerminalGestures(session, touchScroll);
    return () =>
      session.dispose(() => {
        disposePinch();
        disposeGestures();
        disposeKeyboard();
      });
  }, [bindings]);
}

/** Attaches the pane's terminal, again after reconnects and resumes. */
export function useTerminalAttach(
  bindings: TerminalSessionBindings,
  term: TerminalEngine | null,
  paneTerminalId: string | null,
  {
    status,
    attachEpoch,
    attachRetry,
    terminalTheme,
  }: {
    status: string;
    attachEpoch: number;
    attachRetry: number;
    terminalTheme: TerminalTheme;
  },
) {
  const { client, refs, ui, fitVisibleTerminal, focusTerminalSoon } = bindings;
  const terminalThemeRef = useRef(terminalTheme);
  terminalThemeRef.current = terminalTheme;
  const terminalAttachEpoch = useRef(attachEpoch);
  const attachTimeoutTerminal = useRef<string | null>(null);
  // Timestamp of the last foreground resume; gates the last-resort reload.
  const resumedAt = useRef<number | null>(null);
  // When the page last became hidden; measures the suspension length.
  const hiddenAt = useRef<number | null>(null);
  useEffect(() => {
    if (!client.isCurrent()) return;
    const { desiredTerminal, attachedTerminal, attachingTerminal } = refs;
    const { attachWatchdog, attachTimeouts, renderedTerminal } = refs;
    if (desiredTerminal.current !== paneTerminalId || status !== "connected")
      refs.presentation.current?.reset();
    if (terminalAttachEpoch.current !== attachEpoch) {
      refs.presentation.current?.reset();
      // A reset discards queued paints, including an acknowledged base
      // that may not have reached the screen before the socket changed.
      refs.resumeFrame.current = null;
      terminalAttachEpoch.current = attachEpoch;
      attachedTerminal.current = null;
      attachingTerminal.current = null;
      attachTimeouts.current = 0;
      attachTimeoutTerminal.current = null;
      attachWatchdog.cancel();
    }
    if (!paneTerminalId) {
      desiredTerminal.current = null;
      attachWatchdog.cancel();
      ui.setTerminalLoading(false);
      ui.setTerminalAttachError("");
      return;
    }
    desiredTerminal.current = paneTerminalId;
    if (status !== "connected") {
      attachedTerminal.current = null;
      attachingTerminal.current = null;
      attachWatchdog.cancel();
      ui.setTerminalLoading(false);
      ui.setTerminalAttachError("");
      return;
    }
    if (!term) return;
    focusTerminalSoon();
    if (attachedTerminal.current === paneTerminalId) return;
    if (attachingTerminal.current === paneTerminalId) return;
    const terminalId = paneTerminalId;
    const staleTerminalIds = [
      attachedTerminal.current,
      attachingTerminal.current,
    ].filter(
      (id, index, ids): id is string =>
        !!id && id !== terminalId && ids.indexOf(id) === index,
    );
    for (const staleTerminalId of staleTerminalIds) {
      detachTerminal(client, staleTerminalId);
    }
    if (staleTerminalIds.length > 0) {
      attachedTerminal.current = null;
      attachingTerminal.current = null;
    }
    if (attachTimeoutTerminal.current !== terminalId) {
      attachTimeoutTerminal.current = terminalId;
      attachTimeouts.current = 0;
    }
    const measuring = refs.controlMode.current && !document.hidden;
    const fitSize = fitVisibleTerminal(measuring);
    // Wait until a sizing container has been laid out (non-zero bounds) before
    // attaching, rather than pushing a provisional 80x24 size that shrinks and
    // reflows the pane as soon as ResizeObserver reports its real dimensions.
    if (!fitSize && (measuring || !refs.followShared.current)) {
      return;
    }
    attachingTerminal.current = terminalId;
    ui.setTerminalLoading(true);
    ui.setTerminalAttachError("");
    const attachAttempt = attachWatchdog.begin();
    const cols = fitSize?.cols ?? term.cols;
    const rows = fitSize?.rows ?? term.rows;
    const paneLayout = refs.paneLayout.current;
    const surfaceSize = terminalEndpointViewportSize(
      { cols, rows },
      paneLayout?.tab_id === refs.paneTabId.current ? paneLayout : null,
      refs.paneId.current,
    );
    // Keep the current buffer when re-attaching the same terminal (watchdog
    // retry, reconnect) to avoid a blank flash and preserve scrollback.
    if (renderedTerminal.current !== terminalId) {
      if (renderedTerminal.current)
        terminalScreens.keep?.(renderedTerminal.current, term);
      term.reset();
      refs.presentation.current?.screenChanged();
      refs.resumeFrame.current = null;
      renderedTerminal.current = terminalId;
      const seq =
        refs.paneId.current &&
        refs.restoreScreen.current?.(refs.paneId.current, terminalId);
      if (typeof seq === "number")
        refs.resumeFrame.current = { terminalId, seq };
    }
    if (!fitSize) refs.resizeSync.current?.reset();
    else refs.resizeSync.current?.markAttached({ cols, rows });
    store.setTerminalEndpoint(client, terminalId, null);
    const attachStartedAt = performance.now();
    const useBinaryDeltaV2 =
      client.supports?.("terminal_stream_delta_v2") === true &&
      client.supports?.("terminal_binary_frames") === true;
    const rpc: ProtocolClient = client;
    rpc
      .call("terminal.attach", {
        terminal_id: terminalId,
        ...attachHostTheme(
          terminalThemeRef.current,
          client.supports?.("terminal_attach_host_theme"),
        ),
        ...(refs.paneId.current ? { pane_id: refs.paneId.current } : {}),
        cols,
        rows,
        // Use binary delta-v2 + adaptive dictionary compression when the bridge
        // supports it; otherwise fall back to acknowledged row updates.
        ...(useBinaryDeltaV2
          ? {
              encoding: "ansi" as const,
              delta_v2: true,
              // A chunk budget can turn a large band shift into a clear and
              // several visible partial repaints. Keep each delta atomic.
              binary: true,
              ...(client.supports?.("terminal_stream_adaptive")
                ? { adaptive: true }
                : {}),
            }
          : { frame_delta: true }),
        resume_seq:
          refs.resumeFrame.current?.terminalId === terminalId
            ? refs.resumeFrame.current.seq
            : undefined,
        prepare_mic: !refs.viewOnly.current && refs.isActivePane.current,
        ...(client.supports?.("terminal_local_history")
          ? { history_lines: terminalLocalHistory().attach }
          : {}),
        ...(surfaceSize
          ? { surface_cols: surfaceSize.cols, surface_rows: surfaceSize.rows }
          : {}),
      })
      .then(
        (result) => {
          noteTerminalAttached();
          if (!client.isCurrent() || !attachWatchdog.isCurrent(attachAttempt))
            return;
          if (desiredTerminal.current === terminalId)
            store.setTerminalEndpoint(client, terminalId, result?.endpoint);
          if (attachingTerminal.current === terminalId)
            attachingTerminal.current = null;
          if (desiredTerminal.current !== terminalId) return;
          attachedTerminal.current = terminalId;
          // A passive return can lose to a newer owner. Its proposed grid
          // was never applied, so a later interaction must still fit it.
          if (result?.controls_display === false)
            refs.resizeSync.current?.reset();
          // Attaching a split focuses it in Herdr, even in the background.
          // Restore the current selection after each completed attach; use
          // current state so a late response cannot revive an old selection.
          const current = store.get();
          const selectedPaneId = activePaneIdForSnapshot(current);
          if (!refs.followShared.current)
            focusTerminalEndpoint(
              client,
              current.panes.find((p) => p.pane_id === selectedPaneId)
                ?.terminal_id,
            );
          focusTerminalSoon();
          // Resizes observed while the attach was in flight are dropped by
          // the sync's send guard; push the settled size now (deduped).
          const settledSize = fitVisibleTerminal();
          if (settledSize) refs.resizeSync.current?.sendNow(settledSize);
          // A text preview takes no frames, so none can be awaited.
          if (refs.framesPaused.current) {
            attachWatchdog.cancel(attachAttempt);
            ui.setTerminalLoading(false);
            void client
              .call("terminal.stream", {
                terminal_id: terminalId,
                paused: true,
              })
              .catch(() => {});
            return;
          }
          const watchdogMs = terminalAttachWatchdogMs(
            performance.now() - attachStartedAt,
          );
          attachWatchdog.arm(attachAttempt, watchdogMs, () => {
            if (!client.isCurrent() || desiredTerminal.current !== terminalId)
              return;
            attachTimeouts.current += 1;
            attachedTerminal.current = null;
            attachingTerminal.current = null;
            detachTerminal(client, terminalId);
            if (attachTimeouts.current <= 2) {
              ui.retryAttach();
              return;
            }
            ui.setTerminalLoading(false);
            // Repeated attaches produced no frames right after a foreground
            // resume: the session is wedged in a way in-place recovery cannot
            // fix (silently killed socket, wedged stream). Reload once,
            // rate-limited, replicating the manual refresh that restores the
            // terminal.
            const now = Date.now();
            if (
              shouldReloadTerminalAfterResume({
                now,
                resumedAt: resumedAt.current,
                lastReloadAt: readTerminalRecoveryReloadAt(),
              })
            ) {
              writeTerminalRecoveryReloadAt(now);
              window.location.reload();
              return;
            }
            ui.setTerminalAttachError(
              t(
                "Terminal stopped receiving frames. Reload the app to reconnect.",
              ),
            );
          });
        },
        (e) => {
          noteTerminalAttached();
          if (!client.isCurrent() || !attachWatchdog.isCurrent(attachAttempt))
            return;
          attachWatchdog.cancel(attachAttempt);
          if (attachingTerminal.current === terminalId)
            attachingTerminal.current = null;
          if (desiredTerminal.current === terminalId) {
            attachedTerminal.current = null;
            ui.setTerminalLoading(false);
            ui.setTerminalAttachError(
              e instanceof Error ? e.message : String(e),
            );
          }
          console.error("[term] attach failed", e);
        },
      );
  }, [
    attachEpoch,
    attachRetry,
    client,
    fitVisibleTerminal,
    focusTerminalSoon,
    paneTerminalId,
    refs,
    status,
    term,
    ui,
  ]);
  // Mobile browsers freeze the page while hidden: the socket can die
  // silently, rendering pauses, and composited content may come back blank.
  // On return, force a repaint and re-arm a stuck attach so the terminal
  // recovers without a full-page reload. A dead socket is handled by the
  // store-level probe, which flips the status and re-arms the attach epoch.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const { desiredTerminal, attachedTerminal, attachingTerminal } = refs;
    const { attachTimeouts } = refs;
    const recoverTerminal = (fromResume: boolean) => {
      if (document.visibilityState !== "visible") return;
      if (fromResume) {
        // Arm the last-resort reload only after a genuinely long suspension
        // (mobile lock screen, app backgrounding). Desktop tab switches
        // fire visibilitychange too; a measured short one keeps the cheap
        // recovery below but never arms an automatic reload.
        const now = Date.now();
        const hiddenSince = hiddenAt.current;
        hiddenAt.current = null;
        if (shouldArmTerminalRecoveryResume({ now, hiddenAt: hiddenSince })) {
          resumedAt.current = now;
        }
      }
      attachTimeouts.current = 0;
      refs.term.current?.refresh();
      if (!desiredTerminal.current) return;
      if (store.get().status !== "connected") return;
      if (attachedTerminal.current) {
        const size = fitVisibleTerminal();
        if (size) refs.resizeSync.current?.sendNow(size);
        return;
      }
      // A live attach keeps streaming on its own; only a terminal that lost
      // its attach (watchdog give-up, failed attach) needs a nudge.
      if (attachingTerminal.current) return;
      ui.retryAttach();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt.current = Date.now();
        return;
      }
      recoverTerminal(true);
    };
    const onForegroundEvent = () => recoverTerminal(false);
    const listeners = new AbortController();
    const { signal } = listeners;
    document.addEventListener("visibilitychange", onVisibilityChange, {
      signal,
    });
    window.addEventListener("pageshow", onForegroundEvent, { signal });
    window.addEventListener("focus", onForegroundEvent, { signal });
    // Prothyra's resume says nothing about how long the page was hidden, so
    // only visibilitychange's measurement may arm the last-resort reload.
    onProthyraResume(onForegroundEvent, signal);
    return () => listeners.abort();
  }, [fitVisibleTerminal, refs, ui]);
}

/** Applies theme, UI scale and font changes to the live terminal in place. */
export function useTerminalAppearance(
  { refs, fitVisibleTerminal }: TerminalSessionBindings,
  term: TerminalEngine | null,
  {
    terminalTheme,
    uiScale,
    fontFamily,
  }: { terminalTheme: TerminalTheme; uiScale: number; fontFamily: string },
) {
  useEffect(() => {
    refs.uiScale.current = uiScale;
    if (!term) return;
    term.setOptions(terminalDensity(uiScale));
    const size = fitVisibleTerminal();
    if (size) refs.resizeSync.current?.sendNow(size);
  }, [uiScale, term, fitVisibleTerminal, refs]);

  useEffect(() => {
    if (!term) return;
    const preset = normalizeTerminalFontFamily(fontFamily);
    if (term.options.fontPreset === preset) return;
    term.setOptions({ fontPreset: preset });
    const size = fitVisibleTerminal();
    if (size) refs.resizeSync.current?.sendNow(size);
  }, [fontFamily, term, fitVisibleTerminal, refs]);

  useEffect(() => {
    refs.terminalTheme.current = terminalTheme;
    term?.setOptions({ theme: terminalTheme });
  }, [terminalTheme, term, refs]);
}
