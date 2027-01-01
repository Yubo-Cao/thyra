import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import {
  HcRpcError,
  type HerdrCoreClient,
  type HcAttachOptions,
} from "./client";
import { HerdrCoreAdapter } from "./rpc-adapter";
import {
  grokThemeName,
  grokPromptReady,
  grokPolarity,
  grokScreen,
} from "./grok-theme-sync";
import { createHerdrCoreTerminalBridge } from "./terminal-bridge";
import { serverLogger } from "../utils/logger";
import type { HcTerminal } from "./types";

const rows = (draft = "", footer = "[unified]") => [
  "Dashboard",
  "",
  "",
  "╭" + "─".repeat(22) + "╮",
  `│ ❯ ${draft.padEnd(19)}│`,
  "╰" + "─".repeat(22) + "╯",
  footer,
  "",
];
const grid = { cols: 24, rows: 8 };
const paint = (draft = "", alt = true, panel = "20;20;20") =>
  "\x18\x1b[!p" +
  (alt ? "\x1b[?1049h" : "") +
  "\x1b[?2004h" +
  (panel ? `\x1b[48;2;${panel}m` : "") +
  rows(draft).join("\r\n") +
  "\x1b[5;5H\x1b[0m\x1b[?9001l";
const dark = {
  appearance: "dark",
  foreground: "#ffeeee",
  background: "#111111",
};
const light = {
  appearance: "light",
  foreground: "#222222",
  background: "#fefefe",
  palette: ["#123456"],
};

test("contrasting cursor and rendered panels, including transparent and uncertain themes", () => {
  expect(grokPolarity("\x1b]12;rgb:44/44/44\x07")).toBe("light");
  expect(grokPolarity("\x1b]12;rgb:c8/c8/c8\x1b\\")).toBe("dark");
  expect(grokPolarity("\x1b[38;2;10;10;10;48;2;240;240;240m")).toBe("light");
  expect(grokPolarity("example [48;2;12;12;12m\x1b[38;2;48;2;3;1;2m")).toBe(
    "terminal",
  );
  expect(grokPolarity("\x1b[48;2;120;130;150m")).toBe("unknown");
  expect(grokScreen(paint(), grid as HcTerminal)).toMatchObject({
    polarity: "dark",
    ready: true,
  });
  expect(grokScreen(paint("", true, ""), grid as HcTerminal)?.polarity).toBe(
    "terminal",
  );
  expect(grokScreen(paint("", false), grid as HcTerminal)).toBeNull();
  expect(
    grokScreen(
      paint().replace("[?2004h", "[?2004h\x1b]12;rgb:44/44/44\x07"),
      grid as HcTerminal,
    )?.polarity,
  ).toBe("light");
  expect(grokScreen(paint().slice(0, -1), grid as HcTerminal)).toBeNull();
  expect(
    grokScreen(paint().replace("[5;5H", "[?25l\x1b[5;5H"), grid as HcTerminal)
      ?.ready,
  ).toBe(false);
});

test("only allow a single safe configured name and preserve native themes", () => {
  for (const name of ["terminal", "Terminal-default", "transparent", "native"])
    expect(grokThemeName("dark", `[ui]\ntheme="${name}"`)).toBeNull();
  const config = `[ui]\ntheme="auto"\nauto_dark_theme="midnight-blue"\nauto_light_theme="paper"`;
  expect(grokThemeName("dark", config)).toBe("midnight-blue");
  expect(grokThemeName("light", config)).toBe("paper");
  expect(grokThemeName("dark", `[ui]\nauto_dark_theme="blue\\n/send"`)).toBe(
    "groknight",
  );
  expect(grokThemeName("light")).toBe("grokday");
});

test("only the empty focused unified input, not a menu, draft or legacy Cursor", () => {
  const ready = (text: string[], row = 4, col = 4) =>
    grokPromptReady(text, 24, row, col);
  expect(ready(rows())).toBe(true);
  expect(ready(rows("Build anything"))).toBe(true);
  expect(ready(rows("Build anything"), 4, 18)).toBe(false);
  expect(ready(rows("draft"))).toBe(false);
  expect(ready(rows("", "Space:prompt"))).toBe(false);
  expect(ready(rows("", "❯ 1. Accept"))).toBe(false);
  expect(ready(rows(), 2)).toBe(false);
  expect(ready(["Sign in"])).toBe(false);
  expect(ready(["/theme", "choose a theme", "❯ Grok Day"])).toBe(false);
  expect(ready(["▄".repeat(23), "  → ", "▀".repeat(23)], 1)).toBe(false);
  expect(ready(rows().map((line) => line.replace("❯", "→")))).toBe(false);
});

