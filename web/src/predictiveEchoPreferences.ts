import { createStore, useStore } from "zustand";
import { thyraLocalStorage } from "./browserStorage";
import { type LocalEditorMode, storedLocalEditorMode } from "./latencyAuto";

export type PredictiveEchoMode = LocalEditorMode;

const STORAGE_KEY = "predictiveEchoMode";

const preferences = createStore<{ mode: PredictiveEchoMode }>(() => ({
  mode: storedLocalEditorMode(thyraLocalStorage.getItem(STORAGE_KEY)),
}));

export function predictiveEchoModeNow(): PredictiveEchoMode {
  return preferences.getState().mode;
}

export function predictiveEchoActiveNow(highLatency: boolean): boolean {
  const mode = preferences.getState().mode;
  return mode === "on" || (mode === "auto" && highLatency);
}

export const usePredictiveEchoMode = () => useStore(preferences, (s) => s.mode);

export function setPredictiveEchoMode(mode: PredictiveEchoMode) {
  thyraLocalStorage.setItem(STORAGE_KEY, mode);
  preferences.setState({ mode });
}
