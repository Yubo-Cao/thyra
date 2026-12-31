import { detectPromptBox, screenShowsSelection } from "termglide/agents";
import {
  cellWidth,
  columns,
  echoCommand,
  echoEnabled,
  graphemes,
  PredictiveEchoEngine,
  type EchoCommand,
  type EchoOverlay,
  type EchoSnapshot,
  type TerminalCell,
} from "termglide/echo";
import { parseTerminalColor, stateLine } from "./terminalEngine";
import {
  onPredictiveEchoModeChange,
  predictiveEchoModeNow,
} from "./predictiveEchoPreferences";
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

// Palette entries are already resolved by the VT. Cache the linear-light
// conversion, including the theme's hex values, across successive rows.
const inks = new Map<string, { rgb: number; chroma: number; light: number }>();
function ink(css?: string) {
  if (!css) return;
  const hit = inks.get(css);
  if (hit) return hit;
  const color = parseTerminalColor(
    css.replace(/^rgb\((\d+) (\d+) (\d+)\)$/, "rgb($1,$2,$3)"),
  );
  if (!color) return;
  const { r, g, b } = color;
  const linear = (c: number) =>
    c <= 10 ? c / 3294.6 : ((c / 255 + 0.055) / 1.055) ** 2.4;
  const value = {
    rgb: (r << 16) | (g << 8) | b,
    chroma: Math.max(r, g, b) - Math.min(r, g, b),
    light: 0.05 + 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b),
  };
  if (inks.size >= 512) inks.clear();
  inks.set(css, value);
  return value;
}

function isMutedCell(
  cell: TerminalBufferCell,
  muted: ReturnType<typeof ink>,
  primary: ReturnType<typeof ink>,
  surface: ReturnType<typeof ink>,
): boolean {
  if (cell.isDim()) return true;
  const fg = ink(cell.foreground?.());
  if (!fg || fg.rgb === primary?.rgb || cell.isBold?.()) return false;
  if (fg.rgb === muted?.rgb) return true;
  // Dim grays (including xterm 238..248) and slightly tinted suggestions,
  // not saturated syntax highlighting or a low-contrast default theme.
  if (fg.chroma > 24) return false;
  const bg = ink(cell.background?.()) ?? surface;
  if (bg && primary) {
    const contrast = (l: number) => Math.max(l / bg.light, bg.light / l);
    return contrast(fg.light) < contrast(primary.light) * 0.7;
  }
  return !fg.chroma && (fg.rgb & 255) >= 68 && (fg.rgb & 255) <= 168;
}

