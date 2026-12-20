import {
  KEY_ALT,
  KEY_CTRL,
  KEY_SHIFT,
  KEY_SUPER,
  type TerminalKey,
  type TerminalKeyName,
} from "../../../shared/terminalKey";

export interface KeyboardModeSnapshot {
  applicationCursor: boolean;
  modifyOtherKeys: 0 | 1 | 2;
  kittyFlags: number;
  /** DECSET 2004: the program wants pasted text bracketed. */
  bracketedPaste: boolean;
}

/** Modes that decide where a wheel goes: the program, its keys, or history. */
export interface TerminalModes {
  /** Any of DECSET 1000/1002/1003: the program receives wheel reports. */
  mouseTracking: boolean;
  mouseEncoding: "x10" | "utf8" | "sgr" | "urxvt" | "sgr-pixels";
  alternateScreen: boolean;
  /** DECSET 1007: wheels on the alternate screen become cursor keys. */
  alternateScroll: boolean;
}

const KITTY_DISAMBIGUATE = 1;
const KITTY_REPORT_EVENTS = 2;
const KITTY_REPORT_ALTERNATES = 4;
const KITTY_REPORT_ALL_KEYS = 8;
const KITTY_REPORT_TEXT = 16;

const MAX_KITTY_STACK = 32;
const MOUSE_MODES = new Set([
  "1000",
  "1002",
  "1003",
  "1005",
  "1006",
  "1015",
  "1016",
]);
const MAX_PENDING_ESCAPE_BYTES = 64;

/**
 * Tracks a terminal's live keyboard encoding modes (DECCKM application cursor,
 * xterm `modifyOtherKeys`, and Kitty keyboard protocol stacks per screen) and
 * bracketed paste from raw VT output chunks emitted by `herdr-core`. Its attach
 * paint restates every mode, so a late viewer starts in sync.
 */
export class KeyboardModeTracker {
  private applicationCursor = false;
  private bracketedPaste = false;
  private modifyOtherKeys: 0 | 1 | 2 = 0;
  private alternateScreen = false;
  private alternateScroll = false;
  /** Enabled mouse tracking (1000/1002/1003) and encoding (1005/1006/1015/1016) modes. */
  private readonly mouse = new Set<number>();
  private normalKittyStack: number[] = [];
  private altKittyStack: number[] = [];
  private pending = "";

  reset(): void {
    this.applicationCursor = false;
    this.bracketedPaste = false;
    this.modifyOtherKeys = 0;
    this.alternateScreen = false;
    this.alternateScroll = false;
    this.mouse.clear();
    this.normalKittyStack.length = 0;
    this.altKittyStack.length = 0;
    this.pending = "";
  }

  modes(): TerminalModes {
    const has = (mode: number) => this.mouse.has(mode);
    return {
      mouseTracking: has(1000) || has(1002) || has(1003),
      mouseEncoding: has(1016)
        ? "sgr-pixels"
        : has(1006)
          ? "sgr"
          : has(1015)
            ? "urxvt"
            : has(1005)
              ? "utf8"
              : "x10",
      alternateScreen: this.alternateScreen,
      alternateScroll: this.alternateScroll,
    };
  }

  snapshot(): KeyboardModeSnapshot {
    const stack = this.alternateScreen
      ? this.altKittyStack
      : this.normalKittyStack;
    return {
      applicationCursor: this.applicationCursor,
      modifyOtherKeys: this.modifyOtherKeys,
      kittyFlags: stack.length > 0 ? stack[stack.length - 1]! : 0,
      bracketedPaste: this.bracketedPaste,
    };
  }

  feed(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    const chunk = Buffer.from(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    ).toString("latin1");
    if (!this.pending && !chunk.includes("\x1b")) return;

    const text = this.pending + chunk;
    this.pending = "";

    let i = 0;
    const len = text.length;
    while (i < len) {
      const esc = text.indexOf("\x1b", i);
      if (esc === -1) break;
      if (esc + 1 >= len) {
        this.pending = "\x1b";
        break;
      }
      const next = text.charCodeAt(esc + 1);
      // RIS: ESC c (full reset)
      if (next === 0x63) {
        this.reset();
        i = esc + 2;
        continue;
      }
      // CSI: ESC [
      if (next !== 0x5b) {
        i = esc + 2;
        continue;
      }
      // Scan CSI parameter bytes (0x30-0x3f), intermediates (0x20-0x2f), final (0x40-0x7e).
      let j = esc + 2;
      while (j < len) {
        const code = text.charCodeAt(j);
        if (code >= 0x40 && code <= 0x7e) break;
        if (code < 0x20 || code > 0x3f) {
          j = -1;
          break;
        }
        j++;
      }
      if (j === -1) {
        // Malformed or interrupted CSI; resume scanning after ESC [.
        i = esc + 2;
        continue;
      }
      if (j >= len) {
        // Incomplete CSI sequence at end of chunk; keep if bounded.
        const tail = text.slice(esc);
        if (tail.length <= MAX_PENDING_ESCAPE_BYTES) {
          this.pending = tail;
        }
        break;
      }

      const body = text.slice(esc + 2, j);
      const finalChar = text.charAt(j);
      this.handleCsi(body, finalChar);
      i = j + 1;
    }
  }

