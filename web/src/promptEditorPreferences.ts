import { createStore, useStore } from "zustand";
import { thyraLocalStorage } from "./browserStorage";

// When agent panes show the desktop prompt editor (stored per browser), and
// this page's per-pane choices (memory only, keyed like the composer
// drafts, so a reconnect starts again from the mode).
const STORAGE_KEY = "promptEditorMode";

type PromptEditorPreferences = {
  enabled: boolean;
  panes: Readonly<Record<string, boolean>>;
};

const preferences = createStore<PromptEditorPreferences>()(() => ({
  // Older browsers stored "auto". A slow connection must never take
  // keyboard focus away from a live terminal or an in-flight paste.
  enabled: thyraLocalStorage.getItem(STORAGE_KEY) === "on",
  panes: {},
}));

export function promptEditorOpen(
  state: PromptEditorPreferences,
  paneKey: string,
  agentPane: boolean,
): boolean {
  return agentPane && (state.panes[paneKey] ?? state.enabled);
}

export function setPromptEditorEnabled(enabled: boolean) {
  thyraLocalStorage.setItem(STORAGE_KEY, enabled ? "on" : "off");
  preferences.setState({ enabled, panes: {} });
}

export function setPromptEditorPaneOpen(paneKey: string, open: boolean) {
  preferences.setState((state) => ({
    panes: { ...state.panes, [paneKey]: open },
  }));
}

export function usePromptEditorEnabled(): boolean {
  return useStore(preferences, (state) => state.enabled);
}

export function usePromptEditorOpen(
  paneKey: string,
  agentPane: boolean,
): boolean {
  return useStore(preferences, (state) =>
    promptEditorOpen(state, paneKey, agentPane),
  );
}