export function terminalCells(
  line: TerminalBufferLine,
  muted?: string,
  foreground?: string,
  background?: string,
): TerminalCell[] {
  const cells: TerminalCell[] = [];
  const gray = ink(muted),
    primary = ink(foreground),
    surface = ink(background);
  for (let x = 0; x < line.length; x++) {
    const c = line.getCell(x);
    if (!c) continue;
    cells.push({
      text: c.getChars(),
      width: c.getWidth(),
      inverse: c.isInverse(),
      muted:
        muted === undefined && foreground === undefined
          ? c.isDim()
          : isMutedCell(c, gray, primary, surface),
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
  state: ReturnType<TerminalEngine["currentRenderState"]>,
  cached?: {
    state: ReturnType<TerminalEngine["currentRenderState"]>;
    hint: string;
    value: EchoSnapshot;
  },
): EchoSnapshot | null | undefined {
  const buffer = term.buffer.active;
  const alternateScreen = buffer.type === "alternate";
  if (
    term.hasSelection() ||
    (!alternateScreen && buffer.viewportY < buffer.baseY)
  )
    return null;
  if (!state) return undefined;
  const mouseReporting = term.modes.mouseTrackingMode !== "none";
  if (
    cached?.state === state &&
    cached.hint === hint &&
    cached.value.alternateScreen === alternateScreen &&
    cached.value.mouseReporting === mouseReporting
  )
    return cached.value;
  const { cursor, cols } = state;
  const row = cursor?.row ?? -1;
  const col = cursor?.col ?? -1;
  const current = row >= 0 && row < state.rows ? stateLine(state, row) : null;
  // A visible shell line such as "$ ..." cannot be an input row of any
  // supported frame. Avoid decoding a whole viewport on every VT repaint.
  const scan =
    hint === "agent" ||
    alternateScreen ||
    mouseReporting ||
    !cursor?.visible ||
    /^[\s│❯›→>!#]/u.test(current?.getCell(0)?.getChars() || " ");
  const rows = scan
    ? Array.from({ length: state.rows }, (_, r) =>
        stateLine(state, r).translateToString(true),
      )
    : [];
  let box = scan
    ? detectPromptBox(rows, { cols, cursorRow: row, cursorCol: col })
    : null;
  // A lone › can be a shell prompt or ordinary text in a pager. A rule
  // elsewhere on the screen is not evidence of an editable agent box.
  if (hint === "shell" && (box?.kind === "codex" || box?.kind === "cursor")) {
    const above = rows[box.inputTop - 1] ?? "";
    const below = rows[box.inputBottom + 1] ?? "";
    const edges =
      box.kind === "cursor"
        ? /^ ?▄{8,}$/.test(above) && /^ ?▀{8,}$/.test(below)
        : /^─{8,}$/.test(above) && /^─{8,}$/.test(below);
    const footer = rows.slice(box.inputBottom + 1, box.inputBottom + 5);
    if (
      !edges &&
      !footer.some((r) =>
        /^\s*(?:\? for shortcuts|(?:gpt-|codex\b|gemini\b|grok\b).* · )/i.test(
          r,
        ),
      )
    )
      box = null;
  }
  const kind = box ? "agent" : hint;
  if ((alternateScreen || mouseReporting) && !box) {
    // Hiding the cursor and clearing the prompt is part of some TUI redraws.
    if (cached?.value.box && !cursor?.visible && rows.every((r) => !r))
      return undefined;
    return null;
  }
  if (!box && kind === "agent" && screenShowsSelection(rows)) return null;
  if (!box && !current) return undefined;
  const theme = term.options.theme;
  const cells = (line: TerminalBufferLine) =>
    terminalCells(
      line,
      theme.brightBlack ?? "",
      theme.foreground,
      theme.background,
    );
  const input = box
    ? Array.from({ length: box.inputBottom - box.inputTop + 1 }, (_, i) =>
        cells(stateLine(state, box.inputTop + i)),
      )
    : undefined;
  return {
    row,
    col,
    cols,
    kind,
    box,
    cursorVisible: !!cursor?.visible,
    alternateScreen,
    mouseReporting,
    cells: input?.[row - box!.inputTop] ?? (current ? cells(current) : []),
    height: state.rows,
    lines: input,
  };
}

const MARK_AFTER_MS = 160;

/** Inverse is an SGR attribute, not a swap in the VT's color buffers. */
function cellStyle(cell: TerminalBufferCell, cursor = false) {
  const swap = !cursor && cell.isInverse();
  const fg = swap ? cell.background() : cell.foreground();
  const background = swap ? cell.foreground() : cell.background();
  return {
    color: cell.isDim() ? `color-mix(in srgb, ${fg} 60%, ${background})` : fg,
    background,
    fontWeight: cell.isBold() ? "bold" : "",
    fontStyle: cell.isItalic() ? "italic" : "",
  };
}

/** A row's cells before `cols`, grouped by look, to draw it elsewhere. */
function styledRuns(
  line: TerminalBufferLine,
  cols: number,
  mono: boolean,
  empty: boolean,
) {
  const runs: {
    col: number;
    cols: number;
    text: string;
    look: ReturnType<typeof cellStyle>;
    merge: boolean;
  }[] = [];
  for (let x = 0; x < Math.min(cols, line.length); x++) {
    const cell = line.getCell(x);
    const width = cell?.getWidth();
    if (!cell || !width) continue;
    const text = empty ? " " : cell.getChars() || " ";
    const look = empty
      ? {
          color: "",
          background: cell.background(),
          fontWeight: "",
          fontStyle: "",
        }
      : cellStyle(cell);
    const merge = empty || (mono && width === 1 && /^[ -~]$/.test(text));
    const last = runs.at(-1);
    // Half-block rules are drawn as rectangles, independent of font advance.
    if (
      last &&
      ((merge && last.merge) ||
        ((text === "▀" || text === "▄") && last.text[0] === text)) &&
      last.look.color === look.color &&
      last.look.background === look.background &&
      last.look.fontWeight === look.fontWeight &&
      last.look.fontStyle === look.fontStyle
    ) {
      last.text += text;
      last.cols += width;
    } else runs.push({ col: x, cols: width, text, look, merge });
  }
  return runs;
}

type Style = Partial<CSSStyleDeclaration>;

/** Cache assigned values rather than comparing against normalized CSSOM
 * strings ("rgb(1 2 3)" would compare unequal on every single paint). */
function patch(node: HTMLElement, previous: Style, next: Style) {
  for (const key in previous) if (!(key in next)) node.style[key] = "";
  for (const key in next)
    if (previous[key] !== next[key]) node.style[key] = next[key]!;
  return next;
}

function measureGrid(
  term: TerminalEngine,
  dpr: number,
  cell: ReturnType<TerminalEngine["cellSize"]>,
  fontSize: number,
) {
  const doc = term.element.ownerDocument;
  const host = term.element.getBoundingClientRect?.();
  const rect = term.screen.getBoundingClientRect?.();
  // The engine element and the preview share the same follow-mode transform.
  const layoutWidth = Number.parseFloat(term.screen.style?.width);
  const scale =
    rect?.width && layoutWidth && Math.abs(rect.width - layoutWidth) > 0.5
      ? rect.width / layoutWidth
      : 1;
  const offset = (x: number, origin: number) =>
    (Math.round(x * dpr) / dpr - origin) / scale;
  const font = `${fontSize}px ${term.cssFontFamily}`;
  const context = doc.createElement("canvas").getContext?.("2d");
  let spacing: number | undefined;
  let baseline = cell.height;
  if (context) {
    context.font = font;
    context.fontKerning = "none";
    const { fontBoundingBoxAscent: ascent, fontBoundingBoxDescent: descent } =
      context.measureText("M");
    if (ascent && descent) baseline = (cell.height + ascent - descent) / 2;
    const advance = (s: string) => context.measureText(s.repeat(20)).width / 20;
    const width = advance("0");
    if (
      width &&
      Math.abs(width - cell.width) <= 1 / dpr &&
      Math.abs(advance("i") - width) < 0.01 &&
      Math.abs(advance("W") - width) < 0.01
    )
      spacing = cell.width - width;
  }
  return {
    dpr,
    ratio: scale * dpr,
    baseline,
    cell,
    fontSize,
    family: term.cssFontFamily,
    spacing,
    left: rect && host ? offset(rect.left, host.left) : term.screen.offsetLeft,
    top: rect && host ? offset(rect.top, host.top) : term.screen.offsetTop,
  };
}

/** A detached preview retains its children between bursts. Shrinking a draw
 * detaches only the unused suffix: hidden text must not remain queryable. */
function createPainter(term: TerminalEngine) {
  const doc = term.element.ownerDocument;
  const preview = doc.createElement("div");
  preview.className = "terminal-echo";
  preview.setAttribute("aria-hidden", "true");
  const pool: { span: HTMLSpanElement; style: Style }[] = [];
  let style: Style = {};
  let grid: ReturnType<typeof measureGrid> | undefined;
  let active = false,
    attached = 0,
    marked = false;
  const clear = () => {
    if (!active) return;
    active = false;
    term.setCursorHidden(false);
    preview.remove();
  };
  function draw(diff: EchoOverlay, caret: number | undefined, late: boolean) {
    const cell = term.cellSize();
    const dpr =
      term.deviceGrid?.()?.dpr ||
      doc.defaultView?.devicePixelRatio ||
      globalThis.devicePixelRatio ||
      1;
    const { theme } = term.options;
    const fontSize = Math.max(1, Math.round(term.options.fontSize * dpr)) / dpr;
    const surface = theme.background || "var(--terminal-bg)";
    const family = term.cssFontFamily;
    if (
      !grid ||
      grid.dpr !== dpr ||
      grid.cell.width !== cell.width ||
      grid.cell.height !== cell.height ||
      grid.fontSize !== fontSize ||
      grid.family !== family
    ) {
      grid = measureGrid(term, dpr, cell, fontSize);
      preview.style.setProperty?.(
        "--terminal-echo-pixel",
        1 / grid.ratio + "px",
      );
    }
    const { spacing, left, top, ratio, baseline } = grid;
    const px = (n: number) => n / ratio + "px";
    const X = (n: number) => Math.round(n * cell.width * ratio);
    const Y = (n: number) => Math.round(n * cell.height * ratio);
    const state = term.currentRenderState();
    const real = state?.cursor;
    const { style: cursorStyle = 0, color: packed } = (real ?? {}) as {
      style?: number;
      color?: number;
    };
    const ground =
      diff.ground && state ? stateLine(state, diff.ground.row) : null;
    const blank = ground?.getCell(diff.ground!.col);
    const fg = theme.foreground || blank?.foreground() || "var(--terminal-fg)";
    const bg = blank?.background() || surface;
    style = patch(preview, style, {
      left: left + "px",
      top: top + "px",
      fontSize: fontSize + "px",
      fontFamily: family,
      fontVariantLigatures: term.options.ligatures ? "normal" : "none",
      fontKerning: "none",
      fontWeight: "400",
      lineHeight: cell.height + "px",
      color: fg,
    });
    if (marked !== late) {
      marked = late;
      preview.classList.toggle("is-late", late);
    }
    let used = 0;
    const place = (
      name: string,
      row: number,
      col: number,
      width: number,
      text: string,
      look: Style = {},
    ) => {
      const item = (pool[used] ??= {
        span: doc.createElement("span"),
        style: {},
      });
      const { span } = item;
      const className = "terminal-echo-" + name;
      if (span.className !== className) span.className = className;
      const node = span.firstChild;
      if (node) {
        if (node.nodeValue !== text) node.nodeValue = text;
      } else if (span.textContent !== text) span.textContent = text;
      item.style = patch(span, item.style, {
        transform: `translate(${px(X(col))},${px(Y(row))})`,
        width: px(X(col + width) - X(col)),
        height: px(Y(row + 1) - Y(row)),
        ...look,
      });
      if (++used > attached) {
        preview.append(span);
        attached++;
      }
    };
    const letters = (
      name: string,
      row: number,
      col: number,
      text: string,
      tail?: EchoOverlay["rows"][number]["tail"],
      line?: TerminalBufferLine | null,
      source?: number | null,
    ) => {
      if (spacing !== undefined && !tail && /^[ -~]+$/.test(text)) {
        place(name, row, col, text.length, text, {
          letterSpacing: spacing + "px",
        });
        return;
      }
      let ascii = "";
      let look: Style = {};
      let x = col;
      const flush = () => {
        if (!ascii) return;
        place(name, row, col, ascii.length, ascii, {
          ...look,
          letterSpacing: spacing + "px",
        });
        col += ascii.length;
        ascii = "";
      };
      for (const segment of graphemes(text)) {
        let width = cellWidth(segment);
        if (tail && x >= tail.col && line) {
          const sourceCol = tail.sourceCol + x - tail.col;
          const cell = line.getCell(sourceCol);
          if (cell) {
            width = cell.getWidth() || width;
            const next = cellStyle(
              cell,
              diff.inverse?.col === sourceCol && diff.inverse.row === source,
            );
            if (
              look.color !== next.color ||
              look.background !== next.background ||
              look.fontWeight !== next.fontWeight ||
              look.fontStyle !== next.fontStyle
            ) {
              flush();
              look = next;
            }
          }
        }
        x += width;
        if (spacing !== undefined && width === 1 && /^[ -~]$/.test(segment))
          ascii += segment;
        else {
          flush();
          place(name, row, col, width, segment, look);
          col += width;
        }
      }
      flush();
    };
    const copy = (
      row: number,
      line: TerminalBufferLine,
      cols: number,
      empty = false,
    ) => {
      for (const run of styledRuns(line, cols, spacing !== undefined, empty)) {
        const { color, background } = run.look;
        if (empty) {
          if (background && background !== surface)
            place("row", row, run.col, run.cols, "", { background });
          continue;
        }
        // A font's half blocks do not reliably reach both edges of the cell.
        if (/^(?:▀+|▄+)$/.test(run.text)) {
          const stops =
            run.text[0] === "▀"
              ? `${color} 50%, ${background} 50%`
              : `${background} 50%, ${color} 50%`;
          place("row", row, run.col, run.cols, "", {
            background: `linear-gradient(${stops})`,
          });
        } else
          place("row", row, run.col, run.cols, run.text, {
            ...run.look,
            letterSpacing: run.merge && run.cols > 1 ? spacing + "px" : "",
          });
      }
    };
    let cursorBackground = bg;
    for (const {
      row,
      source,
      col,
      text,
      width,
      eraseCols,
      tail,
      restore,
    } of diff.rows) {
      const line = source !== null && state ? stateLine(state, source) : null;
      if (source !== row) {
        place("row", row, 0, term.cols, "", { background: surface });
        if (source === null && col && ground)
          copy(row, ground, term.cols, true);
        if (line) copy(row, line, col || text ? col : term.cols);
        if (diff.frame && col && ground)
          for (const edge of diff.frame) {
            if (edge < col && line) continue;
            place("row", row, edge, 1, "│", {
              color: ground.getCell(edge)?.foreground(),
              background: bg,
            });
          }
      }
      const cover = Math.max(width, eraseCols);
      // Hiding the canvas caret takes effect on its next draw. On a pure
      // motion the diff may not paint over its previous cell at all.
      if (real?.visible && line && source === row && real.row === row) {
        // restty centers the bar on the boundary *before* its column.
        const uncover = (x: number) => {
          if (x > 0 && line.getCell(x)?.getWidth() === 0) x--;
          if (x >= col && x < col + cover) return;
          const old = line.getCell(x);
          if (old)
            place(
              "row",
              row,
              x,
              old.getWidth(),
              old.getChars(),
              cellStyle(old),
            );
        };
        if (cursorStyle === 1 && real.col) uncover(real.col - 1);
        uncover(real.col);
      }
      if (line && row === diff.cursorRow && diff.cursorGlyph) {
        const x = diff.cursorCol;
        const old =
          tail && x >= tail.col
            ? tail.sourceCol + x - tail.col
            : x < col
              ? x
              : -1;
        const cell = line.getCell(old);
        if (cell)
          cursorBackground = cellStyle(
            cell,
            diff.inverse?.row === source && diff.inverse.col === old,
          ).background;
      }
      if (restore) letters("row", row, restore.col, restore.text);
      if (!cover) continue;
      const background =
        blank?.background() || line?.getCell(col)?.background() || surface;
      place("row", row, col, cover, "", { background });
      letters("text", row, col, text, tail, line, source);
    }
    let before = caret ?? 0;
    let cursorRow = diff.cursorRow,
      cursorCol = diff.cursorCol;
    for (const { row, col, text, width } of diff.composing) {
      place("preedit", row, col, width, "", {
        background: `color-mix(in srgb, currentColor 12%, ${bg})`,
      });
      letters("draft", row, col, text);
      if (before >= 0 && before < text.length) {
        cursorRow = row;
        cursorCol = col + columns(text.slice(0, before));
      }
      before -= text.length;
    }
    // restty cursor style: 0 block, 1 bar, 2 underline. A TUI may instead
    // paint its own inverse cell over a hidden and parked terminal cursor.
    const inverse =
      diff.inverse && state
        ? stateLine(state, diff.inverse.row).getCell(diff.inverse.col)
        : null;
    const shape = caret !== undefined ? 1 : diff.blockCursor ? 0 : cursorStyle;
    const fill = diff.blockCursor
      ? inverse?.foreground() || fg
      : packed
        ? `rgb(${packed & 255} ${(packed >>> 8) & 255} ${(packed >>> 16) & 255})`
        : theme.cursor || fg;
    const bar = shape === 1;
    const thickness = Math.max(1, Math.ceil(fontSize * ratio * 0.05));
    const glyph = diff.cursorGlyph;
    place(
      "cursor",
      cursorRow,
      cursorCol,
      glyph?.width ?? 1,
      shape === 0 ? (glyph?.text ?? "") : "",
      {
        color: diff.blockCursor
          ? inverse?.background() || bg
          : theme.cursorAccent || cursorBackground,
        background: fill,
        boxShadow: "none",
        ...(bar && {
          width: px(thickness),
          left: px(-Math.floor((thickness + 1) / 2)),
        }),
        ...(shape === 2 && {
          height: px(thickness),
          top: px(
            Math.min(
              Y(cursorRow + 1) - Y(cursorRow) - thickness - 1,
              Math.round((baseline + fontSize * 0.08) * ratio),
            ),
          ),
        }),
      },
    );
    while (attached > used) pool[--attached].span.remove();
    if (!active) {
      term.element.append(preview);
      active = true;
      term.setCursorHidden(true);
    }
  }
  return {
    draw,
    clear,
    get active() {
      return active;
    },
    invalidate: () => {
      grid = undefined;
    },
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
  /** An input method's or dictation's text so far, and its caret in it. */
  let composing: { text: string; from: number; caret: number } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduled: number | null = null;
  const painter = createPainter(term);
  let cached: Parameters<typeof snapshot>[3];
  const read = (rtt: number | null) => {
    enabled = echoEnabled(predictiveEchoModeNow(), rtt, enabled);
    // Composing text is this page's own, however quick the link is.
    const hint = (enabled || composing) && mode();
    if (!hint) return null;
    const state = term.currentRenderState();
    const value = snapshot(term, hint, state, cached);
    if (value && value !== cached?.value) cached = { state, hint, value };
    return value;
  };
  let deferred = false;
  const paint = (diff = echo.overlay, drawing = false, handover = false) => {
    if (signal.aborted) return;
    const now = performance.now();
    const mark =
      echo.pendingSince !== null && diff && !composing
        ? echo.pendingSince + MARK_AFTER_MS
        : null;
    const next =
      mark !== null && mark > now
        ? Math.min(echo.deadline!, mark)
        : echo.deadline;
    if (next !== scheduled) {
      clearTimeout(timer);
      scheduled = next;
      if (next !== null)
        timer = setTimeout(
          () => {
            scheduled = null;
            paint(echo.expire(performance.now()));
          },
          Math.ceil(next - now),
        );
    }
    // An ack can confirm the last key after VT parsing but before the GPU
    // presents the frame. Keep both text and cursor until that very draw.
    deferred =
      !drawing && (!!diff || (handover && painter.active)) && term.undrawn;
    if (deferred) return term.requestRender();
    const drafted = diff?.composing[0];
    term.setPreedit(
      drafted ?? (diff ? { row: diff.cursorRow, col: diff.cursorCol } : null),
      !!drafted,
    );
    if (!diff) return painter.clear();
    try {
      painter.draw(
        diff,
        drafted ? composing?.caret : undefined,
        mark !== null && now >= mark,
      );
    } catch (error) {
      // A failed optional overlay must never strand a hidden GPU cursor.
      reset();
      console.error("[term] predictive echo draw failed", error);
    }
  };
  const reset = (seq?: number, boundary?: EchoSnapshot | null) => {
    composing = null;
    cached = undefined;
    paint(echo.reset(performance.now(), seq, boundary));
  };
  /** Nothing was sent, so with nothing on its way the screen is up to date. */
  const hide = () => {
    if (painter.active || echo.deadline !== null || composing || deferred)
      reset();
  };
  const offMode = onPredictiveEchoModeChange((next, previous) => {
    if (next.mode !== previous.mode) hide();
  });
  const reconcile = (drawing = false) => {
    if (echo.deadline !== null || composing) {
      const line = read(medianRoundTrip());
      if (line === null) return reset();
      paint(echo.reconcile(line ?? null, performance.now()), drawing, true);
    } else if (deferred) paint(echo.overlay, drawing, true);
  };
  const render = term.onSyncRender(() => reconcile(true));
  const resize = term.onResize(() => {
    painter.invalidate();
    reset();
  });
  const remeasure = () => {
    painter.invalidate();
    if (echo.deadline !== null || composing) paint();
  };
  const metrics = term.onMetricsChange?.(remeasure);
  const doc = term.element.ownerDocument;
  doc.fonts?.addEventListener("loadingdone", remeasure, { signal });
  if (doc.fonts && term.cssFontFamily)
    void doc.fonts
      .load(`${term.options.fontSize}px ${term.cssFontFamily}`, "0")
      .catch(() => {});
  const observer =
    typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(remeasure)
      : null;
  observer?.observe(term.screen);
  const scroll = term.onScroll(() => reconcile());
  const selection = term.onSelectionChange(() => {
    if (term.hasSelection()) hide();
  });
  term.textarea.addEventListener("blur", hide, { signal });
  doc.defaultView?.addEventListener?.("blur", hide, { signal });
  const compose = (text: string) => {
    const line = composing && read(medianRoundTrip());
    if (composing && line === null) return reset();
    paint(echo.compose(text, line || null, performance.now()));
  };
  const { textarea } = term;
  textarea.addEventListener(
    "compositionstart",
    () => {
      const from = Math.min(textarea.selectionStart, textarea.selectionEnd);
      composing = { text: "", from, caret: 0 };
    },
    { signal },
  );
  textarea.addEventListener(
    "compositionupdate",
    ({ data }) => {
      if (!composing) return;
      composing = { ...composing, text: data, caret: data.length };
      compose(data);
    },
    { signal },
  );
  // The caret inside the text is known once the input has changed.
  textarea.addEventListener(
    "input",
    () => {
      if (!composing) return;
      const caret = textarea.selectionStart - composing.from;
      if (caret === composing.caret || caret < 0) return;
      composing.caret = caret;
      paint();
    },
    { signal },
  );
  textarea.addEventListener(
    "compositionend",
    () => {
      composing = null;
      compose("");
    },
    { signal },
  );
  signal.addEventListener(
    "abort",
    () => {
      render.dispose();
      offMode();
      resize.dispose();
      metrics?.dispose();
      observer?.disconnect();
      scroll.dispose();
      selection.dispose();
      clearTimeout(timer);
      echo.reset();
      term.setPreedit(null, false);
      painter.clear();
    },
    { once: true },
  );
  const edit = (text: string, seq?: number, command?: EchoCommand) => {
    const rtt = medianRoundTrip();
    const line = read(rtt);
    if (
      line === null ||
      text === "\r" ||
      text === "\t" ||
      (text === "\n" && line?.kind === "shell")
    )
      return reset(seq, line);
    const now = performance.now();
    if (composing && text) echo.compose("", null, now);
    paint(
      command
        ? echo.command(command, line ?? null, now, rtt ?? 0, seq)
        : echo.insert(text, line ?? null, now, rtt ?? 0, seq),
    );
  };
  // `seq` is the input's number (queueTerminalInput).
  return {
    reset,
    hide,
    data(text: string, seq?: number) {
      // A focus report changes no text.
      if (text === "\x1b[I" || text === "\x1b[O") return;
      const command = echoCommand(text);
      if (command) edit("", seq, command);
      else if (text === "\x1b\r") edit("\n", seq);
      else if (!text.startsWith("\x1b")) edit(text, seq);
      else reset(seq);
    },
    key(key: TerminalKey, seq?: number) {
      if (key.kind === "release") return;
      if (!key.mods && /^(Left|Right|Home|End|Delete|Backspace)$/.test(key.key))
        edit("", seq, key.key.toLowerCase() as EchoCommand);
      else if (!key.mods && (key.key === "Enter" || key.key === "Tab"))
        edit(key.key === "Tab" ? "\t" : "\r", seq);
      else if (key.key === "Backspace" && key.mods === KEY_ALT)
        edit("", seq, "word");
      else if (
        key.key === "Char" &&
        key.mods === KEY_CTRL &&
        key.char &&
        /^[aekuw]$/i.test(key.char)
      )
        edit(
          "",
          seq,
          echoCommand(String.fromCharCode(key.char.charCodeAt(0) & 31)),
        );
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