  private handleCsi(body: string, finalChar: string): void {
    // DECSTR soft reset: CSI ! p
    if (body === "!" && finalChar === "p") {
      this.applicationCursor = false;
      this.modifyOtherKeys = 0;
      this.normalKittyStack.length = 0;
      this.altKittyStack.length = 0;
      return;
    }

    // DECSET / DECRST: CSI ? <params> h|l
    if (body.startsWith("?") && (finalChar === "h" || finalChar === "l")) {
      const enable = finalChar === "h";
      const parts = body.slice(1).split(";");
      for (const part of parts) {
        if (part === "1") {
          this.applicationCursor = enable;
        } else if (part === "2004") {
          this.bracketedPaste = enable;
        } else if (part === "1049" || part === "1047" || part === "47") {
          this.alternateScreen = enable;
        } else if (part === "1007") {
          this.alternateScroll = enable;
        } else if (MOUSE_MODES.has(part)) {
          if (enable) this.mouse.add(Number(part));
          else this.mouse.delete(Number(part));
        }
      }
      return;
    }

    // xterm modifyOtherKeys: CSI > 4 [; <mode>] m
    if (body.startsWith(">") && finalChar === "m") {
      const parts = body.slice(1).split(";");
      if (parts[0] === "4") {
        const level = parts.length >= 2 ? Number.parseInt(parts[1]!, 10) : 0;
        this.modifyOtherKeys = level === 2 ? 2 : level === 1 ? 1 : 0;
      }
      return;
    }

    // Kitty keyboard protocol: CSI > [flags] u | CSI < [count] u | CSI = flags [; mode] u
    if (finalChar === "u" && body.length >= 1) {
      const prefix = body.charAt(0);
      const rest = body.slice(1);
      const stack = this.alternateScreen
        ? this.altKittyStack
        : this.normalKittyStack;

      if (prefix === ">") {
        const raw = rest ? Number.parseInt(rest, 10) : 0;
        const flags = Number.isFinite(raw) ? raw & 0x1f : 0;
        if (stack.length >= MAX_KITTY_STACK) stack.shift();
        stack.push(flags);
      } else if (prefix === "<") {
        const raw = rest ? Number.parseInt(rest, 10) : 1;
        const count = Number.isFinite(raw) && raw > 0 ? raw : 1;
        stack.splice(Math.max(0, stack.length - count), count);
      } else if (prefix === "=") {
        const parts = rest.split(";");
        const rawFlags = parts[0] ? Number.parseInt(parts[0], 10) : 0;
        const rawMode = parts[1] ? Number.parseInt(parts[1], 10) : 1;
        const flags = Number.isFinite(rawFlags) ? rawFlags & 0x1f : 0;
        const mode = Number.isFinite(rawMode) ? rawMode : 1;
        const current = stack.length > 0 ? stack[stack.length - 1]! : 0;
        let next = current;
        if (mode === 1) next = flags;
        else if (mode === 2) next = (current | flags) & 0x1f;
        else if (mode === 3) next = current & ~flags & 0x1f;
        if (stack.length === 0) stack.push(next);
        else stack[stack.length - 1] = next;
      }
    }
  }
}

function xtermModParam(mods: number): number {
  let bits = 0;
  if (mods & KEY_SHIFT) bits |= 1;
  if (mods & KEY_ALT) bits |= 2;
  if (mods & KEY_CTRL) bits |= 4;
  if (mods & KEY_SUPER) bits |= 8;
  return 1 + bits;
}

function kittyEventType(kind: TerminalKey["kind"]): 1 | 2 | 3 {
  if (kind === "repeat") return 2;
  if (kind === "release") return 3;
  return 1;
}

