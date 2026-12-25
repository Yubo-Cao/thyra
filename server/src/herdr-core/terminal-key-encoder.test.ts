import type { ServerWebSocket } from "bun";
import { describe, expect, test } from "bun:test";
import {
  KEY_ALT,
  KEY_CTRL,
  KEY_SHIFT,
  KEY_SUPER,
  type TerminalKey,
} from "../../../shared/terminalKey";
import type { SafeSend } from "../bridge/client-registry";
import { serverLogger } from "../utils/logger";
import type { HcTerminalStream, HerdrCoreClient } from "./client";
import { createHerdrCoreTerminalBridge } from "./terminal-bridge";
import {
  encodeMouseWheel,
  encodePaste,
  encodeTerminalKey,
  encodeTerminalKeys,
  encodeTypedText,
  hasNonMarkerPasteContent,
  hasUnsafeInsertControlChars,
  KeyboardModeTracker,
  type KeyboardModeSnapshot,
  legacySingleKeyToTerminalKey,
  ModeSyncTracker,
  namedKeyToTerminalKey,
} from "./terminal-key-encoder";

const LEGACY: KeyboardModeSnapshot = {
  applicationCursor: false,
  modifyOtherKeys: 0,
  kittyFlags: 0,
  bracketedPaste: false,
};

describe("KeyboardModeTracker", () => {
  test("tracks DECCKM, modifyOtherKeys, per-screen Kitty stacks, and resets across split chunks", () => {
    const tracker = new KeyboardModeTracker();
    expect(tracker.snapshot()).toEqual(LEGACY);

    // Split DECCKM enable across chunk boundary.
    tracker.feed(Buffer.from("hello \x1b[?"));
    tracker.feed(Buffer.from("1h world"));
    expect(tracker.snapshot().applicationCursor).toBe(true);

    // Push Kitty flags on normal screen, enter alt screen, push different flags, leave alt screen.
    tracker.feed(Buffer.from("\x1b[>1u"));
    expect(tracker.snapshot().kittyFlags).toBe(1);
    tracker.feed(Buffer.from("\x1b[?1049h"));
    expect(tracker.snapshot().kittyFlags).toBe(0);
    tracker.feed(Buffer.from("\x1b[>5u"));
    expect(tracker.snapshot().kittyFlags).toBe(5);
    tracker.feed(Buffer.from("\x1b[=2;2u"));
    expect(tracker.snapshot().kittyFlags).toBe(7);
    tracker.feed(Buffer.from("\x1b[=4;3u"));
    expect(tracker.snapshot().kittyFlags).toBe(3);
    tracker.feed(Buffer.from("\x1b[<1u"));
    expect(tracker.snapshot().kittyFlags).toBe(0);
    tracker.feed(Buffer.from("\x1b[?1049l"));
    expect(tracker.snapshot().kittyFlags).toBe(1);

    // xterm modifyOtherKeys level 2 then 0.
    tracker.feed(Buffer.from("\x1b[>4;2m"));
    expect(tracker.snapshot().modifyOtherKeys).toBe(2);
    tracker.feed(Buffer.from("\x1b[>4m"));
    expect(tracker.snapshot().modifyOtherKeys).toBe(0);

    // Bracketed paste, including a combined DECSET split across chunks.
    tracker.feed(Buffer.from("\x1b[?1;20"));
    tracker.feed(Buffer.from("04h"));
    expect(tracker.snapshot().bracketedPaste).toBe(true);
    tracker.feed(Buffer.from("\x1b[?2004l"));
    expect(tracker.snapshot().bracketedPaste).toBe(false);
    tracker.feed(Buffer.from("\x1b[?2004h"));

    // Full reset clears all state.
    tracker.feed(Buffer.from("\x1bc"));
    expect(tracker.snapshot()).toEqual(LEGACY);
  });
});

