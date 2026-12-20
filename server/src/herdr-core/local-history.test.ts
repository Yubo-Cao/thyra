// A viewer that keeps its own scrollback asks for main-screen history in
// every full paint (terminal_local_history), over a private `hc` core.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import type { SafeSend } from "../bridge/client-registry";
import { serverLogger } from "../utils/logger";
import { HerdrCoreAdapter } from "./rpc-adapter";
import { createHerdrCoreTerminalBridge } from "./terminal-bridge";
import { findHcBinary, type IsolatedHc, startIsolatedHc } from "./test-hc";

const hcBin = findHcBinary();

async function until<T>(what: string, read: () => T, ms = 8000) {
  const end = Date.now() + ms;
  while (true) {
    const value = read();
    if (value) return value;
    if (Date.now() >= end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

describe.skipIf(!hcBin)("herdr-core local history", () => {
  let hc: IsolatedHc;
  beforeAll(() => {
    hc = startIsolatedHc(hcBin!, "thyra-local-history");
  });
  afterAll(() => hc?.dispose());

  async function paint(historyLines?: number) {
    const adapter = new HerdrCoreAdapter({
      target: { kind: "socket", socketPath: hc.socketPath },
    });
    const created = await adapter.call("workspace.create", {
      cwd: hc.root,
      label: "History",
      argv: ["/bin/sh", "-c", "seq 1 300; echo SEQ_''END; sleep 30"],
    });
    const terminalId: string = created.root_pane.terminal_id;
    const read = async () =>
      (await adapter.client.call("terminal.read", { terminal: terminalId }))
        .text as string;
    for (let i = 0; i < 100 && !(await read()).includes("SEQ_END"); i++)
      await Bun.sleep(50);
    let text = "";
    const safeSend = ((_ws: unknown, message: unknown) => {
      const bytes =
        typeof message === "string"
          ? (JSON.parse(message) as { terminal?: { bytes?: string } }).terminal
              ?.bytes
          : undefined;
      if (bytes) text += Buffer.from(bytes, "base64").toString("latin1");
      return true;
    }) as unknown as SafeSend;
    const bridge = createHerdrCoreTerminalBridge({
      connectionId: "local",
      connectionGeneration: 1,
      client: adapter.client,
      resolveTerminalId: (id) => adapter.resolveTerminalId(id),
      logger: serverLogger.child("local-history-test"),
      safeSend,
      clientLabel: () => "page",
      markRpcError: () => undefined,
    });
    const ws = { data: {} } as unknown as ServerWebSocket<unknown>;
    try {
      await bridge.handleTerminalRpc(
        ws,
        "attach",
        "terminal.attach",
        {
          terminal_id: terminalId,
          pane_id: created.root_pane.pane_id,
          cols: 80,
          rows: 24,
          ...(historyLines === undefined
            ? {}
            : { history_lines: historyLines }),
        },
        () => true,
      );
      await until("paint", () => text.includes("SEQ_END"));
      return text;
    } finally {
      bridge.dispose();
      adapter.close();
    }
  }

  test("seeds the first paint with the requested history", async () => {
    const lines = (text: string) =>
      new Set(text.split(/\r?\n|\x1b\[[0-9;]*[A-Za-z]/).filter(Boolean));
    const plain = lines(await paint());
    expect(plain.has("250")).toBe(false);
    const seeded = lines(await paint(100));
    // The 24-row screen holds 278..300; 100 history lines reach back to 178.
    expect(seeded.has("250")).toBe(true);
    expect(seeded.has("180")).toBe(true);
    expect(seeded.has("150")).toBe(false);
  }, 20_000);
});