function charCodePoint(s: string | undefined): number | null {
  if (!s) return null;
  const cp = s.codePointAt(0);
  return cp !== undefined ? cp : null;
}

function producedCharText(key: TerminalKey): string {
  if (key.text) return key.text;
  const base = key.char ?? "";
  if (!base) return "";
  if (key.mods & KEY_SHIFT) {
    if (key.shifted) return key.shifted;
    if (base.length === 1 && base >= "a" && base <= "z") {
      return base.toUpperCase();
    }
  }
  return base;
}

function ctrlByteForChar(ch: string): string | null {
  const lower = ch.toLowerCase();
  if (lower.length !== 1) return null;
  const code = lower.charCodeAt(0);
  if (code >= 0x61 && code <= 0x7a) {
    return String.fromCharCode(code - 0x60);
  }
  switch (lower) {
    case "@":
    case " ":
    case "2":
      return "\x00";
    case "[":
    case "3":
      return "\x1b";
    case "\\":
    case "4":
      return "\x1c";
    case "]":
    case "5":
      return "\x1d";
    case "^":
    case "6":
      return "\x1e";
    case "_":
    case "/":
    case "-":
    case "7":
      return "\x1f";
    case "?":
    case "8":
      return "\x7f";
    default:
      return null;
  }
}

const CURSOR_CSI_FINAL: Partial<Record<TerminalKeyName, string>> = {
  Up: "A",
  Down: "B",
  Right: "C",
  Left: "D",
  Home: "H",
  End: "F",
};

const TILDE_KEY_NUM: Partial<Record<TerminalKeyName, number>> = {
  Insert: 2,
  Delete: 3,
  PageUp: 5,
  PageDown: 6,
};

function functionKeySpec(
  fn: number,
):
  | { kind: "ss3"; final: string; kittyNum?: number }
  | { kind: "tilde"; num: number }
  | null {
  switch (fn) {
    case 1:
      return { kind: "ss3", final: "P" };
    case 2:
      return { kind: "ss3", final: "Q" };
    case 3:
      return { kind: "ss3", final: "R", kittyNum: 13 };
    case 4:
      return { kind: "ss3", final: "S" };
    case 5:
      return { kind: "tilde", num: 15 };
    case 6:
      return { kind: "tilde", num: 17 };
    case 7:
      return { kind: "tilde", num: 18 };
    case 8:
      return { kind: "tilde", num: 19 };
    case 9:
      return { kind: "tilde", num: 20 };
    case 10:
      return { kind: "tilde", num: 21 };
    case 11:
      return { kind: "tilde", num: 23 };
    case 12:
      return { kind: "tilde", num: 24 };
    case 13:
      return { kind: "tilde", num: 25 };
    case 14:
      return { kind: "tilde", num: 26 };
    case 15:
      return { kind: "tilde", num: 28 };
    case 16:
      return { kind: "tilde", num: 29 };
    case 17:
      return { kind: "tilde", num: 31 };
    case 18:
      return { kind: "tilde", num: 32 };
    case 19:
      return { kind: "tilde", num: 33 };
    case 20:
      return { kind: "tilde", num: 34 };
    default:
      return null;
  }
}

function formatModEvent(
  mods: number,
  eventType: 1 | 2 | 3,
  reportEvents: boolean,
): string {
  const mod = xtermModParam(mods);
  const includeEvent = reportEvents && eventType !== 1;
  if (mod === 1 && !includeEvent) return "";
  return includeEvent ? `${mod}:${eventType}` : String(mod);
}