type WS = ServerWebSocket<unknown>;
const socket = () => ({ data: {} }) as WS;
const tick = async (ms: number) => {
  jest.advanceTimersByTime(ms);
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

function setup() {
  const ws = socket();
  const writes: string[] = [];
  const facts: unknown[] = [];
  const opens: HcAttachOptions[] = [];
  const state = {
    app: "grok",
    state: "idle",
    draft: "",
    alt: true,
    panel: "20;20;20",
  };
  const client = {
    attachTerminal: async (address: string, options: HcAttachOptions) => {
      opens.push(options);
      options.handlers?.onData?.(
        Buffer.from(paint(state.draft, state.alt, state.panel)),
      );
      return {
        terminal: {
          address,
          ...grid,
          state: "live",
          status: { app: state.app, state: state.state },
        },
        closed: false,
        sizeControl: false,
        sendResize() {},
        sendFocus() {},
        sendCredit() {},
        close() {},
        sendFacts(data: unknown) {
          facts.push(data);
        },
        sendData(data: Uint8Array | string) {
          writes.push(Buffer.from(data).toString());
        },
      };
    },
  } as unknown as HerdrCoreClient;
  const bridge = createHerdrCoreTerminalBridge({
    client,
    connectionGeneration: 1,
    connectionId: "test",
    remote: true,
    resolveTerminalId: async (id) => id,
    logger: serverLogger,
    clientLabel: () => "test",
    markRpcError: () => {
      throw new Error("unexpected rpc error");
    },
    safeSend: () => true,
  });
  const call = (
    method: string,
    params: Record<string, unknown>,
    viewer = ws,
    authorize: () => boolean = () => true,
  ) =>
    bridge.handleTerminalRpc(
      viewer,
      "1",
      `terminal.${method}`,
      params,
      () => true,
      undefined,
      authorize,
    );
  const attach = (
    params: Record<string, unknown> = {},
    viewer = ws,
    authorize?: () => boolean,
  ) =>
    call(
      "attach",
      { terminal_id: "t1", pane_id: "p1", ...grid, ...params },
      viewer,
      authorize,
    );
  return { ws, call, attach, bridge, opens, writes, state, facts };
}

test("remember pre-attach themes, isolate sockets, honor explicit overrides and refresh existing streams", async () => {
  const { call, attach, ws, bridge, opens, facts, state } = setup();
  state.app = "shell";
  try {
    await call("host_theme", light);
    await attach();
    expect(opens[0]?.display).toEqual({
      appearance: "light",
      fg: "#222222",
      bg: "#fefefe",
      palette: { 0: "#123456" },
    });
    await attach({}, socket());
    expect(opens[1]?.display).toBeUndefined();
    await attach({ host_theme: dark });
    await attach({ terminal_id: "t2" });
    expect(opens.slice(-2).map((o) => o.display?.appearance)).toEqual([
      "dark",
      "dark",
    ]);
    await call("host_theme", light);
    expect(facts.slice(-2)).toEqual([
      { display: bridge.displayFor(ws) },
      { display: bridge.displayFor(ws) },
    ]);
    bridge.cleanupWs(ws);
    expect(bridge.displayFor(ws)).toBeUndefined();
  } finally {
    bridge.dispose();
  }
});

test("new panes receive display facts; only explicit display rejection can retry a spawn", async () => {
  const { call, ws, bridge } = setup();
  const adapter = new HerdrCoreAdapter({
    target: { kind: "socket", socketPath: "/tmp/unused-thyra-mock.sock" },
  });
  const rpc = spyOn(adapter.client, "call");
  try {
    await call("host_theme", light);
    const create = () =>
      adapter.call("workspace.create", {}, undefined, bridge.displayFor(ws));
    rpc
      .mockRejectedValueOnce(
        new HcRpcError("unknown parameter display", -32602),
      )
      .mockRejectedValueOnce(new Error("legacy spawn"));
    await expect(create()).rejects.toThrow("legacy spawn");
    expect(
      rpc.mock.calls.map(([method, args]) => [method, args?.display]),
    ).toEqual([
      ["terminal.run", bridge.displayFor(ws)],
      ["terminal.run", undefined],
    ]);
    rpc.mockRejectedValueOnce(new Error("display timeout"));
    await expect(create()).rejects.toThrow("display timeout");
    expect(rpc).toHaveBeenCalledTimes(3);
  } finally {
    rpc.mockRestore();
    adapter.close();
    bridge.dispose();
  }
});

test("topology and stream transitions resume an authorized deferred intent", async () => {
  const { attach, call, bridge, writes, state } = setup();
  state.app = "shell";
  try {
    await attach({ host_theme: light });
    await call("stream", { paused: true });
    state.app = "grok";
    bridge.agentChanged("p1", "grok", "idle");
    await tick(250);
    expect(writes).toEqual([]);
    await call("stream", { paused: false, resync: true });
    await tick(250);
    expect(writes).toEqual(["/theme grokday\r"]);
  } finally {
    bridge.dispose();
  }
});

test("only a controlling Grok alternate screen can drive the theme", async () => {
  for (const reason of [
    "observe",
    "explicitFollow",
    "follow",
    "preserve",
    "guest",
    "revoked",
    "cursor",
    "claude",
    "codex",
    "shell",
    "main",
    "terminal",
    "matching",
  ]) {
    const { attach, bridge, writes, state, ws } = setup();
    let allowed = reason !== "guest";
    try {
      if (["cursor", "claude", "codex", "shell"].includes(reason))
        state.app = reason;
      if (reason === "main") state.alt = false;
      if (reason === "terminal") state.panel = "";
      if (reason === "matching") state.panel = "240;240;240";
      if (reason === "follow") await attach({}, socket());
      await attach(
        {
          host_theme: light,
          observe: reason === "observe",
          follow: reason === "explicitFollow",
          preserve_size: reason === "preserve",
        },
        ws,
        () => allowed,
      );
      if (reason === "revoked") allowed = false;
      await tick(500);
      expect(writes).toEqual([]);
    } finally {
      bridge.dispose();
    }
  }
});

test("debounce, defer busy and draft, and wait out other input before sending once", async () => {
  const { call, attach, bridge, writes, state } = setup();
  try {
    state.state = "working";
    await attach({ host_theme: light });
    await tick(200);
    expect(writes).toEqual([]);
    state.state = "blocked";
    bridge.agentChanged("p1", "grok", state.state);
    await tick(500);
    expect(writes).toEqual([]);
    state.state = "idle";
    state.draft = "notes";
    bridge.agentChanged("p1", "grok", state.state);
    await tick(150);
    expect(writes).toEqual([]);
    state.draft = "";
    await call("input", {
      terminal_id: "t1",
      data: Buffer.from("\x15").toString("base64"),
    });
    await call("host_theme", dark);
    await tick(50);
    await call("host_theme", light);
    await tick(150);
    expect(writes).toEqual(["\x15"]);
    await tick(500);
    await tick(4000);
    expect(writes).toEqual(["\x15", "/theme grokday\r"]);
  } finally {
    bridge.dispose();
  }
});

test("a reversal, close or manual slash command cancels queued sync", async () => {
  for (const reason of ["reversal", "close", "manual"]) {
    const { call, attach, bridge, writes, state, ws } = setup();
    try {
      state.draft = "notes";
      await attach({ host_theme: light });
      await tick(200);
      if (reason === "reversal") await call("host_theme", dark);
      if (reason === "close") bridge.cleanupWs(ws);
      if (reason === "manual")
        for (const ch of "/theme paper\r")
          await call("input", { data: Buffer.from(ch).toString("base64") });
      state.draft = "";
      await tick(3000);
      await tick(5000);
      expect(writes.join("")).toBe(reason === "manual" ? "/theme paper\r" : "");
    } finally {
      bridge.dispose();
    }
  }
});
