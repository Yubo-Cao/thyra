import { describe, expect, test } from "bun:test";
import {
  applyShellZenMode,
  clampSidebarWidth,
  DEFAULT_SIDEBAR,
  effectiveMaxSidebarWidth,
  initialShellChromeState,
  MAX_SIDEBAR,
  MIN_MAIN_WIDTH,
  MIN_SIDEBAR,
  normalizeSidebarHidden,
  normalizeSidebarWidth,
  serializeSidebarHidden,
  setShellSidebarHidden,
  SIDEBAR_KEYBOARD_STEP,
  SIDEBAR_RESIZER_WIDTH,
  sidebarKeyboardResizeWidth,
  sidebarResizeWidth,
  syncShellSidebarPreference,
  toggleShellSidebar,
} from "./shellLayout";

describe("sidebar width normalization and resizing", () => {
  test("normalizes persisted widths and falls back to default on invalid values", () => {
    expect(normalizeSidebarWidth(Number.NaN)).toBe(DEFAULT_SIDEBAR);
    expect(normalizeSidebarWidth(0)).toBe(DEFAULT_SIDEBAR);
    expect(normalizeSidebarWidth(MIN_SIDEBAR - 1)).toBe(DEFAULT_SIDEBAR);
    expect(normalizeSidebarWidth(MAX_SIDEBAR + 1)).toBe(DEFAULT_SIDEBAR);
    expect(normalizeSidebarWidth(MIN_SIDEBAR)).toBe(MIN_SIDEBAR);
    expect(normalizeSidebarWidth(MAX_SIDEBAR)).toBe(MAX_SIDEBAR);
    expect(normalizeSidebarWidth(320.4)).toBe(320);
  });

  test("clamps drag and keyboard resizes to bounds", () => {
    expect(clampSidebarWidth(Number.NaN)).toBe(DEFAULT_SIDEBAR);
    expect(sidebarResizeWidth(284, 100, 150)).toBe(334);
    expect(sidebarResizeWidth(284, 100, -500)).toBe(MIN_SIDEBAR);
    expect(sidebarResizeWidth(284, 100, 900)).toBe(MAX_SIDEBAR);
    expect(sidebarKeyboardResizeWidth(284, "ArrowLeft")).toBe(
      284 - SIDEBAR_KEYBOARD_STEP,
    );
    expect(sidebarKeyboardResizeWidth(284, "ArrowRight")).toBe(
      284 + SIDEBAR_KEYBOARD_STEP,
    );
    expect(sidebarKeyboardResizeWidth(MIN_SIDEBAR, "ArrowLeft")).toBe(
      MIN_SIDEBAR,
    );
    expect(sidebarKeyboardResizeWidth(MAX_SIDEBAR, "ArrowRight")).toBe(
      MAX_SIDEBAR,
    );
    expect(sidebarKeyboardResizeWidth(284, "Home")).toBe(MIN_SIDEBAR);
    expect(sidebarKeyboardResizeWidth(284, "End")).toBe(MAX_SIDEBAR);
    expect(sidebarKeyboardResizeWidth(284, "Enter")).toBeNull();
  });

  test("caps effective sidebar max width on narrow forced-desktop viewports", () => {
    expect(effectiveMaxSidebarWidth(undefined)).toBe(MAX_SIDEBAR);
    expect(effectiveMaxSidebarWidth(0)).toBe(MAX_SIDEBAR);
    expect(effectiveMaxSidebarWidth(1440)).toBe(MAX_SIDEBAR);
    const narrowBody = 500;
    const expectedNarrowMax =
      narrowBody - MIN_MAIN_WIDTH - SIDEBAR_RESIZER_WIDTH;
    expect(effectiveMaxSidebarWidth(narrowBody)).toBe(expectedNarrowMax);
    expect(sidebarKeyboardResizeWidth(200, "End", expectedNarrowMax)).toBe(
      expectedNarrowMax,
    );
    expect(sidebarResizeWidth(200, 100, 500, expectedNarrowMax)).toBe(
      expectedNarrowMax,
    );
    // Very narrow viewports still never go below MIN_SIDEBAR.
    expect(effectiveMaxSidebarWidth(300)).toBe(MIN_SIDEBAR);
  });
});