function encodeKittyKey(key: TerminalKey, mode: KeyboardModeSnapshot): string {
  const flags = mode.kittyFlags;
  const reportEvents = (flags & KITTY_REPORT_EVENTS) !== 0;
  const reportAlternates = (flags & KITTY_REPORT_ALTERNATES) !== 0;
  const reportAll = (flags & KITTY_REPORT_ALL_KEYS) !== 0;
  const reportText = (flags & KITTY_REPORT_TEXT) !== 0;
  const eventType = kittyEventType(key.kind);

  if (eventType === 3 && !reportEvents) return "";

  const mods = key.key === "BackTab" ? key.mods | KEY_SHIFT : key.mods;
  const modEvent = formatModEvent(mods, eventType, reportEvents);

  if (key.key === "Char") {
    const chord = (mods & (KEY_CTRL | KEY_ALT | KEY_SUPER)) !== 0;
    const text = producedCharText(key);
    // Standard Kitty fast path: plain printable text without report-all or
    // non-press event reporting stays literal UTF-8.
    if (!chord && !reportAll && !(reportEvents && eventType !== 1)) {
      return text;
    }
    const baseChar = key.char ?? text;
    const lowerBase =
      baseChar.length === 1 && baseChar >= "A" && baseChar <= "Z"
        ? baseChar.toLowerCase()
        : baseChar;
    const baseCp = charCodePoint(lowerBase);
    if (baseCp === null) return "";

    let keyPart = String(baseCp);
    if (reportAlternates && (mods & KEY_SHIFT) !== 0) {
      const shiftedChar =
        key.shifted ??
        (lowerBase !== baseChar
          ? baseChar
          : lowerBase >= "a" && lowerBase <= "z"
            ? lowerBase.toUpperCase()
            : undefined);
      const shiftedCp = charCodePoint(shiftedChar);
      if (shiftedCp !== null && shiftedCp !== baseCp) {
        keyPart += `:${shiftedCp}`;
      }
    }

    let textPart = "";
    if (reportText && eventType !== 3 && !chord && text) {
      const cps = Array.from(text)
        .map((c) => c.codePointAt(0)!)
        .filter((cp) => cp >= 0x20);
      if (cps.length > 0) textPart = cps.join(":");
    }

    if (textPart) {
      return `\x1b[${keyPart};${modEvent || "1"};${textPart}u`;
    }
    if (modEvent) {
      return `\x1b[${keyPart};${modEvent}u`;
    }
    return `\x1b[${keyPart}u`;
  }

  // Named functional keys with Kitty codepoints: Enter, Tab/BackTab, Backspace, Esc
  const namedCp =
    key.key === "Enter"
      ? 13
      : key.key === "Tab" || key.key === "BackTab"
        ? 9
        : key.key === "Backspace"
          ? 127
          : key.key === "Esc"
            ? 27
            : null;
  if (namedCp !== null) {
    if (key.key === "Esc") {
      if ((flags & KITTY_DISAMBIGUATE) === 0 && !reportAll && !modEvent) {
        return "\x1b";
      }
      return modEvent ? `\x1b[27;${modEvent}u` : "\x1b[27u";
    }
    if (!modEvent && !reportAll) {
      if (key.key === "Enter") return "\r";
      if (key.key === "Tab") return "\t";
      if (key.key === "Backspace") return "\x7f";
    }
    return modEvent ? `\x1b[${namedCp};${modEvent}u` : `\x1b[${namedCp}u`;
  }

  // Cursor / Home / End
  const cursorFinal = CURSOR_CSI_FINAL[key.key];
  if (cursorFinal) {
    if (!modEvent) {
      return mode.applicationCursor
        ? `\x1bO${cursorFinal}`
        : `\x1b[${cursorFinal}`;
    }
    return `\x1b[1;${modEvent}${cursorFinal}`;
  }

  // Insert / Delete / PageUp / PageDown
  const tildeNum = TILDE_KEY_NUM[key.key];
  if (tildeNum !== undefined) {
    return modEvent ? `\x1b[${tildeNum};${modEvent}~` : `\x1b[${tildeNum}~`;
  }

  // Function keys F1-F20
  if (key.key === "F" && key.fn !== undefined) {
    const spec = functionKeySpec(key.fn);
    if (!spec) return "";
    if (spec.kind === "ss3") {
      if (spec.kittyNum !== undefined && (modEvent || reportAll)) {
        return modEvent
          ? `\x1b[${spec.kittyNum};${modEvent}~`
          : `\x1b[${spec.kittyNum}~`;
      }
      if (!modEvent) return `\x1bO${spec.final}`;
      return `\x1b[1;${modEvent}${spec.final}`;
    }
    return modEvent ? `\x1b[${spec.num};${modEvent}~` : `\x1b[${spec.num}~`;
  }

  return "";
}

