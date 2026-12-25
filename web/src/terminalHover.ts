import type { PointerEvent } from "react";
import { idlePrefetchAllowed } from "./idlePrefetch";
import { store } from "./store";
import { captureConnectionLease, leaseIsCurrent } from "./store/core";

type Target = { paneId: string } | { tabId: string } | { workspaceId: string };
let timer: ReturnType<typeof setTimeout> | undefined;

/** A deliberate mouse hover warms just the pane a click would select. */
export function hoverTerminal(
  event: PointerEvent<HTMLElement>,
  target: Target,
) {
  if (event.pointerType !== "mouse" || event.buttons) return;
  clearTimeout(timer);
  const element = event.currentTarget;
  const lease = captureConnectionLease();
  timer = setTimeout(async () => {
    if (
      !element.matches(":hover") ||
      !leaseIsCurrent(lease) ||
      document.hidden ||
      !idlePrefetchAllowed()
    )
      return;
    const state = store.get();
    if (state.status !== "connected" || state.connectionPaused) return;
    const nav = state.browserNavigation;
    const tabId =
      "tabId" in target
        ? target.tabId
        : "workspaceId" in target
          ? (nav.tabIds[target.workspaceId] ??
            state.workspaces.find((w) => w.workspace_id === target.workspaceId)
              ?.active_tab_id ??
            state.tabs.find((t) => t.workspace_id === target.workspaceId)
              ?.tab_id)
          : undefined;
    const paneId =
      "paneId" in target ? target.paneId : tabId && nav.paneIds[tabId];
    const panes = state.panes.filter((p) =>
      tabId ? p.tab_id === tabId : p.pane_id === paneId,
    );
    const pane =
      panes.find((p) => p.pane_id === paneId) ??
      panes.find((p) => p.focused) ??
      panes[0];
    if (
      !pane?.terminal_id ||
      state.layout?.panes.some((p) => p.pane_id === pane.pane_id)
    )
      return;
    const module = await import("./terminalScreenCache").catch(() => null);
    if (module && element.matches(":hover") && leaseIsCurrent(lease))
      module.terminalScreenCache(lease.client).prefetch(pane);
  }, 90);
}
