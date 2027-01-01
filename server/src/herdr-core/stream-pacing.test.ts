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

  async function open(
    options: {
      adaptive?: boolean;
      ackTimeoutMs?: number;
      /** Acknowledge each frame this long after it arrives (a slow link). */
      ackDelayMs?: number;
    } = {},
  ) {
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
      frames: 0,
      /** Stops the simulated link from acknowledging. */
      deaf: false,
      /** Each `terminal.input_echo`, with the output received before it. */
      echoes: [] as { seq: number; text: string; at: number }[],
    };
    const push = (_ws: unknown, message: unknown) => {
      const { event, data } = JSON.parse(String(message));
      if (event === "terminal.input_echo")
        page.echoes.push({
          seq: data.seq,
          text: page.text,
          at: performance.now(),
        });
      return true;
    };
    const safeSend = Object.assign(push, {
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
        page.frames++;
        const seq = frame.frame_seq;
        if (options.ackDelayMs !== undefined && seq !== undefined)
          setTimeout(() => {
            if (!page.deaf)
              bridge.handleBinaryAck(ws, { terminal_id: terminalId, seq });
          }, options.ackDelayMs);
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
      ackTimeoutMs: options.ackTimeoutMs,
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
        ...(options.adaptive ? { adaptive: true } : {}),
      },
      () => true,
    );
    await until("first paint", () => page.lastSeq > 0);
    const type = (text: string, enter = true, seq?: number) =>
      bridge.handleTerminalRpc(
        ws,
        `input-${text.length}`,
        "terminal.input",
        {
          terminal_id: terminalId,
          data: Buffer.from(enter ? `${text}\r` : text).toString("base64"),
          ...(seq === undefined ? {} : { seq }),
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
    const scroll = (direction: "up" | "down", lines: number) =>
      bridge.handleTerminalRpc(
        ws,
        `scroll-${direction}-${lines}`,
        "terminal.scroll",
        {
          terminal_id: terminalId,
          source: "wheel",
          direction,
          lines,
          column: 5,
          row: 5,
        },
        () => true,
      );
    return { page, type, scroll, ack, resync, close };
  }

  test("confirms numbered input after the output it caused", async () => {
    const { page, type, close } = await open();
    try {
      await type("stty -echo; read -r x; echo GOT_$x");
      await type("a", false, 1);
      await type("b", false, 2);
      await type("", true);
      await until("the first confirmation", () => page.echoes.length > 0);
      // Input in one batch shares a confirmation, which names the newest.
      expect(page.echoes.map(({ seq }) => seq)).toEqual([2]);
      const start = performance.now();
      await type("printf 'ONE_%s\\n' done", true, 3);
      await until("the next one", () => page.echoes.length > 1);
      const [, next] = page.echoes;
      expect(next.seq).toBe(3);
      expect(next.text).toContain("ONE_done");
      expect(next.at - start).toBeGreaterThan(50);
      expect(next.at - start).toBeLessThan(1000);
      // Unnumbered input, from an older page, is not confirmed.
      await type("true");
      await Bun.sleep(150);
      expect(page.echoes.length).toBe(2);
    } finally {
      close();
    }
  }, 20_000);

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

  // Output dribbling out for about three seconds, one line every 20 ms.
  const DRIBBLE =
    "i=0; while [ $i -lt 150 ]; do echo line $i; sleep 0.02; i=$((i+1)); done; echo DRIB''BLE_DONE";

  test("an adaptive page on a slow link gets fewer, larger frames", async () => {
    const count = async (adaptive: boolean) => {
      const { page, type, close } = await open({ adaptive, ackDelayMs: 400 });
      try {
        await Bun.sleep(500);
        const before = page.frames;
        await type(DRIBBLE);
        await until("output", () => page.text.includes("DRIBBLE_DONE"), 15_000);
        return page.frames - before;
      } finally {
        close();
      }
    };
    const paced = await count(true);
    const unpaced = await count(false);
    // Measured 23 against about 150 (one per line); keep headroom for load.
    expect(paced).toBeLessThan(45);
    expect(unpaced).toBeGreaterThan(paced * 3);
  }, 40_000);

  test("echo is not held behind a slow link's frame in flight", async () => {
    const { page, type, close } = await open({
      adaptive: true,
      ackDelayMs: 600,
    });
    try {
      await type("while :; do printf .; sleep 0.05; done &");
      await Bun.sleep(1500);
      const typed = performance.now();
      await type("Q", false);
      await until("echo", () => page.text.includes("Q"), 5000);
      expect(performance.now() - typed).toBeLessThan(300);
    } finally {
      await type("kill %1");
      close();
    }
  }, 20_000);

  test("scroll redraws stay pipelined past INPUT_BOOST_MS on a high-RTT adaptive link", async () => {
    const { page, type, scroll, close } = await open({
      adaptive: true,
      ackDelayMs: 1200,
    });
    try {
      // Enable alternate screen + SGR mouse reporting and answer a wheel batch
      // after 450 ms (longer than INPUT_BOOST_MS = 300 ms, well under the 1200 ms ACK).
      await type(
        "printf '\\033[?1049h\\033[?1000h\\033[?1006h'; stty -echo raw; " +
          "dd bs=64 count=1 >/dev/null 2>&1; sleep 0.45; printf 'SCROLL_''REPLY'",
      );
      await Bun.sleep(1500);
      // Put a fresh frame in flight so framesInFlight >= 1 (normal high-RTT pacing would stall).
      await type("X", false);
      const sent = performance.now();
      await scroll("up", 4);
      await until(
        "scroll reply",
        () => page.text.includes("SCROLL_REPLY"),
        5000,
      );
      // Must arrive shortly after the 450 ms TUI render rather than waiting for the 1200 ms ACK.
      expect(performance.now() - sent).toBeLessThan(1000);
    } finally {
      close();
    }
  }, 20_000);

  test("unacknowledged frames are repainted once", async () => {
    const { page, type, close } = await open({
      adaptive: true,
      ackDelayMs: 50,
      ackTimeoutMs: 500,
    });
    try {
      await Bun.sleep(300);
      page.deaf = true;
      const before = page.fullFrames;
      await type("echo DEAF_''OUTPUT");
      await until("repaint", () => page.fullFrames > before, 5000);
      // Still deaf: no second repaint until something is acknowledged.
      const after = page.fullFrames;
      await Bun.sleep(1500);
      expect(page.fullFrames).toBe(after);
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
