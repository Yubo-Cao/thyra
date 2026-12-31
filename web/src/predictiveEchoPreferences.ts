import { createStore, useStore } from "zustand";
import { thyraLocalStorage } from "./browserStorage";
import type { LocalEditorMode } from "./latencyAuto";

export type PredictiveEchoMode = LocalEditorMode;

const STORAGE_KEY = "predictiveEchoMode";

/** On unless chosen otherwise: even a quick link repaints late at times. */
export function storedPredictiveEchoMode(
  value: string | null,
): PredictiveEchoMode {
  return value === "auto" || value === "off" ? value : "on";
}

const preferences = createStore<{ mode: PredictiveEchoMode }>(() => ({
  mode: storedPredictiveEchoMode(thyraLocalStorage.getItem(STORAGE_KEY)),
}));

export function predictiveEchoModeNow(): PredictiveEchoMode {
  return preferences.getState().mode;
}

export const onPredictiveEchoModeChange = preferences.subscribe;

export const usePredictiveEchoMode = () => useStore(preferences, (s) => s.mode);

export function setPredictiveEchoMode(mode: PredictiveEchoMode) {
  thyraLocalStorage.setItem(STORAGE_KEY, mode);
  preferences.setState({ mode });
}