describe("sidebar collapse and Zen mode state transitions", () => {
  test("serializes and parses sidebar hidden state", () => {
    expect(normalizeSidebarHidden(null)).toBe(false);
    expect(normalizeSidebarHidden("0")).toBe(false);
    expect(normalizeSidebarHidden("1")).toBe(true);
    expect(serializeSidebarHidden(false)).toBe("0");
    expect(serializeSidebarHidden(true)).toBe("1");
  });

  test("restores saved collapsed state on load outside Zen mode", () => {
    expect(initialShellChromeState(null, null)).toEqual({
      zenMode: false,
      sidebarHidden: false,
      sidebarPreference: false,
    });
    expect(initialShellChromeState("0", "1")).toEqual({
      zenMode: false,
      sidebarHidden: true,
      sidebarPreference: true,
    });
  });

  test("reloading inside Zen mode hides sidebar while preserving prior preference", () => {
    const inZenFromOpen = initialShellChromeState("1", "0");
    expect(inZenFromOpen).toEqual({
      zenMode: true,
      sidebarHidden: true,
      sidebarPreference: false,
    });
    expect(applyShellZenMode(inZenFromOpen, false)).toEqual({
      zenMode: false,
      sidebarHidden: false,
      sidebarPreference: false,
    });

    const inZenFromCollapsed = initialShellChromeState("1", "1");
    expect(inZenFromCollapsed).toEqual({
      zenMode: true,
      sidebarHidden: true,
      sidebarPreference: true,
    });
    expect(applyShellZenMode(inZenFromCollapsed, false)).toEqual({
      zenMode: false,
      sidebarHidden: true,
      sidebarPreference: true,
    });
  });

  test("toggling sidebar outside Zen persists preference; inside Zen leaves preference intact", () => {
    const start = initialShellChromeState("0", "0");
    const collapsed = toggleShellSidebar(start);
    expect(collapsed).toEqual({
      zenMode: false,
      sidebarHidden: true,
      sidebarPreference: true,
    });

    const expanded = toggleShellSidebar(collapsed);
    expect(expanded).toEqual({
      zenMode: false,
      sidebarHidden: false,
      sidebarPreference: false,
    });

    const zen = applyShellZenMode(expanded, true);
    expect(zen).toEqual({
      zenMode: true,
      sidebarHidden: true,
      sidebarPreference: false,
    });

    // Temporarily showing sidebar inside Zen does not overwrite preference.
    const zenWithSidebar = toggleShellSidebar(zen);
    expect(zenWithSidebar).toEqual({
      zenMode: true,
      sidebarHidden: false,
      sidebarPreference: false,
    });

    // Leaving Zen restores the pre-Zen sidebar preference.
    expect(applyShellZenMode(zenWithSidebar, false)).toEqual({
      zenMode: false,
      sidebarHidden: false,
      sidebarPreference: false,
    });
  });

  test("setShellSidebarHidden and cross-tab sync preserve referential identity on no-ops", () => {
    const open = initialShellChromeState("0", "0");
    expect(setShellSidebarHidden(open, false)).toBe(open);
    expect(syncShellSidebarPreference(open, false)).toBe(open);

    const syncedCollapsed = syncShellSidebarPreference(open, true);
    expect(syncedCollapsed).toEqual({
      zenMode: false,
      sidebarHidden: true,
      sidebarPreference: true,
    });

    // Cross-tab preference sync during Zen updates only the restored preference.
    const inZen = applyShellZenMode(open, true);
    const inZenSynced = syncShellSidebarPreference(inZen, true);
    expect(inZenSynced).toEqual({
      zenMode: true,
      sidebarHidden: true,
      sidebarPreference: true,
    });
    expect(applyShellZenMode(inZenSynced, false)).toEqual({
      zenMode: false,
      sidebarHidden: true,
      sidebarPreference: true,
    });
  });
});
