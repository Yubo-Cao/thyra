import { afterEach, beforeEach, expect, test } from "bun:test";
import { thyraLocalStorage } from "./browserStorage";
import {
  predictiveEchoModeNow,
  setPredictiveEchoMode,
  storedPredictiveEchoMode,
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

test("predictive echo is on by default and honors a choice", () => {
  expect(storedPredictiveEchoMode(null)).toBe("on");
  expect(storedPredictiveEchoMode("auto")).toBe("auto");
  expect(storedPredictiveEchoMode("off")).toBe("off");
  expect(predictiveEchoModeNow()).toBe("auto");

  setPredictiveEchoMode("on");
  expect(predictiveEchoModeNow()).toBe("on");
  expect(thyraLocalStorage.getItem("predictiveEchoMode")).toBe("on");

  setPredictiveEchoMode("off");
  expect(predictiveEchoModeNow()).toBe("off");
  expect(thyraLocalStorage.getItem("predictiveEchoMode")).toBe("off");
});
