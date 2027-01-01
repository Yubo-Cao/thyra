import { homedir } from "node:os";
import { join } from "node:path";
import {
  agentInputHasText,
  scanPromptBox,
  screenShowsSelection,
} from "../../../packages/termglide/src/agents";
import type { HerdrCoreClient } from "./client";
import type { HcTerminal } from "./types";

type Appearance = "dark" | "light";
type Polarity = Appearance | "terminal" | "unknown";
const native = /^(terminal|terminal-default|transparent|native)$/i;

export function grokThemeName(appearance: Appearance, toml = "") {
  const { ui } = Bun.TOML.parse(toml) as { ui?: Record<string, unknown> };
  if (typeof ui?.theme === "string" && native.test(ui.theme.trim()))
    return null;
  const name = ui?.[`auto_${appearance}_theme`];
  // A config value is data, never a second command, keystroke or option.
  if (typeof name === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(name))
    return name;
  return appearance === "light" ? "grokday" : "groknight";
}

async function themeName(appearance: Appearance, remote: boolean) {
  if (remote) return grokThemeName(appearance);
  try {
    const home = process.env.GROK_HOME || join(homedir(), ".grok");
    return grokThemeName(
      appearance,
      await Bun.file(join(home, "config.toml")).text(),
    );
  } catch (error) {
    // Don't overwrite an unreadable or partially written local preference.
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? grokThemeName(appearance)
      : null;
  }
}

function luminance(r: number, g: number, b: number) {
  return 0.213 * r + 0.715 * g + 0.072 * b;
}

/** OSC 12 is the contrasting cursor; hc's saved screen retains the panels. */
export function grokPolarity(ansi: string): Polarity {
  const cursor = [
    ...ansi.matchAll(
      /\x1b\]12;rgb:([\da-f]{2})\/([\da-f]{2})\/([\da-f]{2})(?:\x07|\x1b\\)/gi,
    ),
  ].at(-1);
  if (cursor) {
    const value = luminance(
      parseInt(cursor[1]!, 16),
      parseInt(cursor[2]!, 16),
      parseInt(cursor[3]!, 16),
    );
    return value > 155 ? "dark" : value < 100 ? "light" : "unknown";
  }
  let dark = 0,
    light = 0,
    panels = 0;
  // Match actual SGR only. A transcript can itself discuss color escapes;
  // a foreground color's components can also contain the numbers 48, 2.
  for (const sgr of ansi.matchAll(/\x1b\[([\d;]+)m/g)) {
    const args = sgr[1]!.split(";").map(Number);
    for (let i = 0; i < args.length; i++) {
      const code = args[i];
      if (code !== 38 && code !== 48 && code !== 58) continue;
      const mode = args[++i];
      if (mode === 5) i++;
      if (mode !== 2) continue;
      if (code === 48 && i + 3 < args.length) {
        const value = luminance(args[i + 1]!, args[i + 2]!, args[i + 3]!);
        if (value < 100) dark++;
        if (value > 155) light++;
        panels++;
      }
      i += 3;
    }
  }
  if (!panels) return "terminal";
  return dark > panels * 0.6
    ? "dark"
    : light > panels * 0.6
      ? "light"
      : "unknown";
}

export function grokPromptReady(
  rows: string[],
  cols: number,
  row: number,
  col: number,
) {
  const scan = scanPromptBox("grok", rows, cols);
  if (scan.state !== "box" || scan.transcriptFocused) return false;
  const { region } = scan;
  // Legacy Cursor shares the scanner, but has half-block edges, not this frame.
  return (
    region.rightPadCols === 2 &&
    /^ *│ ❯ /.test(rows[region.inputTop] ?? "") &&
    row >= region.inputTop &&
    row <= region.inputBottom &&
    col === (region.leftCol ?? 0) + 4 &&
    !screenShowsSelection(rows, region.inputTop - 1) &&
    !agentInputHasText(rows, region, col)
  );
}

export function grokScreen(paint: string, terminal: HcTerminal) {
  // Only accept a whole hc first paint. The primary screen, title, OSC status
  // and any deltas after the mode marker aren't part of the active grid.
  const start = paint.lastIndexOf("\x1b[?1049h");
  const end = paint.search(/\x1b\[\?9001[hl]/);
  if (start < 0 || end <= start) return null;
  const active = paint.slice(start, end);
  const screen = active.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  const cursor = [...screen.matchAll(/\x1b\[(\d+);(\d+)H/g)].at(-1);
  if (!cursor) return null;
  const rows = screen
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|H)/g, "")
    .split(/\r?\n/);
  if (rows.length !== terminal.rows) return null;
  const row = Number(cursor[1]) - 1,
    col = Number(cursor[2]) - 1;
  return {
    polarity: grokPolarity(active),
    row,
    col,
    ready:
      !screen.includes("\x1b[?25l") &&
      grokPromptReady(rows, terminal.cols, row, col),
    manual: rows.some((line) => /^\s*│ ❯ \/theme\b/i.test(line)),
  };
}

