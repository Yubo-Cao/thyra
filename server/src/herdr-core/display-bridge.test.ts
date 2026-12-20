// Display ownership over a private `hc` core: only the owner's viewport sizes
// a terminal, followers get its grid with `follow: true`, and a resync is a
// styled first paint of a fresh stream.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { componentValidator } from "../../../scripts/protocol/validate";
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

describe.skipIf(!hcBin)("herdr-core display ownership", () => {
  let hc: IsolatedHc;
  beforeAll(() => {
    hc = startIsolatedHc(hcBin!, "thyra-display");
  });
  afterAll(() => hc?.dispose());

  test("the owner sizes the terminal and followers mirror its grid", async () => {
    const adapter = new HerdrCoreAdapter({
      target: { kind: "socket", socketPath: hc.socketPath },
    });
    const created = await adapter.call("workspace.create", {
      cwd: hc.root,
      label: "Display",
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

    const desktop = { data: { name: "desktop" } } as unknown as Socket;
    const phone = { data: { name: "phone" } } as unknown as Socket;
    const identities = new Map([
      [desktop, { participantId: "desktop", deviceKey: "device:desktop" }],
      [phone, { participantId: "phone", deviceKey: "device:phone" }],
    ]);
    const sent = new Map<Socket, Message[]>([
      [desktop, []],
      [phone, []],
    ]);
    const display = createDisplayOwnership();
    const bridge = createHerdrCoreTerminalBridge({
      connectionId: "local",
      connectionGeneration: 1,
      client: adapter.client,
      resolveTerminalId: (id) => adapter.resolveTerminalId(id),
      lookupPaneId: async () => paneId,
      logger: serverLogger.child("display-test"),
      safeSend: (ws, payload) => {
        if (typeof payload === "string")
          sent.get(ws)?.push(JSON.parse(payload));
        return true;
      },
      clientLabel: (ws) => (ws.data as { name: string }).name,
      markRpcError: () => undefined,
      displayOwnership: display,
      socketIdentity: (ws) => identities.get(ws) ?? null,
    });
    let nextId = 0;
    const rpc = async (
      ws: Socket,
      method: string,
      params: Record<string, unknown>,
    ) => {
      const id = `r${++nextId}`;
      await bridge.handleTerminalRpc(ws, id, method, params, () => true);
      const reply = sent.get(ws)!.find((m) => m.id === id);
      if (!reply) throw new Error(`${method}: no reply`);
      if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
      const result = method
        .slice("terminal.".length)
        .replace(/^\w/, (c) => c.toUpperCase());
      const validate = componentValidator(
        `Terminal${result.replace(/_(\w)/g, (_, c) => c.toUpperCase())}Result` as never,
      );
      expect(validate(reply.result)).toBe(true);
      return reply.result;
    };
    const frames = (ws: Socket) =>
      sent
        .get(ws)!
        .filter((m) => m.terminal)
        .map((m) => m.terminal);
    const frameAfter = (ws: Socket, from: number, match: (f: any) => boolean) =>
      until(`frame on ${(ws.data as { name: string }).name}`, () =>
        frames(ws).slice(from).find(match),
      );

    try {
      // Without a claim, the first viewer sizes the terminal.
      const attachedDesktop = await rpc(desktop, "terminal.attach", {
        terminal_id: terminalId,
        cols: 120,
        rows: 40,
      });
      expect(attachedDesktop.controls_display).toBe(true);
      await until("desktop grid", async () => (await grid()) === "120x40");

      // A fresh Control open on the phone takes the display.
      let mark = frames(desktop).length;
      const attachedPhone = await rpc(phone, "terminal.attach", {
        terminal_id: terminalId,
        pane_id: paneId,
        cols: 60,
        rows: 20,
        display: "take",
      });
      expect(attachedPhone.controls_display).toBe(true);
      expect(display.owner(paneId)?.participant_id).toBe("phone");
      await until("phone grid", async () => (await grid()) === "60x20");
      // Even a quiet desktop stream learns that it now follows.
      await frameAfter(desktop, mark, (f) => f.follow === true);

      // A follower's resize and focus never move the grid.
      expect(
        await rpc(desktop, "terminal.resize", {
          terminal_id: terminalId,
          cols: 130,
          rows: 40,
        }),
      ).toEqual({ ok: true, skipped: true, reason: "display_owner" });
      expect(
        await rpc(desktop, "terminal.focus", { terminal_id: terminalId }),
      ).toEqual({ ok: true, skipped: true });
      expect(await grid()).toBe("60x20");

      // The keyboard opens on the phone: the owner refits its rows and the
      // follower's frames report the new grid.
      mark = frames(desktop).length;
      expect(
        await rpc(phone, "terminal.resize", {
          terminal_id: terminalId,
          cols: 60,
          rows: 12,
        }),
      ).toEqual({ ok: true });
      await until("keyboard grid", async () => (await grid()) === "60x12");
      // A quiet follower learns the new grid without waiting for output.
      await frameAfter(
        desktop,
        mark,
        (f) => f.bytes === "" && f.width === 60 && f.height === 12,
      );
      await rpc(phone, "terminal.input", {
        terminal_id: terminalId,
        data: Buffer.from("echo OWNER\r").toString("base64"),
      });
      await frameAfter(
        desktop,
        mark,
        (f) => f.follow === true && f.width === 60 && f.height === 12,
      );
      const phoneFrame = await frameAfter(
        phone,
        0,
        (f) => f.follow === false && f.height === 12,
      );
      expect(phoneFrame.width).toBe(60);

      // Typing on a follower does not hand it the grid.
      await rpc(desktop, "terminal.input", {
        terminal_id: terminalId,
        data: Buffer.from("echo FOLLOWER\r").toString("base64"),
      });
      await frameAfter(desktop, mark, (f) =>
        Buffer.from(f.bytes, "base64").toString().includes("FOLLOWER"),
      );
      expect(await grid()).toBe("60x12");
      expect(display.owner(paneId)?.participant_id).toBe("phone");

      // Take control on the desktop applies its remembered viewport.
      const taken = await rpc(desktop, "terminal.display", {
        pane_id: paneId,
        action: "take",
      });
      expect(taken.display_owners[0].participant_id).toBe("desktop");
      await until("desktop retakes", async () => (await grid()) === "130x40");

      // An explicit View release offers the display to the phone again.
      await rpc(desktop, "terminal.display", {
        pane_id: paneId,
        action: "release",
      });
      expect(display.owner(paneId)?.participant_id).toBe("phone");
      await until("phone again", async () => (await grid()) === "60x12");

      // Reopening on the owner's socket at another size (a second scene)
      // moves the grid, and the quiet follower hears of it.
      mark = frames(desktop).length;
      const reopened = await rpc(phone, "terminal.attach", {
        terminal_id: terminalId,
        pane_id: paneId,
        cols: 70,
        rows: 16,
        display: "take",
      });
      expect(reopened.controls_display).toBe(true);
      await until("reopened grid", async () => (await grid()) === "70x16");
      await frameAfter(
        desktop,
        mark,
        (f) => f.bytes === "" && f.follow === true && f.width === 70,
      );
      await rpc(phone, "terminal.resize", {
        terminal_id: terminalId,
        cols: 60,
        rows: 12,
      });
      await until("phone grid back", async () => (await grid()) === "60x12");

      // A resync is a fresh stream's styled first paint, and deltas continue.
      mark = frames(phone).length;
      await rpc(phone, "terminal.stream", {
        terminal_id: terminalId,
        resync: true,
      });
      const repaint = await frameAfter(
        phone,
        mark,
        (f) => f.base_seq === undefined,
      );
      expect(Buffer.from(repaint.bytes, "base64")[0]).toBe(0x18);
      await rpc(phone, "terminal.input", {
        terminal_id: terminalId,
        data: Buffer.from("echo AFTER_RESYNC\r").toString("base64"),
      });
      const after = await frameAfter(phone, mark, (f) =>
        Buffer.from(f.bytes, "base64").toString().includes("AFTER_RESYNC"),
      );
      expect(after.base_seq).toBeGreaterThanOrEqual(repaint.frame_seq);
      expect(await grid()).toBe("60x12");

      // Losing the phone's socket keeps its claim; another device can take
      // the display at once.
      bridge.cleanupWs(phone);
      expect(display.owner(paneId)?.participant_id).toBe("phone");
      expect(
        (
          await rpc(desktop, "terminal.resize", {
            terminal_id: terminalId,
            cols: 130,
            rows: 40,
          })
        ).skipped,
      ).toBe(true);
      await rpc(desktop, "terminal.display", {
        pane_id: paneId,
        action: "take",
        automatic: true,
      });
      expect(display.owner(paneId)?.participant_id).toBe("desktop");
      await until(
        "desktop after loss",
        async () => (await grid()) === "130x40",
      );
    } finally {
      bridge.dispose();
      display.clear();
      adapter.close();
    }
  }, 30_000);
});
