import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { serializeZenMode } from "../appearance";
import { thyraLocalStorage, thyraStorageEventKey } from "../browserStorage";
import {
  applyShellZenMode,
  effectiveMaxSidebarWidth,
  initialShellChromeState,
  normalizeSidebarHidden,
  normalizeSidebarWidth,
  type ShellChromeState,
  serializeSidebarHidden,
  setShellSidebarHidden,
  SHELL_GEOMETRY_CHANGE_EVENT,
  SIDEBAR_HIDDEN_STORAGE_KEY,
  SIDEBAR_WIDTH_STORAGE_KEY,
  sidebarKeyboardResizeWidth,
  sidebarResizeWidth,
  syncShellSidebarPreference,
  toggleShellSidebar,
  ZEN_MODE_STORAGE_KEY,
} from "./shellLayout";

export type MobileView = "workspaces" | "session" | "inspector";

function loadSidebarWidth(): number {
  return normalizeSidebarWidth(
    Number(thyraLocalStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)),
  );
}

function loadShellChromeState(): ShellChromeState {
  return initialShellChromeState(
    thyraLocalStorage.getItem(ZEN_MODE_STORAGE_KEY),
    thyraLocalStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY),
  );
}

function persistChrome(prev: ShellChromeState, next: ShellChromeState) {
  if (next.zenMode !== prev.zenMode) {
    thyraLocalStorage.setItem(
      ZEN_MODE_STORAGE_KEY,
      serializeZenMode(next.zenMode),
    );
  }
  if (next.sidebarPreference !== prev.sidebarPreference) {
    thyraLocalStorage.setItem(
      SIDEBAR_HIDDEN_STORAGE_KEY,
      serializeSidebarHidden(next.sidebarPreference),
    );
  }
}

