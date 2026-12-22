import { useSyncExternalStore } from "react";

// The desktop tab row holds one slot for the active pane's controls. The tab
// row publishes its element here, and the pane that owns the slot portals its
// toolbar into it, so the toolbar's state stays in the pane's own view.
let slot: HTMLElement | null = null;
const listeners = new Set<() => void>();

/** A ref callback for the tab row's slot element. */
export function setPaneToolbarSlot(element: HTMLElement | null) {
  if (slot === element) return;
  slot = element;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The tab row's slot element, or null while no tab row shows one. */
export function usePaneToolbarSlot(): HTMLElement | null {
  return useSyncExternalStore(
    subscribe,
    () => slot,
    () => null,
  );
}

/**
 * Where the stage puts a pane's toolbar: only its active pane gets one, and
 * dragging the toolbar's identity rearranges panes while `draggable`.
 */
export type PaneToolbarPlacement = { draggable: boolean };
