import { detectPromptBox, screenShowsSelection } from "termglide/agents";
import {
  echoEnabled,
  PredictiveEchoEngine,
  type EchoSnapshot,
  type TerminalCell,
} from "termglide/echo";
import { stateLine } from "./terminalEngine";
import { predictiveEchoModeNow } from "./predictiveEchoPreferences";
import { medianRoundTrip } from "./latencyAuto";
import {
  KEY_ALT,
  KEY_CTRL,
  KEY_SHIFT,
  type TerminalKey,
} from "../../shared/terminalKey";
import type {
  TerminalBufferCell,
  TerminalBufferLine,
  TerminalEngine,
} from "./terminalEngine";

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

export function terminalCells(
  line: TerminalBufferLine,
  muted?: string,
  foreground?: string,
): TerminalCell[] {
  const cells: TerminalCell[] = [];
  for (let x = 0; x < line.length; x++) {
    const c = line.getCell(x);
    if (!c) continue;
    cells.push({
      text: c.getChars(),
      width: c.getWidth(),
      inverse: c.isInverse(),
      muted:
        muted === undefined ? c.isDim() : isMutedCell(c, muted, foreground),
    });
  }
  return cells;
}

/**
 * The prompt line, null where nothing may be predicted (a menu, a selection,
 * scrollback), or undefined while a half-drawn screen has no cursor to read.
 */
function snapshot(
  term: TerminalEngine,
  hint: "agent" | "shell",
): EchoSnapshot | null | undefined {
  const state = term.currentRenderState();
  const buffer = term.buffer.active;
  const alternateScreen = buffer.type === "alternate";
  if (!state) return undefined;
  if (
    term.hasSelection() ||
    (!alternateScreen && buffer.viewportY < buffer.baseY)
  )
    return null;
  const { cursor, cols } = state;
  const lines = Array.from({ length: state.rows }, (_, r) =>
    stateLine(state, r),
  );
  const rows = lines.map((line) => line.translateToString(true));
  let row = cursor?.row ?? -1,
    col = cursor?.col ?? -1;
  const box = detectPromptBox(rows, { cols, cursorRow: row, cursorCol: col });
  const kind = box ? "agent" : hint;
  if (!box && kind === "agent" && screenShowsSelection(rows)) return null;
  // The VT cursor may be parked elsewhere while the program paints its own.
  if (!cursor?.visible && box) {
    let block = null;
    for (let y = box.inputTop; y <= box.inputBottom; y++) {
      for (let x = box.inputLeft; x < box.inputRight; x++) {
        const cell = lines[y].getCell(x);
        if (!cell?.isInverse() || !cell.getWidth()) continue;
        if (block) return undefined;
        block = { row: y, col: x };
      }
    }
    if (!block) return undefined;
    ({ row, col } = block);
  }
  if (!lines[row]) return undefined;
  const theme = term.options.theme;
  const cells = (y: number) =>
    terminalCells(
      lines[y],
      normalizeHexRgb(theme.brightBlack),
      normalizeHexRgb(theme.foreground),
    );
  return {
    row,
    col,
    cols,
    kind,
    box,
    cursorVisible: !!cursor?.visible,
    alternateScreen,
    mouseReporting: term.modes.mouseTrackingMode !== "none",
    cells: cells(row),
    height: state.rows,
    ...(box
      ? {
          lines: Array.from(
            { length: box.inputBottom - box.inputTop + 1 },
            (_, i) => cells(box.inputTop + i),
          ),
        }
      : {}),
  };
}

/** A row's cells before `cols`, grouped by look, to draw it elsewhere. */
function styledRuns(line: TerminalBufferLine, cols: number) {
  const runs: {
    col: number;
    cols: number;
    text: string;
    color: string;
    background: string;
    bold: boolean;
    dim: boolean;
  }[] = [];
  for (let x = 0; x < Math.min(cols, line.length); x++) {
    const cell = line.getCell(x);
    const width = cell?.getWidth();
    if (!cell || !width) continue;
    const look = {
      color: cell.foreground(),
      background: cell.background(),
      bold: cell.isBold(),
      dim: cell.isDim(),
    };
    const last = runs.at(-1);
    // A wide glyph gets its own run: fonts rarely make it exactly two cells.
    if (
      last &&
      width === 1 &&
      last.cols === last.text.length &&
      last.color === look.color &&
      last.background === look.background &&
      last.bold === look.bold &&
      last.dim === look.dim
    ) {
      last.text += cell.getChars() || " ";
      last.cols++;
    } else
      runs.push({ col: x, cols: width, text: cell.getChars() || " ", ...look });
  }
  return runs;
}