function encodeLegacyOrModifyOtherKeys(
  key: TerminalKey,
  mode: KeyboardModeSnapshot,
): string {
  if (key.kind === "release") return "";
  const mods = key.key === "BackTab" ? key.mods | KEY_SHIFT : key.mods;
  const mok = mode.modifyOtherKeys;

  // Legacy shells have no Super modifier; never drop Super and type literal text.
  if (mok === 0 && (mods & KEY_SUPER) !== 0) return "";

  const modParam = xtermModParam(mods);
  const alt = (mods & KEY_ALT) !== 0;
  const ctrl = (mods & KEY_CTRL) !== 0;
  const shift = (mods & KEY_SHIFT) !== 0;

  if (key.key === "Char") {
    const base = key.char ?? key.text ?? "";
    if (!base) return "";

    if (mok === 2 && (ctrl || alt || (mods & KEY_SUPER) !== 0)) {
      const lower = base.toLowerCase();
      const plainCtrlAscii =
        ctrl &&
        !alt &&
        !shift &&
        !(mods & KEY_SUPER) &&
        lower >= "a" &&
        lower <= "z";
      if (!plainCtrlAscii) {
        const produced = shift ? producedCharText(key) : base;
        const cp = charCodePoint(produced);
        if (cp !== null) {
          return `\x1b[27;${modParam};${cp}~`;
        }
      }
    }

    if (ctrl) {
      const ctrlByte = ctrlByteForChar(base);
      if (ctrlByte !== null) {
        return alt ? `\x1b${ctrlByte}` : ctrlByte;
      }
      if (mok >= 1) {
        const cp = charCodePoint(shift ? producedCharText(key) : base);
        if (cp !== null) return `\x1b[27;${modParam};${cp}~`;
      }
      return "";
    }

    const text = producedCharText(key);
    return alt ? `\x1b${text}` : text;
  }

  if (key.key === "Enter") {
    if (mok >= 1 && mods !== 0) {
      return `\x1b[27;${modParam};13~`;
    }
    return alt ? "\x1b\r" : "\r";
  }

  if (key.key === "Tab" || key.key === "BackTab") {
    if (key.key === "BackTab" || (shift && !ctrl && !alt)) return "\x1b[Z";
    if (mok >= 1 && mods !== 0) {
      return `\x1b[27;${modParam};9~`;
    }
    return alt ? "\x1b\t" : "\t";
  }

  if (key.key === "Backspace") {
    if (mok === 2 && mods !== 0) {
      return `\x1b[27;${modParam};127~`;
    }
    const ch = ctrl ? "\x08" : "\x7f";
    return alt ? `\x1b${ch}` : ch;
  }

  if (key.key === "Esc") {
    if (mok === 2 && mods !== 0) {
      return `\x1b[27;${modParam};27~`;
    }
    return alt ? "\x1b\x1b" : "\x1b";
  }

  const cursorFinal = CURSOR_CSI_FINAL[key.key];
  if (cursorFinal) {
    if (mods === 0) {
      return mode.applicationCursor
        ? `\x1bO${cursorFinal}`
        : `\x1b[${cursorFinal}`;
    }
    return `\x1b[1;${modParam}${cursorFinal}`;
  }

  const tildeNum = TILDE_KEY_NUM[key.key];
  if (tildeNum !== undefined) {
    return mods === 0 ? `\x1b[${tildeNum}~` : `\x1b[${tildeNum};${modParam}~`;
  }

  if (key.key === "F" && key.fn !== undefined) {
    const spec = functionKeySpec(key.fn);
    if (!spec) return "";
    if (spec.kind === "ss3") {
      return mods === 0
        ? `\x1bO${spec.final}`
        : `\x1b[1;${modParam}${spec.final}`;
    }
    return mods === 0 ? `\x1b[${spec.num}~` : `\x1b[${spec.num};${modParam}~`;
  }

  return "";
}

/** Encode one semantic `TerminalKey` according to the terminal's active modes. */
export function encodeTerminalKey(
  key: TerminalKey,
  mode: KeyboardModeSnapshot,
): string {
  if (mode.kittyFlags > 0) {
    return encodeKittyKey(key, mode);
  }
  return encodeLegacyOrModifyOtherKeys(key, mode);
}

/** Encode a batch of semantic `TerminalKey` events into UTF-8 VT bytes. */
export function encodeTerminalKeys(
  keys: readonly TerminalKey[],
  mode: KeyboardModeSnapshot,
): Buffer {
  let out = "";
  for (const key of keys) {
    out += encodeTerminalKey(key, mode);
  }
  return out.length > 0 ? Buffer.from(out, "utf8") : Buffer.alloc(0);
}

const LEGACY_KEY_MAP: Record<string, TerminalKeyName> = {
  enter: "Enter",
  return: "Enter",
  tab: "Tab",
  backtab: "BackTab",
  backspace: "Backspace",
  esc: "Esc",
  escape: "Esc",
  up: "Up",
  arrowup: "Up",
  down: "Down",
  arrowdown: "Down",
  left: "Left",
  arrowleft: "Left",
  right: "Right",
  arrowright: "Right",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  page_up: "PageUp",
  pagedown: "PageDown",
  page_down: "PageDown",
  delete: "Delete",
  insert: "Insert",
};

