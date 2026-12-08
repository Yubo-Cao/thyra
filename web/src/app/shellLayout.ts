import { normalizeZenMode } from "../appearance";

export const SIDEBAR_ID = "app-sidebar";
export const SIDEBAR_WIDTH_STORAGE_KEY = "sidebarWidth";
export const SIDEBAR_HIDDEN_STORAGE_KEY = "sidebarHidden";
export const ZEN_MODE_STORAGE_KEY = "zenMode";

/**
 * Dispatched when desktop shell geometry (such as sidebar visibility) changes
 * without switching mobile/desktop density, so visible terminals refit and
 * send their new size immediately without blurring input.
 */
export const SHELL_GEOMETRY_CHANGE_EVENT = "thyra:shell-geometry-change";

export const MIN_SIDEBAR = 180;
export const MAX_SIDEBAR = 560;
export const DEFAULT_SIDEBAR = 284;
export const SIDEBAR_KEYBOARD_STEP = 24;
export const MIN_MAIN_WIDTH = 240;
export const SIDEBAR_RESIZER_WIDTH = 6;

export function normalizeSidebarWidth(value: number): number {
  return Number.isFinite(value) && value >= MIN_SIDEBAR && value <= MAX_SIDEBAR
    ? Math.round(value)
    : DEFAULT_SIDEBAR;
}

/**
 * Maximum interactive sidebar width for the current body width, reserving
 * room for the main terminal surface on narrow forced-desktop viewports.
 */
export function effectiveMaxSidebarWidth(containerWidth?: number): number {
  if (
    typeof containerWidth !== "number" ||
    !Number.isFinite(containerWidth) ||
    containerWidth <= 0
  ) {
    return MAX_SIDEBAR;
  }
  const available = Math.floor(
    containerWidth - MIN_MAIN_WIDTH - SIDEBAR_RESIZER_WIDTH,
  );
  return Math.max(MIN_SIDEBAR, Math.min(MAX_SIDEBAR, available));
}

export function clampSidebarWidth(
  value: number,
  maxWidth = MAX_SIDEBAR,
): number {
  if (!Number.isFinite(value)) return DEFAULT_SIDEBAR;
  const upper = Math.max(
    MIN_SIDEBAR,
    Math.min(MAX_SIDEBAR, Math.round(maxWidth)),
  );
  return Math.min(upper, Math.max(MIN_SIDEBAR, Math.round(value)));
}

/** The sidebar width for a drag that began at `startX` with `startWidth`. */
export function sidebarResizeWidth(
  startWidth: number,
  startX: number,
  clientX: number,
  maxWidth = MAX_SIDEBAR,
): number {
  return clampSidebarWidth(startWidth + (clientX - startX), maxWidth);
}

/** Keyboard step for the vertical sidebar splitter; null for unrelated keys. */
export function sidebarKeyboardResizeWidth(
  currentWidth: number,
  key: string,
  maxWidth = MAX_SIDEBAR,
): number | null {
  const upper = Math.max(
    MIN_SIDEBAR,
    Math.min(MAX_SIDEBAR, Math.round(maxWidth)),
  );
  const effectiveCurrent = Math.min(upper, Math.max(MIN_SIDEBAR, currentWidth));
  if (key === "ArrowLeft")
    return clampSidebarWidth(effectiveCurrent - SIDEBAR_KEYBOARD_STEP, upper);
  if (key === "ArrowRight")
    return clampSidebarWidth(effectiveCurrent + SIDEBAR_KEYBOARD_STEP, upper);
  if (key === "Home") return MIN_SIDEBAR;
  if (key === "End") return upper;
  return null;
}

export function normalizeSidebarHidden(value: string | null): boolean {
  return value === "1";
}

export function serializeSidebarHidden(value: boolean): string {
  return value ? "1" : "0";
}

export type ShellChromeState = {
  zenMode: boolean;
  sidebarHidden: boolean;
  /** Non-Zen sidebar collapsed preference, restored when Zen mode ends. */
  sidebarPreference: boolean;
};

export function initialShellChromeState(
  storedZenMode: string | null,
  storedSidebarHidden: string | null,
): ShellChromeState {
  const zenMode = normalizeZenMode(storedZenMode);
  const sidebarPreference = normalizeSidebarHidden(storedSidebarHidden);
  return {
    zenMode,
    sidebarHidden: zenMode ? true : sidebarPreference,
    sidebarPreference,
  };
}

export function setShellSidebarHidden(
  state: ShellChromeState,
  hidden: boolean,
): ShellChromeState {
  if (
    state.sidebarHidden === hidden &&
    (state.zenMode || state.sidebarPreference === hidden)
  ) {
    return state;
  }
  return {
    ...state,
    sidebarHidden: hidden,
    sidebarPreference: state.zenMode ? state.sidebarPreference : hidden,
  };
}

export function toggleShellSidebar(state: ShellChromeState): ShellChromeState {
  return setShellSidebarHidden(state, !state.sidebarHidden);
}

/** Entering Zen hides the sidebar; leaving Zen puts it back as it was. */
export function applyShellZenMode(
  state: ShellChromeState,
  nextZenMode: boolean,
): ShellChromeState {
  if (nextZenMode === state.zenMode) return state;
  if (nextZenMode) {
    return {
      zenMode: true,
      sidebarHidden: true,
      sidebarPreference: state.sidebarHidden,
    };
  }
  return {
    zenMode: false,
    sidebarHidden: state.sidebarPreference,
    sidebarPreference: state.sidebarPreference,
  };
}

/** Apply another tab's sidebar preference without disturbing Zen mode. */
export function syncShellSidebarPreference(
  state: ShellChromeState,
  hidden: boolean,
): ShellChromeState {
  if (state.zenMode) {
    return state.sidebarPreference === hidden
      ? state
      : { ...state, sidebarPreference: hidden };
  }
  if (state.sidebarHidden === hidden && state.sidebarPreference === hidden) {
    return state;
  }
  return {
    ...state,
    sidebarHidden: hidden,
    sidebarPreference: hidden,
  };
}
