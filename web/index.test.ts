import { expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const bootstrap = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(
  (match) => match[1]?.includes("storedTheme"),
)?.[1];
if (!bootstrap) throw new Error("First-paint appearance bootstrap is missing");

function firstPaint(values: Record<string, string>, systemLight = false) {
  const properties: Record<string, string> = {};
  const style = {
    colorScheme: "",
    setProperty: (name: string, value: string) => {
      properties[name] = value;
    },
  };
  const element = { dataset: { theme: "" }, style };
  const writeStorage = mock(() => undefined);
  runInNewContext(bootstrap as string, {
    document: { documentElement: element },
    window: { matchMedia: () => ({ matches: systemLight }) },
    localStorage: {
      getItem: (key: string) => values[key] ?? null,
      setItem: writeStorage,
      removeItem: writeStorage,
      clear: writeStorage,
    },
  });
  expect(writeStorage).not.toHaveBeenCalled();
  return {
    theme: element.dataset.theme,
    colorScheme: style.colorScheme,
    properties,
  };
}

test("index first paint uses defaults when no appearance preferences exist", () => {
  expect(firstPaint({})).toEqual({
    theme: "dark",
    colorScheme: "dark",
    properties: {},
  });
});

test("index first paint ignores unprefixed appearance preferences", () => {
  expect(firstPaint({ theme: "light", uiScale: "125" })).toEqual({
    theme: "dark",
    colorScheme: "dark",
    properties: {},
  });
});

test("index first paint uses Thyra appearance preferences", () => {
  expect(
    firstPaint({ "thyra:theme": "light", "thyra:uiScale": "120" }),
  ).toEqual({
    theme: "light",
    colorScheme: "light",
    properties: { "--ui-scale": "1.2" },
  });
});

test("index first paint resolves the system theme and default scale", () => {
  expect(
    firstPaint({ "thyra:theme": "system", "thyra:uiScale": "100" }, true),
  ).toEqual({
    theme: "light",
    colorScheme: "light",
    properties: {},
  });
});

const bootRecovery = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(
  (match) => match[1]?.includes("thyra:bootReload"),
)?.[1];
if (!bootRecovery) throw new Error("Entry download recovery is missing");

class FakeScript {
  type = "module";
  constructor(public src: string) {}
}

type Listener = (event: { target?: unknown }) => void;

function bootPage({
  visibilityState = "visible",
  onLine = true,
  session = {} as Record<string, string>,
  local = {} as Record<string, string>,
  languages = ["en-US"],
  storageFails = false,
} = {}) {
  const documentListeners = new Map<string, Set<Listener>>();
  const windowListeners = new Map<string, Set<Listener>>();
  const on =
    (listeners: Map<string, Set<Listener>>) =>
    (type: string, listener: Listener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)?.add(listener);
    };
  const off =
    (listeners: Map<string, Set<Listener>>) =>
    (type: string, listener: Listener) =>
      void listeners.get(type)?.delete(listener);
  const emit = (
    listeners: Map<string, Set<Listener>>,
    type: string,
    target?: unknown,
  ) => {
    for (const listener of [...(listeners.get(type) ?? [])])
      listener({ target });
  };
  const sessionValues = new Map(Object.entries(session));
  const storage = (values: Map<string, string>) => ({
    getItem: (key: string) => {
      if (storageFails) throw new Error("SecurityError");
      return values.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (storageFails) throw new Error("SecurityError");
      values.set(key, value);
    },
    removeItem: (key: string) => {
      if (storageFails) throw new Error("SecurityError");
      values.delete(key);
    },
  });
  const root = {
    style: {} as Record<string, string>,
    children: [] as { textContent: string; click?: () => void }[],
    replaceChildren(...children: { textContent: string }[]) {
      this.children = children;
    },
  };
  const document = {
    visibilityState,
    addEventListener: on(documentListeners),
    removeEventListener: off(documentListeners),
    getElementById: (id: string) => (id === "root" ? root : null),
    createElement: () => ({
      textContent: "",
      type: "",
      click: undefined as (() => void) | undefined,
      addEventListener(type: string, listener: () => void) {
        if (type === "click") this.click = listener;
      },
    }),
  };
  const navigator = { onLine, languages, language: languages[0] };
  const reload = mock(() => undefined);
  runInNewContext(bootRecovery as string, {
    document,
    navigator,
    location: { reload },
    HTMLScriptElement: FakeScript,
    sessionStorage: storage(sessionValues),
    localStorage: storage(new Map(Object.entries(local))),
    addEventListener: on(windowListeners),
    removeEventListener: off(windowListeners),
  });
  const entry = new FakeScript("https://thyra.test/assets/index-abc.js");
  return {
    entry,
    root,
    reload,
    sessionValues,
    fail: (target: unknown = entry) => emit(documentListeners, "error", target),
    load: (target: unknown = entry) => emit(documentListeners, "load", target),
    show: () => {
      document.visibilityState = "visible";
      emit(documentListeners, "visibilitychange");
    },
    goOnline: () => {
      navigator.onLine = true;
      emit(windowListeners, "online");
    },
  };
}

test("a cut-off entry reloads once, when the page is back in front", () => {
  const page = bootPage({ visibilityState: "hidden" });
  page.fail();
  expect(page.reload).not.toHaveBeenCalled();
  page.show();
  expect(page.reload).toHaveBeenCalledTimes(1);
  expect(page.sessionValues.get("thyra:bootReload")).toBe("1");
  page.show();
  expect(page.reload).toHaveBeenCalledTimes(1);
});

test("an offline page waits to come online before reloading", () => {
  const page = bootPage({ onLine: false });
  page.fail();
  expect(page.reload).not.toHaveBeenCalled();
  page.goOnline();
  expect(page.reload).toHaveBeenCalledTimes(1);
});

test("an entry that fails again after the reload offers a Reload button", () => {
  const page = bootPage({ session: { "thyra:bootReload": "1" } });
  page.fail();
  expect(page.reload).not.toHaveBeenCalled();
  expect(page.root.children.map((child) => child.textContent)).toEqual([
    "Could not load Thyra",
    "Reload page",
  ]);
  page.root.children[1]?.click?.();
  expect(page.reload).toHaveBeenCalledTimes(1);
});

test("the Reload button follows the interface language", () => {
  const chinese = bootPage({
    session: { "thyra:bootReload": "1" },
    languages: ["zh-CN", "en"],
  });
  chinese.fail();
  expect(chinese.root.children.map((child) => child.textContent)).toEqual([
    "无法加载 Thyra",
    "重新加载页面",
  ]);
  const english = bootPage({
    session: { "thyra:bootReload": "1" },
    local: { "thyra:locale": "en" },
    languages: ["zh-CN"],
  });
  english.fail();
  expect(english.root.children[0]?.textContent).toBe("Could not load Thyra");
});

test("without session storage the page does not reload in a loop", () => {
  const page = bootPage({ storageFails: true });
  page.fail();
  expect(page.reload).not.toHaveBeenCalled();
  expect(page.root.children[1]?.textContent).toBe("Reload page");
});

test("only the built entry counts, and a loaded entry clears the guard", () => {
  const page = bootPage({ session: { "thyra:bootReload": "1" } });
  page.fail(new FakeScript("http://localhost:5173/src/main.tsx"));
  page.fail({ src: "https://thyra.test/assets/icon.png" });
  expect(page.reload).not.toHaveBeenCalled();
  expect(page.root.children).toEqual([]);
  page.load();
  expect(page.sessionValues.has("thyra:bootReload")).toBe(false);
});
