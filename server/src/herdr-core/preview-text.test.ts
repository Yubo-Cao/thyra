// terminal.preview_text never sends a program input. A core with
// `read_scroll` adds the history it holds; an older core gives the screen.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import type { SafeSend } from "../bridge/client-registry";
import { serverLogger } from "../utils/logger";
import { HerdrCoreAdapter } from "./rpc-adapter";
import { createHerdrCoreTerminalBridge } from "./terminal-bridge";
import { findHcBinary, type IsolatedHc, startIsolatedHc } from "./test-hc";

const hcBin = findHcBinary();

describe.skipIf(!hcBin)("herdr-core preview text", () => {
  let hc: IsolatedHc;
  beforeAll(() => {
    hc = startIsolatedHc(hcBin!, "thyra-preview-text");
    // Terminals the core starts get a 24-row screen.
    const config = join(hc.env.XDG_CONFIG_HOME!, "herdr-core");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "config.toml"), 'headless = "80x24"\n');
  });
  afterAll(() => hc?.dispose());

  test("adds held history and never scrolls a full-screen program", async () => {
    const adapter = new HerdrCoreAdapter({
      target: { kind: "socket", socketPath: hc.socketPath },
    });
    const replies = new Map<string, { result?: { text?: string } }>();
    const safeSend = ((_ws: unknown, message: unknown) => {
      if (typeof message === "string") {
        const parsed = JSON.parse(message);
        if (typeof parsed.id === "string") replies.set(parsed.id, parsed);
      }
      return true;
    }) as unknown as SafeSend;
    const bridge = createHerdrCoreTerminalBridge({
      connectionId: "local",
      connectionGeneration: 1,
      client: adapter.client,
      resolveTerminalId: (id) => adapter.resolveTerminalId(id),
      logger: serverLogger.child("preview-text-test"),
      safeSend,
      clientLabel: () => "page",
      markRpcError: () => undefined,
    });
    const ws = { data: {} } as unknown as ServerWebSocket<unknown>;
    let calls = 0;
    const preview = async (paneId: string) => {
      const id = `preview-${++calls}`;
      await bridge.handleTerminalRpc(
        ws,
        id,
        "terminal.preview_text",
        { pane_id: paneId, lines: 60 },
        () => true,
      );
      return replies.get(id)?.result?.text ?? "";
    };
    const start = async (script: string, ready: string) => {
      const created = await adapter.call("workspace.create", {
        cwd: hc.root,
        label: "Preview",
        argv: ["/bin/sh", "-c", script],
      });
      const terminal: string = created.root_pane.terminal_id;
      const screen = async () =>
        (await adapter.client.call("terminal.read", { terminal }))
          .text as string;
      for (let i = 0; i < 100 && !(await screen()).includes(ready); i++)
        await Bun.sleep(50);
      expect(await screen()).toContain(ready);
      return { pane: created.root_pane.pane_id as string, screen };
    };
    try {
      await adapter.client.connect();
      const held = adapter.client.supports("read_scroll");

      // The main screen: 300 lines on a 24-row screen.
      const main = await start(
        "seq 1 300; echo SEQ_''END; sleep 30",
        "SEQ_END",
      );
      const text = await preview(main.pane);
      expect(text.split("\n").at(-1)).toBe("SEQ_END");
      expect(text.includes("\n250\n")).toBe(held);

      // A full-screen program that tracks the mouse echoes any wheel it gets.
      const full = await start(
        "seq 1 300; printf '\\033[?1049h\\033[?1000h\\033[?1006hFULL_''SCREEN\\r\\n';" +
          " stty raw -echo; exec cat -v",
        "FULL_SCREEN",
      );
      expect(await preview(full.pane)).toContain("FULL_SCREEN");
      await Bun.sleep(300);
      expect(await full.screen()).not.toContain("^[[<");
    } finally {
      bridge.dispose();
      adapter.close();
    }
  }, 20_000);
});