/**
 * Convert legacy single-key RPC params (`{ key: "Enter", ctrl?: true, ... }`)
 * into a semantic `TerminalKey` so it goes through the same immediate stream
 * encoder instead of waiting for `herdr-core`'s 3 s quiet-delay `terminal.keys`.
 */
/**
 * One wheel notch at a zero-based cell, encoded as the program's mouse mode
 * asks, or null when the legacy encoding cannot express the cell.
 */
export function encodeMouseWheel(
  up: boolean,
  column: number,
  row: number,
  modes: TerminalModes,
): Buffer | null {
  const button = up ? 64 : 65;
  const x = column + 1;
  const y = row + 1;
  const legacy = (x: number, y: number) =>
    `\x1b[M${String.fromCharCode(button + 32, x + 32, y + 32)}`;
  switch (modes.mouseEncoding) {
    case "sgr":
    case "sgr-pixels":
      return Buffer.from(`\x1b[<${button};${x};${y}M`);
    case "urxvt":
      return Buffer.from(`\x1b[${button + 32};${x};${y}M`);
    case "utf8":
      // Coordinates past 95 are UTF-8 encoded code points.
      return x > 2015 || y > 2015 ? null : Buffer.from(legacy(x, y), "utf8");
    default:
      // One raw byte per coordinate.
      return x > 223 || y > 223 ? null : Buffer.from(legacy(x, y), "latin1");
  }
}

/**
 * Text as a terminal pastes it: line breaks become CR, and a program in
 * bracketed paste mode (DECSET 2004) gets one paste it will not submit.
 * Markers inside the text are dropped so it cannot end the paste early.
 */
export function encodePaste(text: string, bracketed: boolean): string {
  const body = text.replace(/\r?\n/g, "\r");
  return bracketed
    ? `\x1b[200~${body.replace(/\x1b\[20[01]~/g, "")}\x1b[201~`
    : body;
}

/**
 * Parse a named key as `pane.send_input` callers write it (`Enter`,
 * `ctrl+j`, `shift+tab`, `page_up`).
 */
export function namedKeyToTerminalKey(spec: string): TerminalKey | null {
  const trimmed = spec.trim();
  if (!trimmed) return null;
  const parts = trimmed.split("+");
  // "ctrl++" names the plus key.
  const key = parts.length > 1 && parts.at(-1) === "" ? "+" : parts.pop()!;
  if (key === "+" && parts.at(-1) === "") parts.pop();
  const params: Record<string, unknown> = { key };
  for (const raw of parts) {
    const mod = raw.toLowerCase();
    if (mod === "ctrl" || mod === "control" || mod === "c") params.ctrl = true;
    else if (mod === "alt" || mod === "option" || mod === "m")
      params.alt = true;
    else if (mod === "shift" || mod === "s") params.shift = true;
    else if (mod === "super" || mod === "cmd" || mod === "meta") {
      params.super = true;
    } else return null;
  }
  return legacySingleKeyToTerminalKey(params);
}

export function legacySingleKeyToTerminalKey(
  params: Record<string, unknown>,
): TerminalKey | null {
  const raw = typeof params.key === "string" ? params.key : "";
  if (!raw) return null;
  let mods = 0;
  if (params.shift === true) mods |= KEY_SHIFT;
  if (params.ctrl === true) mods |= KEY_CTRL;
  if (params.alt === true) mods |= KEY_ALT;
  if (params.super === true || params.meta === true) mods |= KEY_SUPER;

  const lower = raw.trim().toLowerCase();
  const named = LEGACY_KEY_MAP[lower];
  if (named) return { key: named, mods, kind: "press" };
  if (lower === "space") {
    return { key: "Char", char: " ", text: " ", mods, kind: "press" };
  }
  const fnMatch = /^f([1-9]|1\d|2[0-4])$/.exec(lower);
  if (fnMatch) {
    return { key: "F", fn: Number(fnMatch[1]), mods, kind: "press" };
  }
  if (Array.from(raw).length === 1) {
    return {
      key: "Char",
      char: raw.toLowerCase(),
      ...(mods === 0 || mods === KEY_SHIFT ? { text: raw } : {}),
      mods,
      kind: "press",
    };
  }
  return null;
}