/** A visual overlay only. It never writes to the VT, clipboard or input queue. */
export function installTerminalEcho(
  term: TerminalEngine,
  mode: () => "agent" | "shell" | null,
  signal: AbortSignal,
) {
  const echo = new PredictiveEchoEngine();
  let enabled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let preview: HTMLElement | undefined;
  const read = (rtt: number | null) => {
    enabled = echoEnabled(predictiveEchoModeNow(), rtt, enabled);
    const hint = enabled && mode();
    return hint ? snapshot(term, hint) : null;
  };
  let late = false;
  const paint = (drawing = false) => {
    clearTimeout(timer);
    if (echo.deadline !== null)
      timer = setTimeout(
        () => {
          echo.expire(performance.now());
          paint();
        },
        Math.ceil(echo.deadline - performance.now()),
      );
    // A screen parsed but not drawn yet: change together with the canvas.
    late = !drawing && term.undrawn;
    if (late) return term.requestRender();
    const diff = echo.overlay;
    if (!diff) {
      preview?.remove();
      preview = undefined;
      return;
    }
    const cell = term.cellSize();
    const doc = term.element.ownerDocument;
    const { theme, fontSize } = term.options;
    const surface = theme.background || "var(--terminal-bg)";
    if (!preview) {
      preview = doc.createElement("div");
      preview.className = "terminal-echo";
      preview.setAttribute("aria-hidden", "true");
      term.element.append(preview);
    }
    Object.assign(preview.style, {
      left: term.screen.offsetLeft + "px",
      top: term.screen.offsetTop + "px",
      fontSize: fontSize + "px",
      fontFamily: term.cssFontFamily,
      lineHeight: cell.height + "px",
      color: theme.foreground,
    });
    const place = (
      className: string,
      row: number,
      col: number,
      cols: number,
      text: string,
      style: Partial<CSSStyleDeclaration> = {},
    ) => {
      const span = doc.createElement("span");
      span.className = className;
      span.textContent = text;
      Object.assign(span.style, {
        transform: `translate(${col * cell.width}px,${row * cell.height}px)`,
        width: cols * cell.width + "px",
        height: cell.height + "px",
        ...style,
      });
      return span;
    };
    const state = term.currentRenderState();
    const spans: HTMLSpanElement[] = [];
    for (const { row, source, col, text, width, eraseCols } of diff.rows) {
      if (source !== row) {
        spans.push(
          place("terminal-echo-row", row, 0, term.cols, "", {
            background: surface,
          }),
        );
        if (source !== null && state)
          for (const run of styledRuns(
            stateLine(state, source),
            col || text ? col : term.cols,
          ))
            spans.push(
              place("terminal-echo-row", row, run.col, run.cols, run.text, {
                color: run.color,
                background: run.background,
                fontWeight: run.bold ? "bold" : "",
                opacity: run.dim ? "0.6" : "",
              }),
            );
      }
      const cols = Math.max(width, eraseCols);
      if (!cols) continue;
      const bg = diff.blockCursor
        ? null
        : state && stateLine(state, row).getCell(col)?.background();
      spans.push(
        place("terminal-echo-row", row, col, cols, "", {
          background: bg || surface,
        }),
        place("terminal-echo-text", row, col, width, text),
      );
    }
    spans.push(
      place(
        "terminal-echo-cursor",
        diff.cursorRow,
        diff.cursorCol,
        diff.blockCursor ? 1 : 0,
        "",
      ),
    );
    preview.replaceChildren(...spans);
  };
  const reset = (seq?: number) => {
    echo.reset(performance.now(), seq);
    paint();
  };
  const reconcile = (drawing = false) => {
    if (echo.deadline !== null) {
      const line = read(medianRoundTrip());
      if (line === null) echo.reset(performance.now());
      else echo.reconcile(line ?? null, performance.now());
    } else if (!late) return;
    paint(drawing);
  };
  const render = term.onSyncRender(() => reconcile(true));
  const resize = term.onResize(() => reset());
  const scroll = term.onScroll(() => reconcile());
  const selection = term.onSelectionChange(() => {
    if (term.hasSelection()) reset();
  });
  term.textarea.addEventListener("blur", () => reset(), { signal });
  signal.addEventListener(
    "abort",
    () => {
      reset();
      render.dispose();
      resize.dispose();
      scroll.dispose();
      selection.dispose();
    },
    { once: true },
  );
  const edit = (text: string | null, seq?: number) => {
    const rtt = medianRoundTrip();
    const line = read(rtt);
    if (line === null) return reset(seq);
    const now = performance.now();
    if (text === null) echo.backspace(line ?? null, now, rtt ?? 0, seq);
    else echo.insert(text, line ?? null, now, rtt ?? 0, seq);
    paint();
  };
  // `seq` is the input's number (queueTerminalInput).
  return {
    reset,
    data(text: string, seq?: number) {
      if (text === "\x7f") edit(null, seq);
      else if (text === "\n" || text === "\x1b\r") edit("\n", seq);
      else if (!text.startsWith("\x1b")) edit(text, seq);
      else reset(seq);
    },
    key(key: TerminalKey, seq?: number) {
      if (key.kind === "release") return;
      if (key.key === "Backspace" && !key.mods) edit(null, seq);
      else if (key.key === "Char" && !(key.mods & ~KEY_SHIFT) && key.text)
        edit(key.text, seq);
      // The keys that break a line in an agent's prompt, and nowhere else.
      else if (
        (key.key === "Enter" &&
          (key.mods === KEY_SHIFT || key.mods === KEY_ALT)) ||
        (key.key === "Char" && key.char === "j" && key.mods === KEY_CTRL)
      )
        edit("\n", seq);
      else reset(seq);
    },
    /** The screen shown now reflects the input up to `seq`. */
    ack(seq: number) {
      echo.ack(seq, performance.now());
      reconcile();
    },
  };
}

/**
 * An acknowledgement is about the frames sent before it, which may still wait
 * to be drawn: passes it on once the newest of them is on screen.
 */
export function createEchoAcks(ack: (seq: number) => void) {
  const order = new WeakMap<object, number>();
  let newest = 0;
  let shown = 0;
  let waiting: { seq: number; after: number }[] = [];
  const settle = () => {
    const ready = waiting.filter(({ after }) => after <= shown);
    if (!ready.length) return;
    waiting = waiting.filter(({ after }) => after > shown);
    ack(Math.max(...ready.map(({ seq }) => seq)));
  };
  return {
    receiving() {
      newest++;
    },
    received(frame: object | null) {
      if (frame) order.set(frame, newest);
    },
    presented(frame: object) {
      // Shown while it is being received: it is the newest.
      shown = Math.max(shown, order.get(frame) ?? newest);
      settle();
    },
    add(seq: number) {
      waiting.push({ seq, after: newest });
      settle();
    },
  };
}
