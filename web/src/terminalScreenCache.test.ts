import { expect, test } from "bun:test";
import type { ConnectionClient } from "./api";
import { disposeTerminalConnection } from "./terminalConnection";
import type { TerminalEngine } from "./terminalEngine";
import { TerminalScreenCache } from "./terminalScreenCache";
import type { WebScrollOverscanLayer } from "./terminalScrollOverscan";
import type { Pane } from "./types";

function setup(herdrCore = false) {
  const reads: string[] = [];
  let resolve!: (result: { text: string }) => void;
  const client = {
    connectionId: "preview",
    generation: 1,
    serverRuntimeGeneration: 7,
    isCurrent: () => true,
    supports: (capability: string) =>
      herdrCore && capability === "terminal_stream_continuous",
    call(method: string) {
      reads.push(method);
      return new Promise((done) => {
        resolve = done;
      });
    },
  } as ConnectionClient;
  const cache = new TerminalScreenCache(client);
  const bitmap = (width = 100, height = 80) => ({
    canvas: { width, height } as HTMLCanvasElement,
    hashes: new Uint32Array(2),
  });
  const mount = () => {
    let visible = false;
    let render!: () => void;
    const term = {
      ready: Promise.resolve(),
      drawing: true,
      rows: 2,
      cols: 10,
      options: { theme: {} },
      deviceGrid: () => ({ cellW: 10, cellH: 20, dpr: 1 }),
      currentRenderState: () => ({}),
      onSyncRender(fn: () => void) {
        render = fn;
        return { dispose() {} };
      },
      element: {
        ownerDocument: {
          createElement: () => ({
            setAttribute() {},
            append() {},
            remove() {
              visible = false;
            },
          }),
        },
        append() {
          visible = true;
        },
      },
    } as unknown as TerminalEngine;
    const session = cache.mount(term, {
      paintScreen: () => bitmap(),
    } as unknown as WebScrollOverscanLayer);
    return { ...session, visible: () => visible, render };
  };
  const pane = { pane_id: "pane", terminal_id: "term" } as Pane;
  return {
    cache,
    bitmap,
    mount,
    pane,
    reads,
    reply: () => resolve({ text: "Read-only" }),
    clear: () => disposeTerminalConnection(client, false),
  };
}

test("a mouse hover warms once and a quick click can use its late preview until the live draw", async () => {
  const { cache, mount, pane, reads, reply, clear } = setup();
  const first = mount();
  const result = cache.prefetch(pane);
  cache.prefetch(pane);
  first.dispose(null);
  const next = mount();
  expect(next.show("pane", "term")).toBeUndefined();
  reply();
  await result;
  expect(next.visible()).toBe(true);
  expect(next.show("pane", "term")).toBeUndefined();
  cache.prefetch(pane);
  expect(reads).toEqual(["terminal.history"]);
  next.render();
  expect(next.visible()).toBe(true);
  next.presented();
  next.render();
  expect(next.visible()).toBe(false);
  next.dispose(null);
  clear();
});

test("a hover over herdr-core reads its preview text, never history that would scroll a full-screen program", async () => {
  const { cache, mount, pane, reads, reply, clear } = setup(true);
  const view = mount();
  const result = cache.prefetch(pane);
  expect(reads).toEqual(["terminal.preview_text"]);
  view.show("pane", "term");
  reply();
  await result;
  expect(view.visible()).toBe(true);
  view.dispose(null);
  clear();
});

test("late hover replies cannot cover live output, another pane or a replaced connection", async () => {
  for (const action of ["live", "switch", "close", "disconnect"]) {
    const { cache, mount, pane, reply, clear } = setup();
    const view = mount();
    const result = cache.prefetch(pane);
    view.show("pane", "term");
    if (action === "live") view.presented();
    if (action === "switch") view.show("another", "term");
    if (action === "close") view.dispose(null);
    if (action === "disconnect") clear();
    reply();
    await result;
    expect(view.visible()).toBe(false);
    if (action === "disconnect")
      expect(cache.get(cache.key("pane", "term"))).toBeUndefined();
    clear();
  }
});

test("a confirmed checkpoint is scoped to both pane and terminal and cleared on replacement", () => {
  const { mount, clear } = setup();
  const view = mount();
  view.show("pane", "term");
  view.presented();
  const checkpoint = {
    seq: 15,
    history: new Uint8Array(),
    repaint: "hi",
    pending: new Uint8Array(),
  };
  view.dispose(checkpoint);
  const next = mount();
  expect(next.show("pane", "new")).toBeUndefined();
  expect(next.show("other", "term")).toBeUndefined();
  expect(next.show("pane", "term")).toEqual(checkpoint);
  expect(next.visible()).toBe(true);
  next.clear();
  expect(next.visible()).toBe(false);
  expect(next.show("pane", "term")).toBeUndefined();
  clear();
});

test("P2 #21: passive keepPreviewRows never overwrites a live capture or binary checkpoint", () => {
  const { cache, mount, clear } = setup(true);
  const view = mount();
  view.show("pane", "term");
  view.presented();
  const checkpoint = {
    seq: 42,
    history: new Uint8Array([1, 2]),
    repaint: "live",
    pending: new Uint8Array(),
  };
  view.dispose(checkpoint);

  // Mount another pane so keepPreviewRows has an active painter, then try to overwrite.
  const other = mount();
  other.show("other", "term-other");
  cache.keepPreviewRows("pane", "term", [
    {
      cols: 10,
      chars: Array(10).fill(" "),
      wide: new Uint8Array(10),
      flags: new Uint16Array(10),
      fg: new Uint32Array(10),
      bg: new Uint32Array(10),
      key: "plain preview",
      blank: false,
      hash: 1,
    },
  ]);

  const reopened = mount();
  expect(reopened.show("pane", "term")).toEqual(checkpoint);
  reopened.dispose(null);
  other.dispose(null);
  clear();
});

test("the least recent screens expire or give way to the pixel and count budgets", () => {
  const { cache, bitmap, clear } = setup();
  const item = { ...bitmap(), style: "a", expires: Infinity };
  for (let i = 0; i < 8; i++) cache.keep(String(i), item);
  expect(cache.get("0")).toBeDefined();
  cache.keep("8", item);
  expect(cache.get("1")).toBeUndefined();
  expect(cache.get("0")).toBeDefined();
  cache.keep("old", { ...item, expires: 0 });
  expect(cache.get("old")).toBeUndefined();
  for (const id of ["wide", "wider"])
    cache.keep(id, { ...item, ...bitmap(4000, 1800) });
  expect(cache.get("wide")).toBeUndefined();
  expect(cache.get("wider")).toBeDefined();
  clear();
  expect(cache.get("wider")).toBeUndefined();
});
