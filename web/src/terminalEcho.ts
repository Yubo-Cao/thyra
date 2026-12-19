import { KEY_SHIFT, type TerminalKey } from "../../shared/terminalKey";
import type {
  TerminalBufferCell,
  TerminalBufferLine,
  TerminalEngine,
} from "./terminalEngine";

export type EchoLine = {
  row: number;
  col: number;
  cols: number;
  prefix: string;
  agent?: boolean;
};

export type EchoDiff = {
  col: number;
  text: string;
  eraseCols: number;
};

type EchoOp = { type: "char"; ch: string } | { type: "bs" };

const SECRET_PROMPT_RE = /password|passphrase|secret|token|\bpin\b/i;
const CHOICE_PROMPT_RE = /^\s*[›❯] \d+\.\s/u;
const AGENT_PROMPT_RE = /^\s*[›❯] /u;
const SHELL_PROMPT_RE =
  /(?:^|\S)[$#%>❯›] |(?:^|\s)[❯›] |^(?=[^\n]*[~/@:])(?:[\w.~/@:()[\]*+-]+\s+){1,5}[$#%] /u;
const MAX_PENDING_OPS = 64;
const RIGHT_PROMPT_GAP = 3;
const FALLBACK_AUTOSUGGEST_FGS = new Set([
  "rgb(85 85 85)",
  "rgb(102 102 102)",
  "rgb(128 128 128)",
]);

function normalizeHexRgb(hex: string | undefined): string {
  if (!hex) return "";
  const trimmed = hex.trim();
  const match = /^#([0-9a-fA-F]{6})$/.exec(trimmed);
  if (!match) return trimmed;
  const value = match[1]!;
  return `rgb(${Number.parseInt(value.slice(0, 2), 16)} ${Number.parseInt(value.slice(2, 4), 16)} ${Number.parseInt(value.slice(4, 6), 16)})`;
}

function isMutedCell(
  cell: TerminalBufferCell,
  mutedForeground?: string,
  defaultForeground?: string,
): boolean {
  if (cell.isDim()) return true;
  const fg = cell.foreground?.();
  if (!fg || fg === defaultForeground) return false;
  if (mutedForeground && fg === mutedForeground) return true;
  return FALLBACK_AUTOSUGGEST_FGS.has(fg);
}

/**
 * Returns true when everything to the right of `col` is blank, a muted
 * autosuggestion/placeholder (e.g. `fish` `brblack` or SGR dim), or a
 * right-aligned prompt (`RPROMPT` separated by >= 3 blank cells).
 * Returns false whenever real non-muted user text sits at or right after `col`
 * so mid-line editing is never painted over.
 */
function tailAllowsEcho(
  line: TerminalBufferLine,
  col: number,
  mutedForeground?: string,
  defaultForeground?: string,
): boolean {
  if (!line.translateToString(true, col)) return true;
  let blankRun = 0;
  for (let i = col; i < line.length; i++) {
    const cell = line.getCell(i);
    const ch = cell?.getChars() ?? "";
    if (!ch.trim()) {
      blankRun++;
      if (blankRun >= RIGHT_PROMPT_GAP) return true;
      continue;
    }
    blankRun = 0;
    if (!cell) return false;
    if (isMutedCell(cell, mutedForeground, defaultForeground)) continue;
    if (i === col && cell.isInverse()) {
      const next = line.getCell(i + 1);
      if (next && isMutedCell(next, mutedForeground, defaultForeground)) {
        continue;
      }
    }
    return false;
  }
  return true;
}

function agentPromptFloor(prefix: string): number | null {
  if (SECRET_PROMPT_RE.test(prefix) || CHOICE_PROMPT_RE.test(prefix))
    return null;
  const match = AGENT_PROMPT_RE.exec(prefix);
  return match ? match[0].length : null;
}

function shellPromptFloor(prefix: string): number | null {
  if (SECRET_PROMPT_RE.test(prefix) || CHOICE_PROMPT_RE.test(prefix))
    return null;
  const match = SHELL_PROMPT_RE.exec(prefix);
  return match ? match.index + match[0].length : null;
}

function applyOps(
  startPrefix: string,
  ops: readonly EchoOp[],
  floor: number,
): string {
  let out = startPrefix;
  for (const op of ops) {
    if (op.type === "char") {
      out += op.ch;
    } else if (out.length > floor) {
      out = out.slice(0, -1);
    }
  }
  return out;
}

// Codex, Claude, and other TUI agents can show a dim/muted placeholder or a
// right-aligned status hint on the prompt row. Never paint over real input.
export function agentEchoPrefix(
  line: TerminalBufferLine,
  col: number,
  mutedForeground?: string,
  defaultForeground?: string,
) {
  const prefix = line.translateToString(false, 0, col);
  if (!AGENT_PROMPT_RE.test(prefix) || CHOICE_PROMPT_RE.test(prefix))
    return null;
  if (!tailAllowsEcho(line, col, mutedForeground, defaultForeground))
    return null;
  return prefix;
}

// Shells such as fish/zsh with Starship can show muted (`brblack`/dim)
// autosuggestions immediately after the cursor and/or a right-aligned prompt
// (`RPROMPT` like `04:33`). Never paint over real mid-line text.
export function shellEchoPrefix(
  line: TerminalBufferLine,
  col: number,
  mutedForeground?: string,
  defaultForeground?: string,
) {
  const prefix = line.translateToString(false, 0, col);
  if (shellPromptFloor(prefix) === null) return null;
  if (!tailAllowsEcho(line, col, mutedForeground, defaultForeground))
    return null;
  return prefix;
}

// Predict printable ASCII and plain Backspace immediately on recognized,
// non-secret prompts. Server frames reconcile against the in-flight edit
// queue; any mismatch, control key, wrap, or idle timeout clears the overlay.
export class TerminalEcho {
  private base: EchoLine | null = null;
  private floor = 0;
  private ops: EchoOp[] = [];

  get active() {
    return this.base !== null;
  }

  get diff(): EchoDiff | null {
    const base = this.base;
    if (!base || this.ops.length === 0) return null;
    const predicted = applyOps(base.prefix, this.ops, this.floor);
    if (predicted === base.prefix) return null;
    let common = 0;
    const limit = Math.min(base.prefix.length, predicted.length);
    while (
      common < limit &&
      base.prefix.charCodeAt(common) === predicted.charCodeAt(common)
    ) {
      common++;
    }
    return {
      col: common,
      text: predicted.slice(common),
      eraseCols: Math.max(0, base.col - common),
    };
  }

  get preview() {
    return this.diff?.text ?? "";
  }

  reset() {
    this.base = null;
    this.floor = 0;
    this.ops = [];
  }

  observe(line: EchoLine | null) {
    const base = this.base;
    if (!base) return;
    if (
      !line ||
      line.row !== base.row ||
      line.cols !== base.cols ||
      line.agent !== base.agent ||
      line.col !== line.prefix.length
    )
      return this.reset();

    let current = base.prefix;
    for (let k = 0; k <= this.ops.length; k++) {
      if (current === line.prefix) {
        this.base = line;
        this.ops = this.ops.slice(k);
        return;
      }
      const op = this.ops[k];
      if (!op) break;
      if (op.type === "char") {
        current += op.ch;
      } else if (current.length > this.floor) {
        current = current.slice(0, -1);
      }
    }
    this.reset();
  }

  type(line: EchoLine | null, key: TerminalKey) {
    if (key.kind === "release") return;
    const isChar =
      key.key === "Char" &&
      !(key.mods & ~KEY_SHIFT) &&
      Boolean(key.text) &&
      /^[ -~]$/.test(key.text ?? "");
    const isBackspace = key.key === "Backspace" && key.mods === 0;
    if (!line || (!isChar && !isBackspace)) return this.reset();

    this.observe(line);
    if (!this.base) {
      const floor = line.agent
        ? agentPromptFloor(line.prefix)
        : shellPromptFloor(line.prefix);
      if (floor === null) return;
      if (
        isBackspace &&
        (line.prefix.length <= floor ||
          (line.agent && line.prefix.endsWith("]")))
      )
        return;
      this.base = line;
      this.floor = floor;
      this.ops = [];
    }

    if (this.ops.length >= MAX_PENDING_OPS) return this.reset();
    const predicted = applyOps(this.base.prefix, this.ops, this.floor);
    if (isChar) {
      if (predicted.length + 1 >= line.cols) return this.reset();
      this.ops.push({ type: "char", ch: key.text! });
      return;
    }

    if (predicted.length <= this.floor) return this.reset();
    if (line.agent && predicted.endsWith("]")) return this.reset();
    this.ops.push({ type: "bs" });
  }
}

/** A visual overlay only. It never writes to the VT, clipboard or input queue. */
export function installTerminalEcho(
  term: TerminalEngine,
  mode: () => "agent" | "shell" | null,
  signal: AbortSignal,
) {
  const echo = new TerminalEcho();
  let preview: HTMLSpanElement | undefined;
  let previewText: HTMLSpanElement | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clearOverlay = () => {
    preview?.remove();
    preview = undefined;
    previewText = undefined;
  };
  const reset = () => {
    echo.reset();
    clearTimeout(timer);
    clearOverlay();
  };
  const read = (): EchoLine | null => {
    const source = mode();
    if (!source || !term.drawing || term.hasSelection()) return null;
    const buffer = term.buffer.active;
    const cursor = term.currentRenderState()?.cursor;
    if (
      !cursor?.visible ||
      (source === "shell" && buffer.type !== "normal") ||
      buffer.viewportY !== buffer.baseY
    )
      return null;
    const { row, col } = cursor;
    const line = buffer.getLine(buffer.viewportY + row);
    if (!line) return null;
    const mutedFg = normalizeHexRgb(term.options.theme.brightBlack);
    const defaultFg = normalizeHexRgb(term.options.theme.foreground);
    if (source === "agent") {
      const prefix = agentEchoPrefix(line, col, mutedFg, defaultFg);
      return prefix === null
        ? null
        : { row, col, cols: term.cols, prefix, agent: true };
    }
    const prefix = shellEchoPrefix(line, col, mutedFg, defaultFg);
    return prefix === null ? null : { row, col, cols: term.cols, prefix };
  };
  const paint = (line: EchoLine | null) => {
    if (!line || !echo.active) return reset();
    const diff = echo.diff;
    if (!diff) {
      clearOverlay();
      return;
    }
    const cell = term.cellSize();
    const doc = term.element.ownerDocument;
    if (!preview || !previewText) {
      preview = doc.createElement("span");
      preview.className = "terminal-echo";
      preview.setAttribute("aria-hidden", "true");
      previewText = doc.createElement("span");
      previewText.className = "terminal-echo-text";
      preview.append(previewText);
      const { theme, fontSize } = term.options;
      Object.assign(preview.style, {
        left: term.screen.offsetLeft + "px",
        top: term.screen.offsetTop + "px",
        fontSize: fontSize + "px",
        fontFamily: term.cssFontFamily,
        lineHeight: cell.height + "px",
        height: cell.height + "px",
        color: theme.foreground,
      });
      term.element.append(preview);
    }
    const bg =
      term.buffer.active
        .getLine(term.buffer.active.viewportY + line.row)
        ?.getCell(diff.col)
        ?.background() ||
      term.options.theme.background ||
      "var(--terminal-bg)";
    preview.style.background = bg;
    preview.style.transform =
      "translate(" +
      diff.col * cell.width +
      "px," +
      line.row * cell.height +
      "px)";
    const displayCols = Math.max(diff.text.length, diff.eraseCols);
    preview.style.width = displayCols * cell.width + "px";
    previewText.textContent = diff.text;
  };
  const render = term.onSyncRender(() => {
    if (!echo.active) return;
    const line = read();
    echo.observe(line);
    paint(line);
  });
  const resize = term.onResize(reset);
  const scroll = term.onScroll(reset);
  term.textarea.addEventListener("blur", reset, { signal });
  term.textarea.addEventListener("compositionstart", reset, { signal });
  signal.addEventListener(
    "abort",
    () => {
      reset();
      render.dispose();
      resize.dispose();
      scroll.dispose();
    },
    { once: true },
  );
  return {
    reset,
    key(key: TerminalKey) {
      if (key.kind === "release") return;
      const line = read();
      echo.type(line, key);
      paint(line);
      if (echo.active) {
        clearTimeout(timer);
        timer = setTimeout(reset, 1600);
      }
    },
  };
}
