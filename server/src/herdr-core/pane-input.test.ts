// Pane input over a private `hc` core: a paste lands as one bracketed paste
// and is never submitted unless the caller asked for Enter. hc's own
// `terminal.send` always presses Enter, after a quiet period.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import type { SafeSend } from "../bridge/client-registry";
import { serverLogger } from "../utils/logger";
import { HerdrCoreAdapter } from "./rpc-adapter";
import { createHerdrCoreTerminalBridge } from "./terminal-bridge";
import { findHcBinary, type IsolatedHc, startIsolatedHc } from "./test-hc";
import type { HcReadResult } from "./types";

const hcBin = findHcBinary();

// Shows every byte it reads: ESC as ^[ and CR as ^M.
const ECHO_INPUT = (bracketed: boolean) =>
  `printf '${bracketed ? "\\033[?2004h" : ""}READY\\n'; stty raw -echo; exec cat -v`;

describe.skipIf(!hcBin)("herdr-core pane input", () => {
  let hc: IsolatedHc;
  beforeAll(() => {
    hc = startIsolatedHc(hcBin!, "thyra-pane-input");
  });
  afterAll(() => hc?.dispose());

  async function open(bracketed: boolean, viewer: boolean) {
    const adapter = new HerdrCoreAdapter({
      target: { kind: "socket", socketPath: hc.socketPath },
    });
    const created = await adapter.call("workspace.create", {
      cwd: hc.root,
      label: "Input",
      argv: ["/bin/sh", "-c", ECHO_INPUT(bracketed)],
    });
    const paneId: string = created.root_pane.pane_id;
    const terminalId: string = created.root_pane.terminal_id;
    const bridge = createHerdrCoreTerminalBridge({
      connectionId: "local",
      connectionGeneration: 1,
      client: adapter.client,
      resolveTerminalId: (id) => adapter.resolveTerminalId(id),
      logger: serverLogger.child("pane-input-test"),
      safeSend: Object.assign(() => true, { binary: () => true }) as SafeSend,
      clientLabel: () => "page",
      markRpcError: () => undefined,
    });
    adapter.setDirectInput(bridge.writeInput);
    const screen = async () =>
      (
        (await adapter.client.call("terminal.read", {
          terminal: terminalId,
        })) as HcReadResult
      ).text;
    const until = async (what: string, ok: (text: string) => boolean) => {
      const end = Date.now() + 8000;
      let text = "";
      while (Date.now() < end) {
        text = await screen();
        if (ok(text)) return text;
        await Bun.sleep(50);
      }
      throw new Error(`timed out waiting for ${what}: ${JSON.stringify(text)}`);
    };
    await until("program", (text) => text.includes("READY"));
    if (viewer) {
      const ws = { data: {} } as unknown as ServerWebSocket<unknown>;
      await bridge.handleTerminalRpc(
        ws,
        "attach",
        "terminal.attach",
        { terminal_id: terminalId, pane_id: paneId, cols: 100, rows: 30 },
        () => true,
      );
    }
    const close = () => {
      bridge.dispose();
      adapter.close();
    };
    return { adapter, paneId, screen, until, close };
  }

  for (const viewer of [true, false]) {
    const how = viewer ? "through the attached viewer" : "with no viewer";
    test(`pastes without submitting ${how}`, async () => {
      const { adapter, paneId, until, close } = await open(true, viewer);
      try {
        const started = Date.now();
        await adapter.call("pane.send_input", {
          pane_id: paneId,
          text: "hello\nworld",
          keys: [],
        });
        await until("paste", (text) =>
          text.includes("^[[200~hello^Mworld^[[201~"),
        );
        await adapter.call("pane.paste", { pane_id: paneId, text: "again" });
        const text = await until("second paste", (t) =>
          t.includes("^[[200~again^[[201~"),
        );
        // Nothing pressed Enter after either paste.
        expect(text).not.toMatch(/\^\[\[201~\^M/);
        // hc's terminal.send would have waited for ~3 s of quiet first.
        expect(Date.now() - started).toBeLessThan(2500);
      } finally {
        close();
      }
    }, 20_000);
  }

  for (const viewer of [true, false]) {
    test(`submits with Enter right away when asked ${viewer ? "through the attached viewer" : "with no viewer"}`, async () => {
      const { adapter, paneId, until, close } = await open(true, viewer);
      try {
        const started = Date.now();
        await adapter.call("pane.send_input", {
          pane_id: paneId,
          text: "run it",
          keys: ["Enter"],
        });
        await until("submit", (text) =>
          text.includes("^[[200~run it^[[201~^M"),
        );
        expect(Date.now() - started).toBeLessThan(2500);
        await adapter.call("pane.send_input", {
          pane_id: paneId,
          text: "",
          keys: ["ctrl+c"],
        });
        await until("ctrl+c", (text) => text.includes("^[[201~^M^C"));
      } finally {
        close();
      }
    }, 20_000);
  }

  test("types plain text when the program never asked for bracketed paste", async () => {
    const { adapter, paneId, until, close } = await open(false, true);
    try {
      await adapter.call("pane.paste", { pane_id: paneId, text: "plain" });
      const text = await until("text", (t) => t.includes("plain"));
      expect(text).not.toContain("200~");
    } finally {
      close();
    }
  }, 20_000);
});
