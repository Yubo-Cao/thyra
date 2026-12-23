import { createStore, useStore } from "zustand";
import { useEffect } from "react";
import {
  readTerminalComposerDraft,
  subscribeTerminalComposerDraft,
} from "./terminalComposer";
import { draftPrefix, draftRouteActive } from "./composerPersistence";
import { thyraLocalStorage, thyraSessionStorage } from "./browserStorage";

// When agent panes show the desktop prompt editor (stored per browser), and
// per-pane choices. Only reopen an opt-in editor with an unsent draft.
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
  if (draftRouteActive(paneKey)) {
    const key = draftPrefix + "open:" + paneKey;
    if (open) thyraSessionStorage.setItem(key, "1");
    else thyraSessionStorage.removeItem(key);
  }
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
  useEffect(() => {
    if (!agentPane || !draftRouteActive(paneKey)) return;
    const restore = (text: string) => {
      const state = preferences.getState();
      if (
        text &&
        state.panes[paneKey] === undefined &&
        thyraSessionStorage.getItem(draftPrefix + "open:" + paneKey) === "1"
      )
        setPromptEditorPaneOpen(paneKey, true);
    };
    restore(readTerminalComposerDraft(paneKey));
    return subscribeTerminalComposerDraft(paneKey, restore);
  }, [agentPane, paneKey]);
  return useStore(preferences, (state) =>
    promptEditorOpen(state, paneKey, agentPane),
  );
}
