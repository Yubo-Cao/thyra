import { describe, expect, test } from "bun:test";
import {
  KEY_ALT,
  KEY_CTRL,
  KEY_SHIFT,
  KEY_SUPER,
  type TerminalKey,
} from "../../../shared/terminalKey";
import {
  encodeMouseWheel,
  encodePaste,
  encodeTerminalKey,
  encodeTerminalKeys,
  KeyboardModeTracker,
  type KeyboardModeSnapshot,
  legacySingleKeyToTerminalKey,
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
    expect(encodePaste("x\x1b[201~y", true)).toBe("\x1b[200~xy\x1b[201~");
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
    expect(encode("hyper+x")).toBeNull();
    expect(encode("")).toBeNull();
  });
});