/** `terminal.read` has neither styles nor cursor coordinates. An observer
 * receives both in a single consistent, non-resizing, history-free snapshot. */
export async function observeGrok(
  client: HerdrCoreClient,
  id: string,
  cols: number,
  rows: number,
) {
  let paint = "";
  const decoder = new TextDecoder();
  const done = Promise.withResolvers<void>();
  const stream = await client.attachTerminal(id, {
    cols,
    rows,
    observe: true,
    history: 0,
    handlers: {
      onData(bytes) {
        if (paint.length > 2_000_000) return;
        const from = Math.max(0, paint.length - 8);
        paint += decoder.decode(bytes, { stream: true });
        if (
          /\x1b\[\?9001[hl]/.test(paint.slice(from)) ||
          paint.length > 2_000_000
        )
          done.resolve();
      },
      onClose: () => done.resolve(),
    },
  });
  const timeout = setTimeout(() => done.resolve(), 3000);
  try {
    await done.promise;
    const term = stream.terminal;
    if (
      stream.closed ||
      term.state !== "live" ||
      (term.status?.app ?? term.agent) !== "grok" ||
      term.cols !== cols ||
      term.rows !== rows ||
      term.status?.state === "working" ||
      term.status?.state === "blocked"
    )
      return null;
    return grokScreen(paint, term);
  } finally {
    clearTimeout(timeout);
    stream.close();
  }
}

type Request = {
  appearance: Appearance;
  remote: boolean;
  current(): boolean;
  inspect(): Promise<ReturnType<typeof grokScreen>>;
  write(command: string, valid: () => boolean): Promise<boolean>;
};

/** One replaceable intent per terminal. Never hold the input queue across
 * a remote read; any intervening input, repaint or handoff voids the check. */
export class GrokThemeSync {
  private pending?: Request;
  private timer?: ReturnType<typeof setTimeout>;
  private lastInput = -Infinity;
  private revision = 0;
  private matched = 0;

  get pendingAppearance() {
    return this.pending?.appearance;
  }

  cancel() {
    clearTimeout(this.timer);
    this.pending = undefined;
  }

  output() {
    this.revision++;
  }

  input(data?: Uint8Array | string) {
    this.lastInput = Date.now();
    this.revision++;
    if (!this.pending || !data) return;
    // Recognize a manual override even across individual key messages.
    const text =
      typeof data === "string" ? data : new TextDecoder().decode(data);
    for (const ch of text) {
      this.matched =
        ch === "/" ? 1 : ch === "/theme"[this.matched] ? this.matched + 1 : 0;
      if (this.matched === 6) {
        this.cancel();
        return;
      }
    }
  }

  request(intent: Request) {
    this.cancel();
    this.pending = intent;
    this.matched = 0;
    let retries = 0;
    const attempt = async () => {
      const valid = () => this.pending === intent && intent.current();
      if (!valid()) return;
      const retry = () => {
        if (!valid()) return;
        if (++retries > 24) return this.cancel();
        this.timer = setTimeout(attempt, Math.min(2000, retries * 200));
      };
      const sinceInput = Date.now() - this.lastInput;
      if (sinceInput < 400) {
        this.timer = setTimeout(attempt, 400 - sinceInput + 10);
        return;
      }
      const before = this.revision;
      const target = await themeName(intent.appearance, intent.remote);
      if (!valid()) return;
      if (!target) return this.cancel();
      if (before !== this.revision) return retry();
      const screen = await intent.inspect().catch(() => null);
      const fresh = () => valid() && before === this.revision;
      if (!fresh() || !screen) return retry();
      if (
        screen.manual ||
        screen.polarity === intent.appearance ||
        screen.polarity === "terminal"
      )
        return this.cancel();
      if (screen.polarity === "unknown" || !screen.ready) return retry();
      // One raw command, including Return. This is not a bracketed paste.
      const sent = await intent
        .write(`/theme ${target}\r`, fresh)
        .catch(() => true);
      if (this.pending === intent) {
        if (sent)
          this.cancel(); // Never replay a write with uncertain delivery.
        else retry();
      }
    };
    this.timer = setTimeout(attempt, 25);
  }
}
