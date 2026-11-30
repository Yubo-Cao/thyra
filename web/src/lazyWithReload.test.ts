import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import {
  CHUNK_RETRY_DELAY_MS,
  importWithReload,
  notePageLeaving,
  resetLazyReloadForTests,
} from "./lazyWithReload";

const COMPONENT_KEY = "diff-content-view";
const RELOAD_ATTEMPTED_KEY = `thyra:lazyChunkReload:${COMPONENT_KEY}`;

let storage: Map<string, string>;
let reloadCount = 0;

beforeEach(() => {
  jest.useFakeTimers();
  resetLazyReloadForTests();
  storage = new Map();
  reloadCount = 0;
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { reload: mock(() => void (reloadCount += 1)) } },
  });
});

afterEach(() => {
  jest.useRealTimers();
  delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
  delete (globalThis as { window?: unknown }).window;
});

/** Let the first attempt fail, then run the in-place retry. */
async function passRetryDelay() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  jest.advanceTimersByTime(CHUNK_RETRY_DELAY_MS);
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

/** Import, failing every time, past the in-place retry. */
async function failingImport(key = COMPONENT_KEY, error = new Error("404")) {
  const pending = importWithReload(key, () => Promise.reject(error));
  pending.catch(() => {});
  await passRetryDelay();
  return { pending };
}

const settled = (promise: Promise<unknown>) =>
  Promise.race([
    promise.then(
      () => "settled",
      () => "settled",
    ),
    Promise.resolve("pending"),
  ]);

test("returns the module and clears the reload marker on success", async () => {
  storage.set(RELOAD_ATTEMPTED_KEY, "1");
  storage.set("thyra:lazyChunkReload:terminal-view", "1");
  const module = await importWithReload(COMPONENT_KEY, () =>
    Promise.resolve({ ok: true }),
  );
  expect(module).toEqual({ ok: true });
  expect(storage.has(RELOAD_ATTEMPTED_KEY)).toBe(false);
  expect(storage.get("thyra:lazyChunkReload:terminal-view")).toBe("1");
  expect(reloadCount).toBe(0);
});

test("a dropped download is retried in place before any reload", async () => {
  let attempts = 0;
  const pending = importWithReload(COMPONENT_KEY, () =>
    ++attempts === 1
      ? Promise.reject(new TypeError("Load failed"))
      : Promise.resolve({ ok: true }),
  );
  await passRetryDelay();
  expect(await pending).toEqual({ ok: true });
  expect(attempts).toBe(2);
  expect(reloadCount).toBe(0);
});

test("an optional component fails to its boundary without a reload", async () => {
  const error = new TypeError("Importing a module script failed.");
  let attempts = 0;
  const pending = importWithReload(
    "global-tooltip",
    () => {
      attempts += 1;
      return Promise.reject(error);
    },
    { optional: true },
  );
  pending.catch(() => {});
  await passRetryDelay();
  await expect(pending).rejects.toBe(error);
  expect(attempts).toBe(2);
  expect(reloadCount).toBe(0);
  expect(storage.size).toBe(0);
});

test("reloads once when the retry fails too, then throws on a retry", async () => {
  const error = new Error("chunk 404");
  const { pending } = await failingImport(COMPONENT_KEY, error);
  expect(reloadCount).toBe(1);
  // The first attempt stays pending forever while the page unloads.
  expect(await settled(pending)).toBe("pending");

  resetLazyReloadForTests(); // the reloaded page
  const retry = await failingImport(COMPONENT_KEY, error);
  await expect(retry.pending).rejects.toBe(error);
  expect(reloadCount).toBe(1);
});

test("throws instead of reloading when the reload guard cannot be stored", async () => {
  const error = new Error("chunk 404");
  (globalThis.sessionStorage as Storage).setItem = () => {
    throw new DOMException("quota", "QuotaExceededError");
  };
  await expect(
    (await failingImport(COMPONENT_KEY, error)).pending,
  ).rejects.toBe(error);
  expect(reloadCount).toBe(0);
});

test("a successful terminal import does not reset a failing diff's reload guard", async () => {
  const error = new Error("diff chunk 404");
  await failingImport(COMPONENT_KEY, error);
  expect(reloadCount).toBe(1);
  resetLazyReloadForTests();

  // TerminalView loads first after a reload; Changes is then opened again.
  for (let retry = 0; retry < 2; retry++) {
    await importWithReload("terminal-view", () =>
      Promise.resolve({ ok: true }),
    );
    expect(storage.get(RELOAD_ATTEMPTED_KEY)).toBe("1");
    const retry = await failingImport(COMPONENT_KEY, error);
    await expect(retry.pending).rejects.toBe(error);
  }
  expect(reloadCount).toBe(1);
});

test("each lazy component has its own reload attempt", async () => {
  const error = new Error("chunk 404");
  for (const key of [COMPONENT_KEY, "terminal-view"]) {
    await failingImport(key, error);
    resetLazyReloadForTests();
  }
  expect(reloadCount).toBe(2);
  for (const key of [COMPONENT_KEY, "terminal-view"]) {
    const retry = await failingImport(key, error);
    await expect(retry.pending).rejects.toBe(error);
  }
  expect(reloadCount).toBe(2);
});

test("failures while a reload is under way wait for it", async () => {
  const [first, second] = await Promise.all([
    failingImport(COMPONENT_KEY),
    failingImport("terminal-view"),
  ]);
  expect(reloadCount).toBe(1);
  expect(await settled(first.pending)).toBe("pending");
  expect(await settled(second.pending)).toBe("pending");
});

test("a page navigating away neither reloads nor reports the cut-off import", async () => {
  notePageLeaving();
  const { pending } = await failingImport(COMPONENT_KEY);
  expect(reloadCount).toBe(0);
  expect(await settled(pending)).toBe("pending");
});