describe("encodeTerminalKey", () => {
  test("encodes legacy shell keys, control chords, cursor modes, and drops Super chords", () => {
    expect(
      encodeTerminalKey(
        { key: "Char", char: "a", text: "a", mods: 0, kind: "press" },
        LEGACY,
      ),
    ).toBe("a");
    expect(
      encodeTerminalKey(
        {
          key: "Char",
          char: "a",
          shifted: "A",
          text: "A",
          mods: KEY_SHIFT,
          kind: "press",
        },
        LEGACY,
      ),
    ).toBe("A");
    expect(
      encodeTerminalKey(
        { key: "Char", char: "c", mods: KEY_CTRL, kind: "press" },
        LEGACY,
      ),
    ).toBe("\x03");
    expect(
      encodeTerminalKey(
        { key: "Char", char: "/", mods: KEY_CTRL, kind: "press" },
        LEGACY,
      ),
    ).toBe("\x1f");
    expect(
      encodeTerminalKey(
        { key: "Char", char: "f", mods: KEY_ALT, kind: "press" },
        LEGACY,
      ),
    ).toBe("\x1bf");
    expect(
      encodeTerminalKey(
        { key: "Char", char: "c", mods: KEY_SUPER, kind: "press" },
        LEGACY,
      ),
    ).toBe("");
    expect(
      encodeTerminalKey({ key: "Backspace", mods: 0, kind: "press" }, LEGACY),
    ).toBe("\x7f");
    expect(
      encodeTerminalKey({ key: "Enter", mods: 0, kind: "press" }, LEGACY),
    ).toBe("\r");
    expect(
      encodeTerminalKey({ key: "Tab", mods: KEY_SHIFT, kind: "press" }, LEGACY),
    ).toBe("\x1b[Z");
    expect(
      encodeTerminalKey({ key: "Up", mods: 0, kind: "press" }, LEGACY),
    ).toBe("\x1b[A");
    expect(
      encodeTerminalKey(
        { key: "Up", mods: 0, kind: "press" },
        { ...LEGACY, applicationCursor: true },
      ),
    ).toBe("\x1bOA");
    expect(
      encodeTerminalKey(
        { key: "Char", char: "a", text: "a", mods: 0, kind: "release" },
        LEGACY,
      ),
    ).toBe("");
  });

  test("encodes Kitty keyboard protocol disambiguation, Shift+Enter, events, and alternates", () => {
    const kittyDisambig: KeyboardModeSnapshot = {
      applicationCursor: false,
      modifyOtherKeys: 0,
      kittyFlags: 1,
      bracketedPaste: false,
    };
    // Plain printable text stays literal UTF-8 without REPORT_ALL_KEYS.
    expect(
      encodeTerminalKey(
        { key: "Char", char: "x", text: "x", mods: 0, kind: "press" },
        kittyDisambig,
      ),
    ).toBe("x");
    // Shift+Enter & Ctrl+Enter & Esc disambiguate cleanly for agents & fish 4.
    expect(
      encodeTerminalKey(
        { key: "Enter", mods: KEY_SHIFT, kind: "press" },
        kittyDisambig,
      ),
    ).toBe("\x1b[13;2u");
    expect(
      encodeTerminalKey(
        { key: "Enter", mods: KEY_CTRL, kind: "press" },
        kittyDisambig,
      ),
    ).toBe("\x1b[13;5u");
    expect(
      encodeTerminalKey({ key: "Esc", mods: 0, kind: "press" }, kittyDisambig),
    ).toBe("\x1b[27u");
    expect(
      encodeTerminalKey(
        { key: "Char", char: "c", mods: KEY_CTRL, kind: "press" },
        kittyDisambig,
      ),
    ).toBe("\x1b[99;5u");
    // Releases are omitted unless REPORT_EVENTS (bit 2) is set.
    expect(
      encodeTerminalKey(
        { key: "Char", char: "c", mods: KEY_CTRL, kind: "release" },
        kittyDisambig,
      ),
    ).toBe("");
    expect(
      encodeTerminalKey(
        { key: "Char", char: "c", mods: KEY_CTRL, kind: "release" },
        { ...kittyDisambig, kittyFlags: 3 },
      ),
    ).toBe("\x1b[99;5:3u");
  });

  test("encodes modifyOtherKeys=2 for Shift+Enter and Ctrl+Shift chords", () => {
    const mok2: KeyboardModeSnapshot = {
      applicationCursor: false,
      modifyOtherKeys: 2,
      kittyFlags: 0,
      bracketedPaste: false,
    };
    expect(
      encodeTerminalKey({ key: "Enter", mods: KEY_SHIFT, kind: "press" }, mok2),
    ).toBe("\x1b[27;2;13~");
    expect(
      encodeTerminalKey({ key: "Enter", mods: KEY_CTRL, kind: "press" }, mok2),
    ).toBe("\x1b[27;5;13~");
    expect(
      encodeTerminalKey(
        { key: "Char", char: "c", mods: KEY_CTRL, kind: "press" },
        mok2,
      ),
    ).toBe("\x03");
  });

  test("encodes batched TerminalKey arrays and legacy single-key params", () => {
    const batch: TerminalKey[] = [
      { key: "Char", char: "l", text: "l", mods: 0, kind: "press" },
      { key: "Char", char: "s", text: "s", mods: 0, kind: "press" },
      { key: "Enter", mods: 0, kind: "press" },
    ];
    expect(encodeTerminalKeys(batch, LEGACY).toString("utf8")).toBe("ls\r");

    const legacyCtrlC = legacySingleKeyToTerminalKey({ key: "c", ctrl: true });
    expect(legacyCtrlC).not.toBeNull();
    expect(encodeTerminalKey(legacyCtrlC!, LEGACY)).toBe("\x03");
  });

  test("tracks mouse modes across chunks and encodes wheels for each", () => {
    const tracker = new KeyboardModeTracker();
    expect(tracker.modes().mouseTracking).toBe(false);
    tracker.feed(Buffer.from("\x1b[?1049h\x1b[?10"));
    tracker.feed(Buffer.from("02h"));
    let modes = tracker.modes();
    expect(modes).toMatchObject({
      mouseTracking: true,
      mouseEncoding: "x10",
      alternateScreen: true,
    });
    expect(encodeMouseWheel(true, 0, 0, modes)).toEqual(
      Buffer.from([0x1b, 0x5b, 0x4d, 96, 33, 33]),
    );
    // One raw byte per coordinate, up to 223.
    expect(encodeMouseWheel(false, 150, 2, modes)![4]).toBe(151 + 32);
    expect(encodeMouseWheel(false, 300, 2, modes)).toBeNull();
    tracker.feed(Buffer.from("\x1b[?1006h"));
    modes = tracker.modes();
    expect(encodeMouseWheel(false, 4, 5, modes)!.toString()).toBe(
      "\x1b[<65;5;6M",
    );
    // Turning off another tracking mode keeps 1002 on.
    tracker.feed(Buffer.from("\x1b[?1000l"));
    expect(tracker.modes().mouseTracking).toBe(true);
    tracker.feed(Buffer.from("\x1b[?1002l\x1b[?1007h"));
    expect(tracker.modes()).toMatchObject({
      mouseTracking: false,
      alternateScroll: true,
    });
    tracker.feed(Buffer.from("\x1bc"));
    expect(tracker.modes()).toMatchObject({
      mouseTracking: false,
      mouseEncoding: "x10",
      alternateScreen: false,
      alternateScroll: false,
    });
  });

  test("pastes as a terminal does", () => {
    expect(encodePaste("a\r\nb\nc", false)).toBe("a\rb\rc");
    expect(encodePaste("a\u2028b\u2029c", false)).toBe("a\rb\rc");
    expect(encodePaste("x\x1b[201~y", true)).toBe("\x1b[200~xy\x1b[201~");
    // Nested/overlapping markers cannot reconstruct a closing bracketed-paste delimiter.
    expect(encodePaste("a\x1b[201\x1b[201~~b", true)).toBe(
      "\x1b[200~ab\x1b[201~",
    );
    expect(encodePaste("a\x1b[200\x1b[200~~b", true)).toBe(
      "\x1b[200~ab\x1b[201~",
    );
    // Deeply nested markers strip in linear time without quadratic scanning.
    const depth = 4000;
    const nested = `${"\x1b[201".repeat(depth)}${"~".repeat(depth)}ok`;
    expect(encodePaste(nested, true)).toBe("\x1b[200~ok\x1b[201~");
  });

  test("parses named keys as pane.send_input callers write them", () => {
    const encode = (spec: string) => {
      const key = namedKeyToTerminalKey(spec);
      return key ? encodeTerminalKey(key, LEGACY) : null;
    };
    expect(encode("Enter")).toBe("\r");
    expect(encode("enter")).toBe("\r");
    expect(encode("ctrl+j")).toBe("\n");
    expect(encode("ctrl+c")).toBe("\x03");
    expect(encode("page_up")).toBe("\x1b[5~");
    expect(encode("F20")).toBe("\x1b[34~");
    expect(namedKeyToTerminalKey("F21")).toBeNull();
    expect(namedKeyToTerminalKey("F24")).toBeNull();
    expect(encode("hyper+x")).toBeNull();
    expect(encode("")).toBeNull();
    expect(encodeTypedText("hello world")).toBe("hello world");
    expect(encodeTypedText("a\nb")).toBeNull();
    expect(encodeTypedText("a\u2028b")).toBeNull();
    expect(encodeTypedText("a\x15b")).toBeNull();
  });

  test("ModeSyncTracker catches split CAN+ESC repaints across DATA chunks", () => {
    const tracker = new ModeSyncTracker();
    expect(tracker.isReady).toBe(false);
    // Initial paint enables bracketed paste and ends with ?9001l.
    tracker.feed(Buffer.from("\x18\x1bc\x1b[?2004h\x1b[?9001l"), true);
    expect(tracker.isReady).toBe(true);
    expect(tracker.keyboardMode.snapshot().bracketedPaste).toBe(true);

    // Split midstream repaint: chunk 1 ends with bare CAN (0x18).
    tracker.feed(Buffer.from("\x18"), false);
    expect(tracker.isReady).toBe(false);

    // Chunk 2 starts with ESC c (reset) — must stay unsynced until ?9001 arrives.
    const r2 = tracker.feed(Buffer.from("\x1bc"), false);
    expect(r2.repaint).toBe(true);
    expect(tracker.isReady).toBe(false);
    expect(tracker.keyboardMode.snapshot().bracketedPaste).toBe(false);

    // Chunk 3 finishes restating bracketed paste and ?9001l.
    tracker.feed(Buffer.from("\x1b[?2004h\x1b[?9001l"), false);
    expect(tracker.isReady).toBe(true);
    expect(tracker.keyboardMode.snapshot().bracketedPaste).toBe(true);
  });

  test("final review #4: standalone CAN re-arms unresolved ready promise without event-loop spin", async () => {
    const tracker = new ModeSyncTracker();
    tracker.feed(Buffer.from("\x18\x1bc\x1b[?9001l"), true);
    expect(tracker.isReady).toBe(true);
    const resolvedBefore = tracker.ready;
    tracker.feed(Buffer.from("\x18"), false);
    expect(tracker.isReady).toBe(false);
    expect(tracker.ready).not.toBe(resolvedBefore);

    let suffixRanAt = 0;
    const start = performance.now();
    setTimeout(() => {
      suffixRanAt = performance.now() - start;
      tracker.feed(Buffer.from("\x1bc\x1b[?2004h\x1b[?9001l"), false);
    }, 5);

    const ready = await Promise.race([
      tracker.ready.then(() => true),
      Bun.sleep(300).then(() => false),
    ]);
    expect(ready).toBe(true);
    expect(tracker.isReady).toBe(true);
    expect(suffixRanAt).toBeLessThan(150);
  });

  test("final review #8: hasNonMarkerPasteContent rejects marker-only paste payloads", () => {
    expect(hasNonMarkerPasteContent("\x1b[200~")).toBe(false);
    expect(hasNonMarkerPasteContent("\x1b[201~")).toBe(false);
    expect(hasNonMarkerPasteContent("\x1b[200~\x1b[201~")).toBe(false);
    expect(hasNonMarkerPasteContent("\x1b[201\x1b[201~~")).toBe(false);
    expect(hasNonMarkerPasteContent("\x1b[200~ok\x1b[201~")).toBe(true);
  });

  test("final review #3/#5/#8/#14/#17/#18/#21: bridge guards restream close, stitch timeout, mode-synced scroll, Enter failure, bracketed paste, and F21", async () => {
    const sentReplies: Array<Record<string, unknown>> = [];
    const safeSend = Object.assign(
      (_ws: unknown, message: unknown) => {
        sentReplies.push(JSON.parse(String(message)));
        return true;
      },
      { binary: () => true },
    ) as unknown as SafeSend;

    const writes: string[] = [];
    const streams: Array<{
      closed: boolean;
      handlers: {
        onData?: (bytes: Uint8Array) => void;
        onClose?: (reason: string) => void;
      };
      stream: HcTerminalStream;
    }> = [];
    let nextAttachCloseEarly = false;
    let failSecondWrite = false;
    let writeCount = 0;
    let readShouldTimeout = false;

    const mockClient = {
      supports: () => true,
      call: async (method: string) => {
        if (method === "terminal.read" && readShouldTimeout) {
          throw new Error("herdr-core timeout: terminal.read");
        }
        return {
          address: "t1",
          cols: 80,
          rows: 24,
          text: "",
          complete: true,
        };
      },
      attachTerminal: async (
        terminal: string,
        opts: {
          handlers?: {
            onData?: (bytes: Uint8Array) => void;
            onClose?: (reason: string) => void;
          };
        },
      ) => {
        const rec = {
          closed: false,
          handlers: opts.handlers ?? {},
          stream: null as unknown as HcTerminalStream,
        };
        rec.stream = {
          channel: streams.length + 1,
          terminal: { address: terminal, cols: 80, rows: 24 } as never,
          sizeControl: true,
          automaticInput: true,
          resizeNotifications: true,
          get closed() {
            return rec.closed;
          },
          sendData: (bytes: string | Uint8Array) => {
            writeCount++;
            if (failSecondWrite && writeCount === 2) {
              throw new Error("broken pipe");
            }
            writes.push(
              typeof bytes === "string"
                ? bytes
                : Buffer.from(bytes).toString("utf8"),
            );
          },
          sendAutomaticInput: () => {},
          sendResize: () => {},
          sendFocus: () => {},
          sendFacts: () => {},
          sendCredit: () => {},
          close: () => {
            rec.closed = true;
          },
        };
        streams.push(rec);
        if (nextAttachCloseEarly) {
          nextAttachCloseEarly = false;
          rec.closed = true;
          rec.handlers.onClose?.("stream failed");
        }
        return rec.stream;
      },
    } as unknown as HerdrCoreClient;

    const bridge = createHerdrCoreTerminalBridge({
      connectionId: "conn-1",
      connectionGeneration: 1,
      client: mockClient,
      safeSend,
      logger: serverLogger,
      resolveTerminalId: async () => "t1",
      clientLabel: () => "test",
      markRpcError: () => {},
      pasteEnterDelayMs: 0,
    });
    const ws = { data: {} } as unknown as ServerWebSocket<unknown>;
    const rpc = (id: string, method: string, params: Record<string, unknown>) =>
      bridge.handleTerminalRpc(ws, id, method, params, () => true);
    await rpc("attach-1", "terminal.attach", {
      terminal_id: "t1",
      pane_id: "p1",
      cols: 80,
      rows: 24,
    });
    const s1 = streams[0]!;
    s1.handlers.onData?.(Buffer.from("\x18\x1bc\x1b[?2004l\x1b[?9001l"));

    // #18: require_bracketed_paste enforced on typed and keys-only requests.
    await expect(
      bridge.writeInput("t1", "ok", ["Enter"], {
        paste: false,
        requireBracketedPaste: true,
      }),
    ).rejects.toThrow("require_bracketed_paste");
    await expect(
      bridge.writeInput("t1", "", ["Enter"], {
        paste: true,
        requireBracketedPaste: true,
      }),
    ).rejects.toThrow("[bracketed_paste_required]");
    expect(writes).toEqual([]);

    // #8: marker-only paste rejected before writing body or Enter.
    s1.handlers.onData?.(Buffer.from("\x1b[?2004h"));
    await expect(
      bridge.writeInput("t1", "\x1b[200~", ["Enter"], { paste: true }),
    ).rejects.toThrow("bracketed paste markers");
    expect(writes).toEqual([]);

    // #21: structured F21 press fails instead of acknowledging { ok: true }.
    sentReplies.length = 0;
    await rpc("f21-1", "terminal.key", {
      terminal_id: "t1",
      keys: [{ key: "F", fn: 21 }],
    });
    expect(sentReplies.at(-1)?.error).toBeDefined();
    expect(writes).toEqual([]);

    // #14: semantic application scroll waits for mode sync after repaint reset.
    s1.handlers.onData?.(Buffer.from("\x18\x1bc\x1b[?1049h"));
    sentReplies.length = 0;
    await rpc("scroll-1", "terminal.scroll", {
      terminal_id: "t1",
      source: "history",
      direction: "up",
    });
    expect((sentReplies.at(-1)?.result as { ok?: boolean })?.ok).toBe(false);
    expect(writes).toEqual([]);
    // Finish repaint trailer -> modes synchronized again.
    s1.handlers.onData?.(Buffer.from("\x1b[?2004h\x1b[?9001l"));

    // #5: replacement stream that closes before commit preserves surviving stream.
    nextAttachCloseEarly = true;
    await rpc("resync-1", "terminal.stream", {
      terminal_id: "t1",
      resync: true,
    });
    expect(s1.closed).toBe(false);
    sentReplies.length = 0;
    await rpc("enter-1", "terminal.key", {
      terminal_id: "t1",
      keys: [{ key: "Enter" }],
    });
    expect((sentReplies.at(-1)?.result as { ok?: boolean })?.ok).toBe(true);
    expect(writes).toEqual(["\r"]);

    // #17: write error on final Enter carries [partial_submission].
    writes.length = 0;
    writeCount = 0;
    failSecondWrite = true;
    await expect(
      bridge.writeInput("t1", "hello", ["Enter"], { paste: true }),
    ).rejects.toThrow("[partial_submission]");
    expect(writes).toEqual(["\x1b[200~hello\x1b[201~"]);
    failSecondWrite = false;

    // #3: timed-out terminal.history arms stitch guard until recovery repaint clears it.
    writes.length = 0;
    readShouldTimeout = true;
    await rpc("hist-1", "terminal.history", {
      pane_id: "p1",
      lines: 50,
    });
    await expect(
      bridge.writeInput("t1", "echo one", ["Enter"], { paste: false }),
    ).rejects.toThrow("[terminal_busy]");
    expect(writes).toEqual([]);
    // Recovery repaint from core's StitchGuard::cleanup clears the guard.
    s1.handlers.onData?.(Buffer.from("\x18\x1bc\x1b[?9001l"));
    expect(
      await bridge.writeInput("t1", "echo one", ["Enter"], { paste: false }),
    ).toBe(true);
    expect(writes).toEqual(["echo one", "\r"]);

    bridge.dispose();
  });

  test("final review round 2 (#2/#3/#4/#18 + repeated attach early close)", async () => {
    const sentReplies: Array<Record<string, unknown>> = [];
    const safeSend = Object.assign(
      (_ws: unknown, message: unknown) => {
        sentReplies.push(JSON.parse(String(message)));
        return true;
      },
      { binary: () => true },
    ) as unknown as SafeSend;

    const writes: string[] = [];
    const streams: Array<{
      closed: boolean;
      handlers: {
        onData?: (bytes: Uint8Array) => void;
        onClose?: (reason: string) => void;
      };
      stream: HcTerminalStream;
    }> = [];
    let nextAttachCloseEarly = false;

    const mockClient = {
      supports: () => true,
      call: async () => ({
        address: "t1",
        cols: 80,
        rows: 24,
        text: "",
        complete: true,
      }),
      attachTerminal: async (
        terminal: string,
        opts: {
          handlers?: {
            onData?: (bytes: Uint8Array) => void;
            onClose?: (reason: string) => void;
          };
        },
      ) => {
        const rec = {
          closed: false,
          handlers: opts.handlers ?? {},
          stream: null as unknown as HcTerminalStream,
        };
        rec.stream = {
          channel: streams.length + 1,
          terminal: { address: terminal, cols: 80, rows: 24 } as never,
          sizeControl: true,
          automaticInput: true,
          resizeNotifications: true,
          get closed() {
            return rec.closed;
          },
          sendData: (bytes: string | Uint8Array) => {
            writes.push(
              typeof bytes === "string" ? bytes : Buffer.from(bytes).toString(),
            );
          },
          sendResize: () => {},
          sendFocus: () => {},
          sendCredit: () => {},
          sendAutomaticInput: () => {},
          sendFacts: () => {},
          close: () => {
            rec.closed = true;
          },
        };
        streams.push(rec);
        if (nextAttachCloseEarly) {
          nextAttachCloseEarly = false;
          rec.closed = true;
          rec.handlers.onClose?.("stream failed");
        }
        return rec.stream;
      },
    } as unknown as HerdrCoreClient;

    const bridge = createHerdrCoreTerminalBridge({
      connectionId: "conn-2",
      connectionGeneration: 1,
      client: mockClient,
      safeSend,
      logger: serverLogger,
      resolveTerminalId: async () => "t1",
      clientLabel: () => "test",
      markRpcError: () => {},
      pasteEnterDelayMs: 30,
    });
    const ws = { data: {} } as unknown as ServerWebSocket<unknown>;
    const rpc = (id: string, method: string, params: Record<string, unknown>) =>
      bridge.handleTerminalRpc(ws, id, method, params, () => true);
    await rpc("attach-1", "terminal.attach", {
      terminal_id: "t1",
      pane_id: "p1",
      cols: 80,
      rows: 24,
    });
    const s1 = streams[0]!;
    s1.handlers.onData?.(Buffer.from("\x18\x1bc\x1b[?2004l\x1b[?9001l"));

    // #4: split CAN+ESC repaint resolves ready immediately (~12ms), not after 350ms timeout.
    const tracker = new ModeSyncTracker();
    tracker.feed(Buffer.from("\x1b[?2004h\x1b[?9001l"), true);
    expect(tracker.isReady).toBe(true);
    tracker.feed(Buffer.from("\x18"));
    expect(tracker.isReady).toBe(false);
    const splitReady = tracker.ready;
    const t0 = Date.now();
    setTimeout(() => {
      tracker.feed(Buffer.from("\x1b[?9001l"));
    }, 12);
    await Promise.race([
      splitReady,
      Bun.sleep(200).then(() => {
        throw new Error("split CAN+ESC ready promise timed out");
      }),
    ]);
    expect(tracker.isReady).toBe(true);
    expect(Date.now() - t0).toBeLessThan(150);

    // #2: insert-only paste (keys: []) with line breaks or U+2028/U+2029 requires live mode 2004
    // even when caller omits requireBracketedPaste, and literal=true preserves U+2028/U+2029.
    writes.length = 0;
    s1.handlers.onData?.(Buffer.from("\x1b[?2004l"));
    await expect(
      bridge.writeInput("t1", "echo one\necho two", [], { paste: true }),
    ).rejects.toThrow("[bracketed_paste_required]");
    await expect(
      bridge.writeInput("t1", "echo one\u2028echo two", [], { paste: true }),
    ).rejects.toThrow("[bracketed_paste_required]");
    await expect(
      bridge.writeInput("t1", "echo one\u2028echo two", [], {
        paste: true,
        literal: true,
      }),
    ).rejects.toThrow("[bracketed_paste_required]");
    expect(writes).toEqual([]);
    s1.handlers.onData?.(Buffer.from("\x1b[?2004h"));
    expect(
      await bridge.writeInput("t1", "echo one\u2028echo two", [], {
        paste: true,
        literal: true,
      }),
    ).toBe(true);
    expect(writes).toEqual(["\x1b[200~echo one\u2028echo two\x1b[201~"]);

    // #3: active stitch and non-reset repaint cannot prematurely clear stitch guard.
    writes.length = 0;
    bridge.beginStitch("t1");
    // Even a full reset repaint while stitch is still active must NOT clear it.
    s1.handlers.onData?.(Buffer.from("\x18\x1bc\x1b[?2004h\x1b[?9001l"));
    await expect(
      bridge.writeInput("t1", "echo blocked", ["Enter"], { paste: false }),
    ).rejects.toThrow("[terminal_busy]");
    bridge.endStitch("t1", false);
    // Unrelated non-reset repaint (no \x18\x1bc) must NOT clear post-timeout guard.
    s1.handlers.onData?.(Buffer.from("\x18\x1b[?2004h\x1b[?9001l"));
    await expect(
      bridge.writeInput("t1", "echo still-blocked", ["Enter"], {
        paste: false,
      }),
    ).rejects.toThrow("[terminal_busy]");
    // Full-reset recovery repaint after stitch settled clears it.
    s1.handlers.onData?.(Buffer.from("\x18\x1bc\x1b[?2004h\x1b[?9001l"));
    expect(
      await bridge.writeInput("t1", "echo ok", ["Enter"], { paste: false }),
    ).toBe(true);
    expect(writes).toEqual(["echo ok", "\r"]);

    // #18: losing mode 2004 during the quiet gap aborts Enter with [partial_submission].
    writes.length = 0;
    s1.handlers.onData?.(Buffer.from("\x1b[?2004h"));
    setTimeout(() => {
      s1.handlers.onData?.(Buffer.from("\x1b[?2004l"));
    }, 5);
    await expect(
      bridge.writeInput("t1", "line1\nline2", ["Enter"], {
        paste: true,
        requireBracketedPaste: true,
      }),
    ).rejects.toThrow("[partial_submission]");
    expect(writes).toEqual(["\x1b[200~line1\rline2\x1b[201~"]);

    // New P2: repeated terminal.attach whose replacement stream closes immediately
    // must fail cleanly and leave the original working stream open and intact.
    sentReplies.length = 0;
    nextAttachCloseEarly = true;
    await rpc("attach-early-close", "terminal.attach", {
      terminal_id: "t1",
      pane_id: "p1",
      cols: 80,
      rows: 24,
    });
    const attachReply = sentReplies.find((r) => r.id === "attach-early-close");
    expect(attachReply?.error).toBeDefined();
    expect(s1.closed).toBe(false);
    writes.length = 0;
    s1.handlers.onData?.(Buffer.from("\x1b[?2004h"));
    expect(
      await bridge.writeInput("t1", "still-alive", [], { paste: false }),
    ).toBe(true);
    expect(writes).toEqual(["still-alive"]);

    bridge.dispose();
  });

  test("Round 3 P1-2 & P2-1: subsequent read preserves stitch timeout; actual soft-reset recovery clears it; split initial paint never clears it", async () => {
    const streams: Array<{
      handlers: {
        onData?: (bytes: Uint8Array) => void;
        onClose?: (reason?: string) => void;
      };
      closed: boolean;
      writes: string[];
      stream: HcTerminalStream;
    }> = [];
    const mockClient = {
      call: async () => ({
        id: "t1",
        cols: 80,
        rows: 24,
      }),
      attachTerminal: async (
        id: string,
        opts: {
          cols: number;
          rows: number;
          handlers?: {
            onData?: (bytes: Uint8Array) => void;
            onClose?: (reason?: string) => void;
          };
        },
      ) => {
        const rec = {
          handlers: opts.handlers ?? {},
          closed: false,
          writes: [] as string[],
          stream: null as unknown as HcTerminalStream,
        };
        rec.stream = {
          channel: streams.length + 1,
          terminal: { address: id, cols: opts.cols, rows: opts.rows } as never,
          sizeControl: true,
          automaticInput: true,
          resizeNotifications: true,
          get closed() {
            return rec.closed;
          },
          sendData: (bytes: string | Uint8Array) => {
            rec.writes.push(
              typeof bytes === "string" ? bytes : Buffer.from(bytes).toString(),
            );
          },
          sendResize: () => {},
          sendFocus: () => {},
          sendCredit: () => {},
          sendAutomaticInput: () => {},
          sendFacts: () => {},
          close: () => {
            rec.closed = true;
          },
        };
        streams.push(rec);
        return rec.stream;
      },
    } as unknown as HerdrCoreClient;

    const bridge = createHerdrCoreTerminalBridge({
      connectionId: "conn-r3-stitch",
      connectionGeneration: 1,
      client: mockClient,
      safeSend: () => true,
      logger: serverLogger,
      resolveTerminalId: async () => "t1",
      clientLabel: () => "test",
      markRpcError: () => {},
      pasteEnterDelayMs: 20,
    });
    const ws1 = { data: {} } as unknown as ServerWebSocket<unknown>;
    await bridge.handleTerminalRpc(
      ws1,
      "attach-1",
      "terminal.attach",
      { terminal_id: "t1", pane_id: "p1", cols: 80, rows: 24 },
      () => true,
    );
    const s1 = streams[0]!;
    s1.handlers.onData?.(Buffer.from("\x18\x1b[!p\x1b[?2004h\x1b[?9001l"));

    // P1-2: Timeout read #1, then complete read #2 successfully — guard MUST stay active.
    bridge.beginStitch("t1");
    bridge.endStitch("t1", false);
    expect(await bridge.waitForStitchClear("t1", 0)).toBe(false);
    bridge.beginStitch("t1");
    bridge.endStitch("t1", true);
    expect(await bridge.waitForStitchClear("t1", 0)).toBe(false);
    await expect(
      bridge.writeInput("t1", "abc", ["Enter"], { paste: false }),
    ).rejects.toThrow("[terminal_busy]");

    // P2-1 (reverse misclassification): a new viewer whose initial paint is split
    // across DATA chunks MUST NOT clear the existing timeout guard.
    const ws2 = { data: {} } as unknown as ServerWebSocket<unknown>;
    await bridge.handleTerminalRpc(
      ws2,
      "attach-2",
      "terminal.attach",
      { terminal_id: "t1", pane_id: "p1", cols: 80, rows: 24, follow: true },
      () => true,
    );
    const s2 = streams[1]!;
    s2.handlers.onData?.(Buffer.from("\x18\x1b"));
    s2.handlers.onData?.(Buffer.from("[!p\x1b[?2004h\x1b[?9001l"));
    expect(await bridge.waitForStitchClear("t1", 0)).toBe(false);

    // P2-1 (actual herdr-core recovery repaint): CAN ESC [ ! p ... ESC [ ? 9001 l
    // on an already-synced viewer MUST clear the guard immediately.
    s1.handlers.onData?.(
      Buffer.from("\x18\x1b[!p\x1b[?2026l\x1b[?2004h\x1b[?9001l"),
    );
    expect(await bridge.waitForStitchClear("t1", 0)).toBe(true);
    expect(
      await bridge.writeInput("t1", "abc", ["Enter"], { paste: false }),
    ).toBe(true);
    expect(s1.writes).toEqual(["abc", "\r"]);

    bridge.dispose();
  });

  test("Round 3 P2-5: delayed passive attach cannot replace a newer foreground writable stream on the same socket", async () => {
    const replies: Array<{ id?: string; error?: unknown; result?: unknown }> =
      [];
    const safeSend = (_ws: unknown, payload: string) => {
      replies.push(JSON.parse(payload));
      return true;
    };
    let releasePassive!: () => void;
    const passiveGate = new Promise<void>((resolve) => {
      releasePassive = resolve;
    });
    let markPassiveEntered!: () => void;
    const passiveEntered = new Promise<void>((resolve) => {
      markPassiveEntered = resolve;
    });
    const streams: Array<{
      observe: boolean;
      closed: boolean;
      writes: string[];
      handlers: { onData?: (bytes: Uint8Array) => void };
    }> = [];
    const mockClient = {
      call: async () => ({ id: "t1", cols: 80, rows: 24 }),
      attachTerminal: async (
        id: string,
        opts: {
          cols: number;
          rows: number;
          observe?: boolean;
          handlers?: { onData?: (bytes: Uint8Array) => void };
        },
      ) => {
        if (opts.observe) {
          markPassiveEntered();
          await passiveGate;
        }
        const rec = {
          observe: Boolean(opts.observe),
          closed: false,
          writes: [] as string[],
          handlers: opts.handlers ?? {},
        };
        streams.push(rec);
        return {
          channel: streams.length + 1,
          terminal: { address: id, cols: opts.cols, rows: opts.rows } as never,
          sizeControl: true,
          automaticInput: true,
          resizeNotifications: true,
          get closed() {
            return rec.closed;
          },
          sendData: (bytes: string | Uint8Array) => {
            rec.writes.push(
              typeof bytes === "string" ? bytes : Buffer.from(bytes).toString(),
            );
          },
          sendResize: () => {},
          sendFocus: () => {},
          sendCredit: () => {},
          sendAutomaticInput: () => {},
          sendFacts: () => {},
          close: () => {
            rec.closed = true;
          },
        } as unknown as HcTerminalStream;
      },
    } as unknown as HerdrCoreClient;

    const bridge = createHerdrCoreTerminalBridge({
      connectionId: "conn-r3-race",
      connectionGeneration: 1,
      client: mockClient,
      safeSend,
      logger: serverLogger,
      resolveTerminalId: async () => "t1",
      clientLabel: () => "test",
      markRpcError: () => {},
    });
    const ws = { data: {} } as unknown as ServerWebSocket<unknown>;
    const rpc = (id: string, method: string, params: Record<string, unknown>) =>
      bridge.handleTerminalRpc(ws, id, method, params, () => true);

    // 1. Start delayed passive attach and let it reach openStream before detaching.
    const passiveAttach = rpc("attach-passive", "terminal.attach", {
      terminal_id: "t1",
      pane_id: "p1",
      cols: 80,
      rows: 24,
      follow: true,
      preserve_size: true,
    });
    await passiveEntered;
    // 2. Detach + attach foreground writable stream while passive attach is still pending.
    await rpc("detach-1", "terminal.detach", { terminal_id: "t1" });
    await rpc("attach-fg", "terminal.attach", {
      terminal_id: "t1",
      pane_id: "p1",
      cols: 80,
      rows: 24,
      display: "take",
    });
    const fg = streams.find((s) => !s.observe)!;
    fg.handlers.onData?.(Buffer.from("\x18\x1b[!p\x1b[?9001l"));

    // 3. Release the delayed passive attach.
    releasePassive();
    await passiveAttach;

    const passiveReply = replies.find((r) => r.id === "attach-passive");
    expect(passiveReply?.error).toBeDefined();
    expect(fg.closed).toBe(false);
    const passiveStream = streams.find((s) => s.observe)!;
    expect(passiveStream.closed).toBe(true);

    // 4. Foreground stream still receives Enter bytes.
    await rpc("key-enter", "terminal.key", {
      terminal_id: "t1",
      keys: [{ key: "Enter" }],
    });
    expect(fg.writes).toEqual(["\r"]);
    expect(passiveStream.writes).toEqual([]);

    bridge.dispose();
  });

  test("Round 4 P2-A: detach during async resolveTerminalId/lookupPaneId supersedes earlier attach", async () => {
    let releaseResolve!: () => void;
    const resolveGate = new Promise<void>((r) => {
      releaseResolve = r;
    });
    let attachCalls = 0;
    const replies: Array<{ id?: string; error?: unknown; result?: unknown }> =
      [];
    const safeSend = (_ws: ServerWebSocket<unknown>, data: string) => {
      replies.push(JSON.parse(data));
      return true;
    };
    const mockClient = {
      isLive: () => true,
      call: async () => ({ cols: 80, rows: 24 }),
      attachTerminal: async (
        id: string,
        opts: { cols: number; rows: number },
      ) => {
        attachCalls++;
        return {
          channel: attachCalls + 1,
          terminal: { address: id, cols: opts.cols, rows: opts.rows } as never,
          sizeControl: true,
          automaticInput: true,
          resizeNotifications: true,
          closed: false,
          sendData: () => {},
          sendResize: () => {},
          sendFocus: () => {},
          sendCredit: () => {},
          sendAutomaticInput: () => {},
          sendFacts: () => {},
          close: () => {},
        } as unknown as HcTerminalStream;
      },
    } as unknown as HerdrCoreClient;

    let firstResolve = true;
    const bridge = createHerdrCoreTerminalBridge({
      connectionId: "conn-r4-p2a",
      connectionGeneration: 1,
      client: mockClient,
      safeSend,
      logger: serverLogger,
      resolveTerminalId: async (requested) => {
        if (firstResolve) {
          firstResolve = false;
          await resolveGate;
        }
        return requested === "pane:1" ? "t1" : requested;
      },
      clientLabel: () => "test",
      markRpcError: () => {},
    });
    const ws = { data: {} } as unknown as ServerWebSocket<unknown>;
    const rpc = (id: string, method: string, params: Record<string, unknown>) =>
      bridge.handleTerminalRpc(ws, id, method, params, () => true);

    // Start attach while resolveTerminalId is blocked; send unscoped detach before it finishes.
    const slowAttach = rpc("attach-slow", "terminal.attach", {
      terminal_id: "pane:1",
      cols: 80,
      rows: 24,
    });
    await rpc("detach-early", "terminal.detach", {});
    releaseResolve();
    await slowAttach;

    expect(attachCalls).toBe(0);
    expect(replies.find((r) => r.id === "attach-slow")?.error).toBeDefined();

    // A subsequent attach after detach succeeds normally.
    await rpc("attach-after", "terminal.attach", {
      terminal_id: "t1",
      cols: 80,
      rows: 24,
    });
    expect(attachCalls).toBe(1);
    expect(replies.find((r) => r.id === "attach-after")?.error).toBeUndefined();
    bridge.dispose();
  });

  test("Round 4 P2-D & P3-1: single-pass ModeSyncTracker handles coalesced initial+recovery and stitch tracker clears expired deadline during active read", async () => {
    const tracker = new ModeSyncTracker();
    // Single coalesced chunk containing initial paint + midstream DECSTR recovery paint.
    const res = tracker.feed(
      Buffer.from(
        "\x18\x1b[!p\x1b[?2004h\x1b[?9001l\x18\x1b[!p\x1b[?2004h\x1b[?9001l",
      ),
      true,
    );
    expect(res).toEqual({ repaint: true, recoveryCompleted: true });
    expect(tracker.isReady).toBe(true);

    // Recovery repaint arriving while a second stitch read is active must clear
    // the earlier timed-out deadline so endStitch(tid, true) clears immediately
    // and wakes waiters without sleeping the full timeout.
    const { TerminalStitchTracker } = await import("./terminal-key-encoder");
    const stitch = new TerminalStitchTracker();
    stitch.begin("t1");
    stitch.end("t1", false, 30_000); // Read #1 timed out -> until = now + 30s
    stitch.begin("t1"); // Read #2 active
    stitch.clear("t1"); // Recovery repaint from Read #1 arrives during Read #2
    expect(await stitch.wait("t1", 0)).toBe(false); // Read #2 still active

    const t0 = Date.now();
    const waitPromise = stitch.wait("t1", 500);
    setTimeout(() => stitch.end("t1", true), 10);
    expect(await waitPromise).toBe(true);
    expect(Date.now() - t0).toBeLessThan(200);
  });

  test("Round 5 F1/F3/F16: pre-reserved terminalOp orders detach after delayed auth, cleanupWs aborts in-flight attach, and idle detaches do not leak tombstones", async () => {
    let releaseResolve!: () => void;
    const resolveGate = new Promise<void>((r) => {
      releaseResolve = r;
    });
    let attachCalls = 0;
    let closedStreams = 0;
    const replies: Array<{ id?: string; error?: unknown; result?: unknown }> =
      [];
    const safeSend = (_ws: ServerWebSocket<unknown>, data: string) => {
      replies.push(JSON.parse(data));
      return true;
    };
    let releaseOpen!: () => void;
    const openGate = new Promise<void>((r) => {
      releaseOpen = r;
    });
    let gateNextOpen = false;
    const mockClient = {
      isLive: () => true,
      call: async () => ({ cols: 80, rows: 24 }),
      attachTerminal: async (
        id: string,
        opts: { cols: number; rows: number },
      ) => {
        attachCalls++;
        if (gateNextOpen) {
          gateNextOpen = false;
          await openGate;
        }
        return {
          channel: attachCalls + 1,
          terminal: { address: id, cols: opts.cols, rows: opts.rows } as never,
          sizeControl: true,
          automaticInput: true,
          resizeNotifications: true,
          closed: false,
          sendData: () => {},
          sendResize: () => {},
          sendFocus: () => {},
          sendCredit: () => {},
          sendAutomaticInput: () => {},
          sendFacts: () => {},
          close: () => {
            closedStreams++;
          },
        } as unknown as HcTerminalStream;
      },
    } as unknown as HerdrCoreClient;

    let gateNextResolve = false;
    const bridge = createHerdrCoreTerminalBridge({
      connectionId: "conn-r5-bridge",
      connectionGeneration: 1,
      client: mockClient,
      safeSend,
      logger: serverLogger,
      resolveTerminalId: async (requested) => {
        if (gateNextResolve) {
          gateNextResolve = false;
          await resolveGate;
        }
        return requested;
      },
      clientLabel: () => "test",
      markRpcError: () => {},
    });

    // 1. Finding 1: attach reserves op BEFORE delayed auth; detach runs first.
    const ws1 = { data: {} } as unknown as ServerWebSocket<unknown>;
    const attachLease = bridge.reserveTerminalOp(ws1, "attach");
    const detachLease = bridge.reserveTerminalOp(ws1, "detach");
    try {
      await bridge.handleTerminalRpc(
        ws1,
        "detach-1",
        "terminal.detach",
        { terminal_id: "t-auth" },
        () => true,
        undefined,
        true,
        undefined,
        undefined,
        detachLease,
      );
    } finally {
      detachLease.release();
    }
    try {
      await bridge.handleTerminalRpc(
        ws1,
        "attach-1",
        "terminal.attach",
        { terminal_id: "t-auth", cols: 80, rows: 24 },
        () => true,
        undefined,
        true,
        undefined,
        undefined,
        attachLease,
      );
    } finally {
      attachLease.release();
    }
    expect(attachCalls).toBe(0);
    expect(replies.find((r) => r.id === "attach-1")?.error).toBeDefined();

    // 2. Finding 3A: cleanupWs during resolveTerminalId prevents stream creation.
    const ws2 = { data: {} } as unknown as ServerWebSocket<unknown>;
    gateNextResolve = true;
    const p2 = bridge.handleTerminalRpc(
      ws2,
      "attach-ws2",
      "terminal.attach",
      { terminal_id: "t-ws2", cols: 80, rows: 24 },
      () => true,
    );
    bridge.cleanupWs(ws2);
    releaseResolve();
    await p2;
    expect(attachCalls).toBe(0);

    // 3. Finding 3B: cleanupWs during attachTerminal closes the returned stream.
    const ws3 = { data: {} } as unknown as ServerWebSocket<unknown>;
    gateNextOpen = true;
    const p3 = bridge.handleTerminalRpc(
      ws3,
      "attach-ws3",
      "terminal.attach",
      { terminal_id: "t-ws3", cols: 80, rows: 24 },
      () => true,
    );
    await Promise.resolve();
    await Promise.resolve();
    bridge.cleanupWs(ws3);
    releaseOpen();
    await p3;
    expect(attachCalls).toBe(1);
    expect(closedStreams).toBe(1);

    // 4. Finding 16: detaching arbitrary non-attached IDs leaves no stale block
    //    and a subsequent attach succeeds normally.
    const ws4 = { data: {} } as unknown as ServerWebSocket<unknown>;
    for (let i = 0; i < 20; i++) {
      await bridge.handleTerminalRpc(
        ws4,
        `idle-detach-${i}`,
        "terminal.detach",
        { terminal_id: `ghost-${i}` },
        () => true,
      );
    }
    await bridge.handleTerminalRpc(
      ws4,
      "attach-after-ghosts",
      "terminal.attach",
      { terminal_id: "ghost-0", cols: 80, rows: 24 },
      () => true,
    );
    expect(
      replies.find((r) => r.id === "attach-after-ghosts")?.error,
    ).toBeUndefined();
    expect(attachCalls).toBe(2);

    // 5. Round 6 P2 #5: bounded tombstones during a slow attach.
    //    (a) Once an attach resolves its terminalId, unrelated targeted detaches
    //        allocate zero tombstones and never supersede the resolved attach.
    const ws5 = { data: {} } as unknown as ServerWebSocket<unknown>;
    gateNextOpen = true;
    const p5 = bridge.handleTerminalRpc(
      ws5,
      "attach-ws5",
      "terminal.attach",
      { terminal_id: "t-ws5", cols: 80, rows: 24 },
      () => true,
    );
    await Promise.resolve();
    await Promise.resolve();
    for (let i = 0; i < 400; i++) {
      await bridge.handleTerminalRpc(
        ws5,
        `bogus-detach-${i}`,
        "terminal.detach",
        { terminal_id: `unrelated-${i}` },
        () => true,
      );
    }
    releaseOpen();
    await p5;
    expect(replies.find((r) => r.id === "attach-ws5")?.error).toBeUndefined();

    //    (b) While an attach is still unresolved (before resolveTerminalId),
    //        >256 distinct detaches cap tombstones and fail closed on overflow.
    const ws6 = { data: {} } as unknown as ServerWebSocket<unknown>;
    const slowUnresolved = bridge.reserveTerminalOp(ws6, "attach", "t-slow");
    try {
      for (let i = 0; i < 300; i++) {
        await bridge.handleTerminalRpc(
          ws6,
          `overflow-detach-${i}`,
          "terminal.detach",
          { terminal_id: `overflow-${i}` },
          () => true,
        );
      }
      await bridge.handleTerminalRpc(
        ws6,
        "attach-ws6",
        "terminal.attach",
        { terminal_id: "t-slow", cols: 80, rows: 24 },
        () => true,
        undefined,
        true,
        undefined,
        undefined,
        slowUnresolved,
      );
      const ws6Err = replies.find((r) => r.id === "attach-ws6")?.error as
        | { message?: string }
        | undefined;
      expect(ws6Err?.message).toContain("superseded");
      expect(attachCalls).toBe(3);
    } finally {
      slowUnresolved.release();
    }

    bridge.dispose();
  });

  test("Round 6 P3: encodeTypedText rejects C1 controls (U+0085, U+009B) consistently with hasUnsafeInsertControlChars", () => {
    expect(hasUnsafeInsertControlChars("hello\u0085world")).toBe(true);
    expect(hasUnsafeInsertControlChars("hello\u009b31m")).toBe(true);
    expect(encodeTypedText("hello\u0085world")).toBeNull();
    expect(encodeTypedText("hello\u009b31m")).toBeNull();
    expect(encodeTypedText("plain text")).toBe("plain text");
  });
});
