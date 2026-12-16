import { KEY_SHIFT, type TerminalKey } from "../../shared/terminalKey";
import type { TerminalEngine } from "./terminalEngine";

export type EchoLine = {
  row: number;
  col: number;
  cols: number;
  prefix: string;
};

// Only learn on an empty shell-style prompt. The first two characters must
// come back literally from the server before anything speculative is shown.
// No prediction survives a control key, line change, mismatch or idle period.
export class TerminalEcho {
  private base: EchoLine | null = null;
  private pending = "";
  private confirmed = 0;

  get active() {
    return this.base !== null;
  }
  get preview() {
    return this.confirmed >= 2 ? this.pending : "";
  }

  reset() {
    this.base = null;
    this.pending = "";
    this.confirmed = 0;
  }

  observe(line: EchoLine | null) {
    const base = this.base;
    if (!base) return;
    if (!line || line.row !== base.row || line.cols !== base.cols)
      return this.reset();
    const advanced = line.col - base.col;
    if (
      advanced < 0 ||
      advanced > this.pending.length ||
      line.prefix !== base.prefix + this.pending.slice(0, advanced)
    )
      return this.reset();
    this.base = line;
    this.confirmed += advanced;
    this.pending = this.pending.slice(advanced);
  }

  type(line: EchoLine | null, key: TerminalKey) {
    if (key.kind === "release") return;
    if (
      !line ||
      key.key !== "Char" ||
      key.mods & ~KEY_SHIFT ||
      !key.text ||
      !/^[ -~]$/.test(key.text)
    )
      return this.reset();
    this.observe(line);
    if (!this.base) {
      if (
        !/[$#%>❯›] $/u.test(line.prefix) ||
        /password|passphrase|secret|token|\bpin\b/i.test(line.prefix)
      )
        return;
      this.base = line;
    }
    if (
      this.pending.length >= 32 ||
      line.col + this.pending.length + 1 >= line.cols
    )
      return this.reset();
    this.pending += key.text;
  }
}

/** A visual overlay only. It never writes to the VT, clipboard or input queue. */
export function installTerminalEcho(
  term: TerminalEngine,
  enabled: () => boolean,
  signal: AbortSignal,
) {
  const echo = new TerminalEcho();
  let preview: HTMLSpanElement | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reset = () => {
    echo.reset();
    clearTimeout(timer);
    preview?.remove();
    preview = undefined;
  };
  const read = (): EchoLine | null => {
    if (!enabled() || !term.drawing || term.hasSelection()) return null;
    const buffer = term.buffer.active;
    const cursor = term.currentRenderState()?.cursor;
    if (
      !cursor?.visible ||
      buffer.type !== "normal" ||
      buffer.viewportY !== buffer.baseY
    )
      return null;
    const { row, col } = cursor;
    const line = buffer.getLine(buffer.viewportY + row);
    if (!line || line.translateToString(true, col)) return null;
    return {
      row,
      col,
      cols: term.cols,
      prefix: line.translateToString(false, 0, col),
    };
  };
  const paint = (line: EchoLine | null) => {
    if (!line || !echo.active) return reset();
    if (!echo.preview) {
      preview?.remove();
      preview = undefined;
      return;
    }
    const cell = term.cellSize();
    if (!preview) {
      preview = term.element.ownerDocument.createElement("span");
      preview.className = "terminal-echo";
      preview.setAttribute("aria-hidden", "true");
      const { theme, fontSize } = term.options;
      Object.assign(preview.style, {
        left: term.screen.offsetLeft + "px",
        top: term.screen.offsetTop + "px",
        fontSize: fontSize + "px",
        fontFamily: term.cssFontFamily,
        lineHeight: cell.height + "px",
        color: theme.foreground,
        background: theme.background || "var(--terminal-bg)",
      });
      term.element.append(preview);
    }
    preview.style.transform =
      "translate(" +
      line.col * cell.width +
      "px," +
      line.row * cell.height +
      "px)";
    preview.style.width = echo.preview.length * cell.width + "px";
    preview.textContent = echo.preview;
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
