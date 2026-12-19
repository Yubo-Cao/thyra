import { afterEach, beforeEach, expect, test } from "bun:test";
import { thyraLocalStorage } from "./browserStorage";
import {
  predictiveEchoActiveNow,
  predictiveEchoModeNow,
  setPredictiveEchoMode,
} from "./predictiveEchoPreferences";

const originalLocalStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  "localStorage",
);

beforeEach(() => {
  const backing = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, String(value));
      },
      removeItem: (key: string) => {
        backing.delete(key);
      },
    },
  });
  setPredictiveEchoMode("auto");
});

afterEach(() => {
  setPredictiveEchoMode("auto");
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
  } else {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

test("predictive echo mode defaults to auto and honors on/off overrides", () => {
  expect(predictiveEchoModeNow()).toBe("auto");
  expect(predictiveEchoActiveNow(false)).toBe(false);
  expect(predictiveEchoActiveNow(true)).toBe(true);

  setPredictiveEchoMode("on");
  expect(predictiveEchoModeNow()).toBe("on");
  expect(thyraLocalStorage.getItem("predictiveEchoMode")).toBe("on");
  expect(predictiveEchoActiveNow(false)).toBe(true);
  expect(predictiveEchoActiveNow(true)).toBe(true);

  setPredictiveEchoMode("off");
  expect(predictiveEchoModeNow()).toBe("off");
  expect(thyraLocalStorage.getItem("predictiveEchoMode")).toBe("off");
  expect(predictiveEchoActiveNow(false)).toBe(false);
  expect(predictiveEchoActiveNow(true)).toBe(false);
});
