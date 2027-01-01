// Viewing never resizes over a private `hc` core: pages attach as followers
// at the terminal's real grid, only a page that takes control sizes it, and
// a viewer elsewhere in `herdr-core` (herdr-app, another bridge) that takes
// the terminal sends every page here back to following.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { serverLogger } from "../utils/logger";
import { createDisplayOwnership } from "./display-ownership";
import { HerdrCoreAdapter } from "./rpc-adapter";
import { createHerdrCoreTerminalBridge } from "./terminal-bridge";
import { findHcBinary, type IsolatedHc, startIsolatedHc } from "./test-hc";

type Message = Record<string, any>;
type Socket = ServerWebSocket<unknown>;

async function until<T>(what: string, read: () => T | Promise<T>, ms = 4000) {
  const end = Date.now() + ms;
  while (true) {
    const value = await read();
    if (value) return value;
    if (Date.now() >= end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

const hcBin = findHcBinary();

describe.skipIf(!hcBin)("herdr-core viewing and size control", () => {
  let hc: IsolatedHc;
  beforeAll(() => {
    hc = startIsolatedHc(hcBin!, "thyra-viewing");
  });
  afterAll(() => hc?.dispose());

  async function harness() {
    const adapter = new HerdrCoreAdapter({
      target: { kind: "socket", socketPath: hc.socketPath },
    });
    // Another `herdr-core` client, as herdr-app on another machine.
    const elsewhere = new HerdrCoreAdapter({
      target: { kind: "socket", socketPath: hc.socketPath },
    });
    const created = await adapter.call("workspace.create", {
      cwd: hc.root,
      label: "Viewing",
      argv: ["/bin/sh"],
    });
    const paneId: string = created.root_pane.pane_id;
    const terminalId: string = created.root_pane.terminal_id;
    const grid = async () => {
      const facts = await adapter.client.call("terminal.get", {
        terminal: terminalId,
      });
      return `${facts.cols}x${facts.rows}`;
    };
    const sockets = new Map<string, Socket>();
    const sent = new Map<Socket, Message[]>();
    const socket = (name: string) => {
      let ws = sockets.get(name);
      if (!ws) {
        ws = { data: { name } } as unknown as Socket;
        sockets.set(name, ws);
        sent.set(ws, []);
      }
      return ws;
    };
    const display = createDisplayOwnership();
    const bridge = createHerdrCoreTerminalBridge({
      connectionId: "local",
      connectionGeneration: 1,
      client: adapter.client,
      resolveTerminalId: (id) => adapter.resolveTerminalId(id),
      lookupPaneId: async () => paneId,
      logger: serverLogger.child("viewing-test"),
      safeSend: (ws, payload) => {
        if (typeof payload === "string")
          sent.get(ws)?.push(JSON.parse(payload));
        return true;
      },
      clientLabel: (ws) => (ws.data as { name: string }).name,
      markRpcError: () => undefined,
      displayOwnership: display,
      socketIdentity: (ws) => {
        const name = (ws.data as { name: string }).name;
        return { participantId: name, deviceKey: `device:${name}` };
      },
    });
    let nextId = 0;
    const rpc = async (
      name: string,
      method: string,
      params: Record<string, unknown>,
    ) => {
      const ws = socket(name);
      const id = `r${++nextId}`;
      await bridge.handleTerminalRpc(ws, id, method, params, () => true);
      const reply = sent.get(ws)!.find((m) => m.id === id);
      if (!reply) throw new Error(`${method}: no reply`);
      if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
      return reply.result;
    };
    const frames = (name: string) =>
      sent
        .get(socket(name))!
        .filter((m) => m.terminal)
        .map((m) => m.terminal);
    const latest = (name: string) => frames(name).at(-1);
    const shows = (name: string, size: string, follow = true) =>
      until(`${name} shows ${size}`, () => {
        const frame = latest(name);
        return (
          frame &&
          `${frame.width}x${frame.height}` === size &&
          frame.follow === follow
        );
      });
    const type = (name: string, text: string) =>
      rpc(name, "terminal.input", {
        terminal_id: terminalId,
        data: Buffer.from(text).toString("base64"),
      });
    const take = (name: string) =>
      rpc(name, "terminal.display", {
        pane_id: paneId,
        action: "take",
        automatic: true,
      });
    const attach = (name: string, cols: number, rows: number) =>
      rpc(name, "terminal.attach", {
        terminal_id: terminalId,
        pane_id: paneId,
        cols,
        rows,
        display: "join",
      });
    return {
      adapter,
      elsewhere,
      bridge,
      display,
      paneId,
      terminalId,
      grid,
      rpc,
      shows,
      type,
      take,
      attach,
      close() {
        bridge.dispose();
        display.clear();
        elsewhere.close();
        adapter.close();
      },
    };
  }

  test("viewing never resizes; taking control does, until a viewer elsewhere takes it", async () => {
    const h = await harness();
    try {
      // A new terminal has no size yet: the first viewer's viewport is it.
      const laptop = await h.attach("laptop", 120, 40);
      expect(laptop.controls_display).toBe(false);
      await until("first size", async () => (await h.grid()) === "120x40");
      await h.shows("laptop", "120x40");

      // Opening it on a phone shows that grid, scaled, without moving it.
      const phone = await h.attach("phone", 60, 20);
      expect(phone.controls_display).toBe(false);
      await h.shows("phone", "120x40");
      expect(
        await h.rpc("phone", "terminal.resize", {
          terminal_id: h.terminalId,
          cols: 60,
          rows: 12,
        }),
      ).toEqual({ ok: true, skipped: true, reason: "follow" });
      await h.type("phone", "echo VIEWING\r");
      await Bun.sleep(100);
      expect(await h.grid()).toBe("120x40");
      expect(h.display.owner(h.paneId)).toBeNull();

      // Typing there takes control: its latest viewport sizes the grid.
      await h.take("phone");
      await until("phone grid", async () => (await h.grid()) === "60x12");
      await h.shows("phone", "60x12", false);
      await h.shows("laptop", "60x12");

      // herdr-app elsewhere attaches and types: it sizes the terminal now.
      const handles = await h.elsewhere.client.attachTerminal(h.terminalId, {
        cols: 100,
        rows: 30,
        sizeControl: true,
      });
      try {
        await until(
          "elsewhere grid",
          async () => (await h.grid()) === "100x30",
        );
        handles.sendData("echo ELSEWHERE\r");
        // Every page here follows, and no device here owns the display.
        await h.shows("phone", "100x30");
        await h.shows("laptop", "100x30");
        await until("owner cleared", () => !h.display.owner(h.paneId));
        expect(
          (
            await h.rpc("phone", "terminal.resize", {
              terminal_id: h.terminalId,
              cols: 60,
              rows: 10,
            })
          ).skipped,
        ).toBe(true);
        // A follower's keystrokes still never move the grid.
        await h.type("phone", "echo STILL\r");
        await h.type("laptop", "echo STILL\r");
        await Bun.sleep(150);
        expect(await h.grid()).toBe("100x30");

        // Taking control here again sizes it for the phone.
        await h.take("phone");
        await until("phone again", async () => (await h.grid()) === "60x10");
        await h.shows("laptop", "60x10");
        // That is not a viewer elsewhere taking it: the phone keeps it.
        await Bun.sleep(150);
        expect(h.display.owner(h.paneId)?.participant_id).toBe("phone");
        await h.shows("phone", "60x10", false);

        // herdr-app, now as large as the phone's grid, focuses it there: no
        // grid moves, but it leads, so the phone follows until it takes
        // control again.
        handles.sendFacts({ size: { cols: 60, rows: 10 } });
        handles.sendFocus(true);
        await until("owner cleared", () => !h.display.owner(h.paneId));
        await h.shows("phone", "60x10");
        expect(await h.grid()).toBe("60x10");
      } finally {
        handles.close();
      }
    } finally {
      h.close();
    }
  }, 30_000);

  test("a slow handoff between pages here is not a viewer elsewhere", async () => {
    const h = await harness();
    // On a busy host the new leader's marker trails the old leader's.
    const { client } = h.adapter;
    const attach = client.attachTerminal.bind(client);
    client.attachTerminal = (id, options) =>
      attach(id, {
        ...options,
        handlers: {
          ...options.handlers,
          onSizeControl: (size) => {
            const tell = () => options.handlers?.onSizeControl?.(size);
            if (size.leads) setTimeout(tell, 150);
            else tell();
          },
        },
      });
    try {
      await h.attach("laptop", 120, 40);
      await h.take("laptop");
      await h.shows("laptop", "120x40", false);
      await Bun.sleep(250);
      await h.attach("phone", 60, 20);
      await h.take("phone");
      await until("phone grid", async () => (await h.grid()) === "60x20");
      await Bun.sleep(300);
      expect(h.display.owner(h.paneId)?.participant_id).toBe("phone");
      await h.shows("phone", "60x20", false);
      await h.shows("laptop", "60x20");
    } finally {
      h.close();
    }
  }, 30_000);

  test("a slow same-size handoff between pages here keeps control", async () => {
    const h = await harness();
    const { client } = h.adapter;
    const attach = client.attachTerminal.bind(client);
    client.attachTerminal = (id, options) =>
      attach(id, {
        ...options,
        handlers: {
          ...options.handlers,
          onSizeControl: (size) => {
            const tell = () => options.handlers?.onSizeControl?.(size);
            if (size.leads) setTimeout(tell, 150);
            else tell();
          },
        },
      });
    try {
      await h.attach("laptop", 80, 24);
      await h.take("laptop");
      await h.shows("laptop", "80x24", false);
      await Bun.sleep(250);
      // Second viewer at the exact same grid dimensions takes control.
      await h.attach("phone", 80, 24);
      await h.take("phone");
      await Bun.sleep(300);
      expect(h.display.owner(h.paneId)?.participant_id).toBe("phone");
      await h.shows("phone", "80x24", false);
      await h.shows("laptop", "80x24");
    } finally {
      h.close();
    }
  }, 30_000);

  test("a returning owner resumes unless the grid moved without it", async () => {
    const h = await harness();
    try {
      await h.attach("laptop", 120, 40);
      await h.take("laptop");
      await until("laptop grid", async () => (await h.grid()) === "120x40");
      expect(h.display.owner(h.paneId)?.participant_id).toBe("laptop");

      // Switching away and back at the same size resumes control.
      await h.rpc("laptop", "terminal.detach", { terminal_id: h.terminalId });
      const back = await h.attach("laptop", 120, 40);
      expect(back.controls_display).toBe(true);
      await h.shows("laptop", "120x40", false);
      await h.rpc("laptop", "terminal.detach", { terminal_id: h.terminalId });

      // While nothing here watches, herdr-app elsewhere resizes it.
      const handles = await h.elsewhere.client.attachTerminal(h.terminalId, {
        cols: 90,
        rows: 25,
        sizeControl: true,
      });
      await until("elsewhere grid", async () => (await h.grid()) === "90x25");
      handles.close();

      // Coming back does not take it back: the laptop follows that grid.
      const again = await h.attach("laptop", 120, 40);
      expect(again.controls_display).toBe(false);
      await h.shows("laptop", "90x25");
      expect(h.display.owner(h.paneId)).toBeNull();
      await Bun.sleep(100);
      expect(await h.grid()).toBe("90x25");

      // A window that changed size while away refits the pane it controls.
      await h.take("laptop");
      await until("laptop retakes", async () => (await h.grid()) === "120x40");
      await h.rpc("laptop", "terminal.detach", { terminal_id: h.terminalId });
      const resized = await h.attach("laptop", 110, 36);
      expect(resized.controls_display).toBe(true);
      await until("laptop refits", async () => (await h.grid()) === "110x36");
      await h.shows("laptop", "110x36", false);
    } finally {
      h.close();
    }
  }, 30_000);
});