/** Which surface the mobile layout shows, the sidebar, and Zen mode. */
export function useShellLayout(mobile: boolean) {
  const [mobileView, setMobileView] = useState<MobileView>("session");
  const [sidebarWidth, setSidebarWidth] = useState(loadSidebarWidth);
  const [chrome, setChrome] = useState(loadShellChromeState);
  const { zenMode, sidebarHidden } = chrome;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const sidebarRef = useRef<HTMLDivElement | null>(null);
  const resizerRef = useRef<HTMLDivElement | null>(null);
  const sidebarWidthRef = useRef(sidebarWidth);
  const chromeRef = useRef(chrome);
  const cancelResizeRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    sidebarWidthRef.current = sidebarWidth;
  }, [sidebarWidth]);
  useLayoutEffect(() => {
    chromeRef.current = chrome;
  }, [chrome]);

  const commitSidebarWidth = useCallback((width: number) => {
    const normalized = normalizeSidebarWidth(width);
    sidebarWidthRef.current = normalized;
    bodyRef.current?.style.setProperty("--sidebar-width", `${normalized}px`);
    setSidebarWidth(normalized);
    thyraLocalStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(normalized));
  }, []);

  const updateChrome = useCallback(
    (updater: (current: ShellChromeState) => ShellChromeState) => {
      const prev = chromeRef.current;
      const next = updater(prev);
      if (next === prev) return;
      chromeRef.current = next;
      setChrome(next);
      persistChrome(prev, next);
    },
    [],
  );

  const setSidebarHidden = useCallback(
    (hidden: boolean) => {
      updateChrome((current) => setShellSidebarHidden(current, hidden));
    },
    [updateChrome],
  );
  const toggleSidebar = useCallback(() => {
    if (mobile) return;
    setMobileView("session");
    updateChrome(toggleShellSidebar);
  }, [mobile, updateChrome]);
  // Entering Zen hides the sidebar; leaving Zen puts it back as it was. In
  // between, the sidebar toggles on its own without disturbing Zen.
  const applyZenMode = useCallback(
    (next: boolean) => {
      updateChrome((current) => applyShellZenMode(current, next));
    },
    [updateChrome],
  );
  const toggleZenMode = useCallback(() => {
    updateChrome((current) => applyShellZenMode(current, !current.zenMode));
  }, [updateChrome]);
  const openWorkspaces = useCallback(() => {
    if (mobile) {
      setMobileView("workspaces");
      return;
    }
    setSidebarHidden(false);
    requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(".workspace-tree-panel")?.focus();
    });
  }, [mobile, setSidebarHidden]);

  useEffect(() => {
    const applyRemoteWidth = (nextWidth: number) => {
      cancelResizeRef.current?.();
      sidebarWidthRef.current = nextWidth;
      bodyRef.current?.style.setProperty("--sidebar-width", `${nextWidth}px`);
      setSidebarWidth(nextWidth);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage)
        return;
      const key = thyraStorageEventKey(event);
      if (key === null) {
        // localStorage.clear() in another tab: reset without writing back.
        applyRemoteWidth(loadSidebarWidth());
        const nextChrome = loadShellChromeState();
        chromeRef.current = nextChrome;
        setChrome(nextChrome);
        return;
      }
      if (key === SIDEBAR_HIDDEN_STORAGE_KEY) {
        const hidden = normalizeSidebarHidden(
          thyraLocalStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY),
        );
        const nextChrome = syncShellSidebarPreference(
          chromeRef.current,
          hidden,
        );
        if (nextChrome !== chromeRef.current) {
          chromeRef.current = nextChrome;
          setChrome(nextChrome);
        }
      } else if (key === ZEN_MODE_STORAGE_KEY) {
        const nextChrome = loadShellChromeState();
        chromeRef.current = nextChrome;
        setChrome(nextChrome);
      } else if (key === SIDEBAR_WIDTH_STORAGE_KEY) {
        applyRemoteWidth(loadSidebarWidth());
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const desktopSidebarHidden = sidebarHidden && !mobile;
  const prevDesktopSidebarHiddenRef = useRef(desktopSidebarHidden);
  useLayoutEffect(() => {
    if (mobile || desktopSidebarHidden) cancelResizeRef.current?.();
    if (prevDesktopSidebarHiddenRef.current === desktopSidebarHidden) return;
    prevDesktopSidebarHiddenRef.current = desktopSidebarHidden;
    if (desktopSidebarHidden) {
      const active = document.activeElement;
      const focusWasHidden =
        active instanceof HTMLElement &&
        (sidebarRef.current?.contains(active) || active === resizerRef.current);
      if (focusWasHidden) {
        const terminalInput = document.querySelector<HTMLElement>(
          ":is(.pane-layout-cell.is-active,.pane-switcher-layout,.workspace-terminal-surface>.terminal-shell) .terminal-engine-input",
        );
        terminalInput?.focus({ preventScroll: true });
        // A terminal hidden behind an expanded Inspector cannot take focus.
        if (document.activeElement !== terminalInput) {
          document
            .querySelector<HTMLElement>(".sidebar-toggle")
            ?.focus({ preventScroll: true });
        }
      }
    }
    // Hiding/showing the sidebar snaps `.body`'s grid columns instantly (no
    // CSS transition), which grows or shrinks every terminal in the tab by
    // exactly the sidebar's width in one frame. The ResizeObserver that
    // normally drives this still fires, but its resize RPC is debounced for
    // window-drag bursts, so the newly revealed columns sit blank (the
    // terminal's own background) until that debounce elapses and the server
    // streams a redrawn frame — a black bar the width of the sidebar. Send a
    // geometry-only resize signal so visible terminals refit immediately
    // without blurring terminal input.
    if (!mobile) window.dispatchEvent(new Event(SHELL_GEOMETRY_CHANGE_EVENT));
  }, [desktopSidebarHidden, mobile]);

  useEffect(() => () => cancelResizeRef.current?.(), []);

  const startSidebarResize = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      e.preventDefault();
      cancelResizeRef.current?.();
      const handle = e.currentTarget;
      const { pointerId } = e;
      const startX = e.clientX;
      const maxW = effectiveMaxSidebarWidth(bodyRef.current?.clientWidth);
      const startW = Math.min(maxW, sidebarWidthRef.current);
      let finalW = startW;
      let appliedW = startW;
      let frameId: number | null = null;
      const applyWidth = (width: number) => {
        if (width === appliedW) return;
        appliedW = width;
        bodyRef.current?.style.setProperty("--sidebar-width", `${width}px`);
      };
      // Capture keeps the drag's events on the handle wherever the pointer
      // goes: over an embedded editor's iframe the window would see none, and
      // a release there would leave the sidebar following the pointer.
      try {
        handle.setPointerCapture(pointerId);
      } catch {
        // The pointer is already gone; the listeners below still end the drag.
      }
      const onMove = (ev: Event) => {
        const move = ev as PointerEvent;
        if (move.pointerId !== pointerId) return;
        finalW = sidebarResizeWidth(
          startW,
          startX,
          move.clientX,
          effectiveMaxSidebarWidth(bodyRef.current?.clientWidth),
        );
        if (frameId !== null) return;
        frameId = requestAnimationFrame(() => {
          frameId = null;
          applyWidth(finalW);
        });
      };
      const teardown = () => {
        if (frameId !== null) {
          cancelAnimationFrame(frameId);
          frameId = null;
        }
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", onUp);
        handle.removeEventListener("pointercancel", onCancel);
        handle.removeEventListener("lostpointercapture", onCancel);
        try {
          handle.releasePointerCapture(pointerId);
        } catch {
          // Capture already ended (cancel, lost capture or a removed handle).
        }
        cancelResizeRef.current = null;
      };
      const cancel = () => {
        teardown();
        const committed = sidebarWidthRef.current;
        appliedW = committed;
        bodyRef.current?.style.setProperty("--sidebar-width", `${committed}px`);
      };
      const onUp = (ev: Event) => {
        if ((ev as PointerEvent).pointerId !== pointerId) return;
        teardown();
        commitSidebarWidth(finalW);
      };
      const onCancel = (ev: Event) => {
        if ((ev as PointerEvent).pointerId !== pointerId) return;
        cancel();
      };
      cancelResizeRef.current = cancel;
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onUp);
      handle.addEventListener("pointercancel", onCancel);
      handle.addEventListener("lostpointercapture", onCancel);
    },
    [commitSidebarWidth],
  );

  const resizeSidebarWithKeyboard = useCallback(
    (e: React.KeyboardEvent) => {
      const next = sidebarKeyboardResizeWidth(
        sidebarWidthRef.current,
        e.key,
        effectiveMaxSidebarWidth(bodyRef.current?.clientWidth),
      );
      if (next === null) return;
      e.preventDefault();
      cancelResizeRef.current?.();
      commitSidebarWidth(next);
    },
    [commitSidebarWidth],
  );

  return {
    mobileView,
    setMobileView,
    bodyRef,
    sidebarRef,
    resizerRef,
    sidebarWidth,
    startSidebarResize,
    resizeSidebarWithKeyboard,
    sidebarHidden,
    setSidebarHidden,
    toggleSidebar,
    openWorkspaces,
    zenMode,
    applyZenMode,
    toggleZenMode,
  };
}
