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
import { KEY_SHIFT, type TerminalKey } from "../../shared/terminalKey";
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
  return {
    row,
    col,
    cols,
    kind,
    box,
    cursorVisible: !!cursor?.visible,
    alternateScreen,
    mouseReporting: term.modes.mouseTrackingMode !== "none",
    cells: terminalCells(
      lines[row],
      normalizeHexRgb(theme.brightBlack),
      normalizeHexRgb(theme.foreground),
    ),
  };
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
  let preview: HTMLSpanElement | undefined;
  const read = (rtt: number | null) => {
    enabled = echoEnabled(predictiveEchoModeNow(), rtt, enabled);
    const hint = enabled && mode();
    return hint ? snapshot(term, hint) : null;
  };
  const paint = () => {
    clearTimeout(timer);
    if (echo.deadline !== null)
      timer = setTimeout(
        () => {
          echo.expire(performance.now());
          paint();
        },
        Math.ceil(echo.deadline - performance.now()),
      );
    const diff = echo.overlay;
    if (!diff) {
      preview?.remove();
      preview = undefined;
      return;
    }
    const cell = term.cellSize();
    const doc = term.element.ownerDocument;
    const { theme, fontSize } = term.options;
    if (!preview) {
      preview = doc.createElement("span");
      preview.className = "terminal-echo";
      preview.setAttribute("aria-hidden", "true");
      const text = doc.createElement("span");
      text.className = "terminal-echo-text";
      const block = doc.createElement("span");
      block.className = "terminal-echo-block";
      preview.append(text, block);
      term.element.append(preview);
    }
    const text = preview.firstElementChild as HTMLElement;
    const block = preview.lastElementChild as HTMLElement;
    const buffer = term.buffer.active;
    const bg = buffer
      .getLine(buffer.viewportY + diff.row)
      ?.getCell(diff.col)
      ?.background();
    Object.assign(preview.style, {
      left: term.screen.offsetLeft + "px",
      top: term.screen.offsetTop + "px",
      fontSize: fontSize + "px",
      fontFamily: term.cssFontFamily,
      lineHeight: cell.height + "px",
      height: cell.height + "px",
      color: theme.foreground,
      background:
        (diff.blockCursor ? null : bg) ||
        theme.background ||
        "var(--terminal-bg)",
      transform: `translate(${diff.col * cell.width}px,${diff.row * cell.height}px)`,
      width:
        (Math.max(diff.width, diff.eraseCols) + Number(diff.blockCursor)) *
          cell.width +
        "px",
    });
    text.textContent = diff.text;
    text.style.width = diff.width * cell.width + "px";
    text.style.borderRightWidth = diff.blockCursor ? "0" : "";
    block.hidden = !diff.blockCursor;
    block.style.left = (diff.cursorCol - diff.col) * cell.width + "px";
    block.style.width = cell.width + "px";
  };
  const reset = (seq?: number) => {
    echo.reset(performance.now(), seq);
    paint();
  };
  const reconcile = () => {
    if (echo.deadline === null) return;
    const line = read(medianRoundTrip());
    if (line === null) return reset();
    echo.reconcile(line ?? null, performance.now());
    paint();
  };
  const render = term.onSyncRender(reconcile);
  const resize = term.onResize(() => reset());
  const scroll = term.onScroll(reconcile);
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
      else if (!text.startsWith("\x1b")) edit(text, seq);
      else reset(seq);
    },
    key(key: TerminalKey, seq?: number) {
      if (key.kind === "release") return;
      if (key.key === "Backspace" && !key.mods) edit(null, seq);
      else if (key.key === "Char" && !(key.mods & ~KEY_SHIFT) && key.text)
        edit(key.text, seq);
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
