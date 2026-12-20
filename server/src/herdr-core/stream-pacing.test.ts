// Binary terminal frames over a private `hc` core: the rolling ThyraDictLZ
// dictionary and negotiated outer codecs shrink them, and once a page
// acknowledges frames, hc only gets credit for what the page has applied.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import type { SafeSend } from "../bridge/client-registry";
import { decodeBinaryFrame } from "../bridge/terminal-binary";
import { appendHistory, decompressPayload } from "../bridge/terminal-dict-lz";
import { serverLogger } from "../utils/logger";
import { HerdrCoreAdapter } from "./rpc-adapter";
import { createHerdrCoreTerminalBridge } from "./terminal-bridge";
import { findHcBinary, type IsolatedHc, startIsolatedHc } from "./test-hc";

async function until<T>(what: string, read: () => T, ms = 8000) {
  const end = Date.now() + ms;
  while (true) {
    const value = read();
    if (value) return value;
    if (Date.now() >= end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

const hcBin = findHcBinary();

describe.skipIf(!hcBin)("herdr-core terminal stream pacing", () => {
  let hc: IsolatedHc;
  beforeAll(() => {
    hc = startIsolatedHc(hcBin!, "thyra-pacing");
  });
  afterAll(() => hc?.dispose());

  async function open() {
    const adapter = new HerdrCoreAdapter({
      target: { kind: "socket", socketPath: hc.socketPath },
    });
    const created = await adapter.call("workspace.create", {
      cwd: hc.root,
      label: "Pacing",
      argv: ["/bin/sh"],
    });
    const terminalId: string = created.root_pane.terminal_id;
    const ws = {
      data: { wireEncodings: new Set(["br", "deflate"]) },
    } as unknown as ServerWebSocket<unknown>;
    // What a page decodes, rebuilt from the frames like the clients do.
    const page = {
      text: "",
      raw: 0,
      wire: 0,
      lastSeq: 0,
      modes: new Set<string>(),
      history: undefined as Uint8Array | undefined,
      fullFrames: 0,
    };
    const safeSend = Object.assign(() => true, {
      binary: (_ws: unknown, bytes: Uint8Array) => {
        const frame = decodeBinaryFrame(bytes);
        const base =
          frame.dict_reset || (frame.full && frame.base_seq === undefined)
            ? undefined
            : page.history;
        const out = frame.payload.length
          ? decompressPayload(
              frame.payload,
              frame.compression,
              base,
              frame.outer_codec,
            )
          : new Uint8Array(0);
        page.history = appendHistory(base, out);
        page.text += Buffer.from(out).toString("latin1");
        page.raw += out.length;
        page.wire += bytes.length;
        page.lastSeq = frame.frame_seq ?? page.lastSeq;
        page.modes.add(`${frame.compression}/${frame.outer_codec ?? "-"}`);
        if (frame.full) page.fullFrames++;
        return true;
      },
    }) as SafeSend;
    const bridge = createHerdrCoreTerminalBridge({
      connectionId: "local",
      connectionGeneration: 1,
      client: adapter.client,
      resolveTerminalId: (id) => adapter.resolveTerminalId(id),
      logger: serverLogger.child("pacing-test"),
      safeSend,
      clientLabel: () => "page",
      markRpcError: () => undefined,
    });
    await bridge.handleTerminalRpc(
      ws,
      "attach",
      "terminal.attach",
      {
        terminal_id: terminalId,
        pane_id: created.root_pane.pane_id,
        cols: 100,
        rows: 30,
        binary: true,
        frame_delta: true,
      },
      () => true,
    );
    await until("first paint", () => page.lastSeq > 0);
    const type = (text: string) =>
      bridge.handleTerminalRpc(
        ws,
        `input-${text.length}`,
        "terminal.input",
        {
          terminal_id: terminalId,
          data: Buffer.from(`${text}\r`).toString("base64"),
        },
        () => true,
      );
    const ack = () =>
      bridge.handleBinaryAck(ws, {
        terminal_id: terminalId,
        seq: page.lastSeq,
      });
    const close = () => {
      bridge.dispose();
      adapter.close();
    };
    const resync = () =>
      bridge.handleTerminalRpc(
        ws,
        "resync",
        "terminal.frame_ack",
        { terminal_id: terminalId, resync: true },
        () => true,
      );
    return { page, type, ack, resync, close };
  }

  test("compresses frames with the rolling dictionary", async () => {
    const { page, type, ack, close } = await open();
    try {
      const timer = setInterval(ack, 10);
      const before = page.raw;
      const wireBefore = page.wire;
      await type(
        "i=0; while [ $i -lt 400 ]; do printf '\\033[32mok\\033[0m line %s of the build log\\n' $i; i=$((i+1)); done; echo DICT_''DONE",
      );
      await until("output", () => page.text.includes("DICT_DONE"));
      clearInterval(timer);
      const raw = page.raw - before;
      const wire = page.wire - wireBefore;
      expect(raw).toBeGreaterThan(10_000);
      expect(wire).toBeLessThan(raw / 3);
      expect([...page.modes].some((m) => m.startsWith("2/"))).toBe(true);
    } finally {
      close();
    }
  }, 20_000);

  test("a JSON resync request repaints like a binary one", async () => {
    const { page, resync, close } = await open();
    try {
      const before = page.fullFrames;
      expect(before).toBeGreaterThan(0);
      await resync();
      await until("repaint", () => page.fullFrames > before);
    } finally {
      close();
    }
  }, 20_000);

  test("an acknowledging page bounds the output in flight", async () => {
    const { page, type, ack, close } = await open();
    try {
      ack();
      const before = page.raw;
      // About 1.9 MB: well past hc's 256 KiB window, short of its 4 MiB repaint.
      await type("seq 1 300000; echo PACE_''DONE");
      await Bun.sleep(1500);
      const stalled = page.raw - before;
      expect(page.text.includes("PACE_DONE")).toBe(false);
      expect(stalled).toBeLessThan(512 * 1024);
      const timer = setInterval(ack, 10);
      await until(
        "paced output",
        () => page.text.includes("PACE_DONE"),
        20_000,
      );
      clearInterval(timer);
      expect(page.raw - before).toBeGreaterThan(1_800_000);
    } finally {
      close();
    }
  }, 40_000);
});
