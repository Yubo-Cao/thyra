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

// Shows every byte it reads: ESC as ^[ and CR as ^M. Lines written to the
// control FIFO are printed as printf formats, to switch the program's modes.
const ECHO_INPUT = (bracketed: boolean, control: string) =>
  `mkfifo '${control}'; (while :; do IFS= read -r line < '${control}' && printf "$line"; done) & ` +
  // READY only once raw: earlier input would be echoed and cooked by the tty.
  `stty raw -echo; printf '${bracketed ? "\\033[?2004h" : ""}READY\\r\\n'; exec cat -v`;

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
    const control = `${hc.root}/control-${crypto.randomUUID()}`;
    const created = await adapter.call("workspace.create", {
      cwd: hc.root,
      label: "Input",
      argv: ["/bin/sh", "-c", ECHO_INPUT(bracketed, control)],
    });
    const paneId: string = created.root_pane.pane_id;
    const terminalId: string = created.root_pane.terminal_id;
    const sent: Array<Record<string, any>> = [];
    const bridge = createHerdrCoreTerminalBridge({
      connectionId: "local",
      connectionGeneration: 1,
      client: adapter.client,
      resolveTerminalId: (id) => adapter.resolveTerminalId(id),
      logger: serverLogger.child("pane-input-test"),
      safeSend: Object.assign(
        (_ws: unknown, message: unknown) => {
          if (typeof message === "string") sent.push(JSON.parse(message));
          return true;
        },
        { binary: () => true },
      ) as unknown as SafeSend,
      clientLabel: () => "page",
      markRpcError: () => undefined,
    });
    adapter.setDirectInput(bridge.writeInput);
    adapter.setTerminalInputSerializer(bridge.serializeTerminalInput);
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
    const ws = { data: {} } as unknown as ServerWebSocket<unknown>;
    if (viewer) {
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
    /** Have the program print `format`, then let the viewer read it. */
    const run = async (format: string) => {
      await Bun.write(control, `${format}\n`);
      await Bun.sleep(300);
    };
    const scroll = (params: Record<string, unknown>) =>
      bridge.handleTerminalRpc(
        ws,
        `scroll-${crypto.randomUUID()}`,
        "terminal.scroll",
        { terminal_id: terminalId, source: "wheel", ...params },
        () => true,
      );
    return { adapter, paneId, screen, until, close, run, scroll, sent };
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

  test("routes wheels by the program's modes", async () => {
    const { adapter, paneId, until, close, scroll, run } = await open(
      true,
      true,
    );
    try {
      // Alternate screen without mouse tracking: cursor keys, capped at 8.
      await run("\\033[?1049h");
      await scroll({ direction: "up", lines: 20, column: 2, row: 2 });
      await until("cursor keys", (t) => t.includes("^[[A".repeat(8)));
      // SGR mouse tracking: one wheel report per line, at the cell.
      await run("\\033[?1000h\\033[?1006h");
      await scroll({ direction: "down", lines: 2, column: 4, row: 5 });
      await until("wheel reports", (t) => t.includes("^[[<65;5;6M^[[<65;5;6M"));
      // Main screen, no tracking: the viewer's own scrollback, nothing sent.
      await run("\\033[?1000l\\033[?1049l");
      await adapter.call("pane.paste", { pane_id: paneId, text: "MARK" });
      await scroll({ direction: "up", lines: 3, column: 1, row: 1 });
      const text = await until("marker", (t) => t.includes("MARK"));
      expect(text.slice(text.indexOf("MARK"))).not.toContain("^[[A");
    } finally {
      close();
    }
  }, 20_000);

  test("forwards a program's OSC 52 copy to the page", async () => {
    const { close, run, sent } = await open(true, true);
    try {
      await run("\\033]52;c;aGVsbG8=\\007");
      const copied = () =>
        sent.find((m) => m.terminal_clipboard)?.terminal_clipboard?.data;
      for (let i = 0; i < 60 && !copied(); i++) await Bun.sleep(50);
      expect(copied()).toBe("aGVsbG8=");
    } finally {
      close();
    }
  }, 20_000);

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

  test("serializes concurrent paste+Enter submissions without interleaving", async () => {
    const { adapter, paneId, until, close } = await open(true, true);
    try {
      await Promise.all([
        adapter.call("pane.send_input", {
          pane_id: paneId,
          text: "FIRST_CMD",
          keys: ["Enter"],
        }),
        adapter.call("pane.send_input", {
          pane_id: paneId,
          text: "SECOND_CMD",
          keys: ["Enter"],
        }),
      ]);
      const text = await until(
        "both submissions",
        (t) =>
          t.includes("^[[200~FIRST_CMD^[[201~^M") &&
          t.includes("^[[200~SECOND_CMD^[[201~^M"),
      );
      const firstThenSecond =
        "^[[200~FIRST_CMD^[[201~^M^[[200~SECOND_CMD^[[201~^M";
      const secondThenFirst =
        "^[[200~SECOND_CMD^[[201~^M^[[200~FIRST_CMD^[[201~^M";
      expect(
        text.includes(firstThenSecond) || text.includes(secondThenFirst),
      ).toBe(true);
    } finally {
      close();
    }
  }, 20_000);

  test("require_bracketed_paste rejects insert-only multiline when mode 2004 is off without writing bytes", async () => {
    const { adapter, paneId, until, close } = await open(false, true);
    try {
      await expect(
        adapter.call("pane.send_input", {
          pane_id: paneId,
          text: "echo one\u2028echo two",
          keys: [],
          require_bracketed_paste: true,
        }),
      ).rejects.toThrow(/bracketed_paste_required/);
      // Send a sentinel after the rejected insert to confirm zero bytes leaked.
      await adapter.call("pane.send_input", {
        pane_id: paneId,
        text: "AFTER_REJECT",
        keys: ["Enter"],
        paste: false,
      });
      const text = await until("sentinel", (t) => t.includes("AFTER_REJECT^M"));
      expect(text).not.toContain("echo one");
      expect(text).not.toContain("200~");
    } finally {
      close();
    }
  }, 20_000);

  test("rejects unsupported function key F21 before writing text", async () => {
    const { adapter, paneId, until, close } = await open(true, true);
    try {
      await expect(
        adapter.call("pane.send_input", {
          pane_id: paneId,
          text: "SHOULD_NOT_WRITE",
          keys: ["F21"],
        }),
      ).rejects.toThrow(/unsupported key/i);
      await adapter.call("pane.send_input", {
        pane_id: paneId,
        text: "OK_AFTER_F21",
        keys: ["Enter"],
        paste: false,
      });
      const text = await until("sentinel", (t) => t.includes("OK_AFTER_F21^M"));
      expect(text).not.toContain("SHOULD_NOT_WRITE");
    } finally {
      close();
    }
  }, 20_000);
});
