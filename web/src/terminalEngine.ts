import type { PtyTransport } from "restty";
import type { ResttyRuntime } from "restty/internal/runtime";
import { TERMINAL_FONT_FAMILY, TERMINAL_FONT_OPTIONS } from "./appearance";
import { PASSWORD_MANAGER_IGNORE } from "./passwordManagerIgnore";
import { TerminalLinkHover } from "./terminalLinkHover";
import type { CachedRow } from "./terminalScrollOverscan";
import { afterStartup, holdStartup } from "./startupGate";
import { redirectScreenFocus } from "./terminalFocus";
import {
  addTerminalFontFaces,
  addTerminalFontStylesheets,
  FONT_RETRY_MS,
  sortTerminalFontChunks,
  type TerminalFontChunk,
  type TerminalFontData,
  terminalFontChunksFor,
  terminalCoreCoversCodePoint,
  terminalCoreFontManifest,
  terminalFontData,
  terminalFontManifest,
} from "./terminalFonts";

/**
 * Thyra's terminal surface: restty (libghostty-vt in WASM, drawn with WebGPU
 * or WebGL2) behind the small xterm-shaped API the views use. It renders,
 * selects and encodes input for the stream it is given; with a herdr-core
 * stream it also keeps the main screen's scrollback, which every full paint
 * seeds again.
 *
 * restty loads lazily. Until it renders, the latest screen shows as plain text
 * so live output appears before the engine (about 0.5 MiB) has arrived.
 */

export type TerminalTheme = {
  background?: string;
  foreground?: string;
  cursor?: string;
  cursorAccent?: string;
  selectionBackground?: string;
  selectionForeground?: string;
  black?: string;
  red?: string;
  green?: string;
  yellow?: string;
  blue?: string;
  magenta?: string;
  cyan?: string;
  white?: string;
  brightBlack?: string;
  brightRed?: string;
  brightGreen?: string;
  brightYellow?: string;
  brightBlue?: string;
  brightMagenta?: string;
  brightCyan?: string;
  brightWhite?: string;
};

export type TerminalEngineOptions = {
  fontSize: number;
  lineHeight: number;
  /** A self-hosted font preset (appearance.ts); "" for the bundled font. */
  fontPreset: string;
  theme: TerminalTheme;
  disableStdin: boolean;
  /** Lines kept above the screen; 0 where the bridge owns the history. */
  scrollback: number;
  /** Joins coding ligatures (`->`, `===`, runs of `-`) across cells. */
  ligatures: boolean;
};

type Cell = { row: number; col: number };
export type RenderState = {
  rows: number;
  cols: number;
  codepoints: Uint32Array | null;
  wide: Uint8Array | null;
  styleFlags: Uint16Array | null;
  fgBytes: Uint8Array | null;
  bgBytes: Uint8Array | null;
  contentTags?: Uint8Array | null;
  ulBytes?: Uint8Array | null;
  ulStyle?: Uint8Array | null;
  graphemeOffset: Uint32Array | null;
  graphemeLen: Uint32Array | null;
  graphemeBuffer: Uint32Array | null;
  cursor: { row: number; col: number; visible: number } | null;
};
/** The engine internals Thyra's restty patch exposes (patches/restty@*.patch). */
type ResttyHost = {
  grid(): {
    cols: number;
    rows: number;
    cellW: number;
    cellH: number;
    dpr: number;
  };
  renderState(temporary?: boolean): RenderState | null;
  selection(): { anchor: Cell; focus: Cell; dragging: boolean } | null;
  select(anchor: Cell, focus: Cell): void;
  clearSelection(): void;
  selectionText(): string;
  linkUri(row: number, col: number): string;
  setLinkHandler(handler: (uri: string, event: PointerEvent) => void): void;
  onBeforeRender(listener: (now: number) => void): () => void;
  onRender(listener: (state: RenderState) => void): () => void;
  setScroll(
    y: number,
    top?: number,
    end?: number,
    rows?: readonly CachedRow[],
    skip?: number,
  ): void;
  setCursorHidden(hidden: boolean): void;
  scrollbar(): { total: number; offset: number; len: number } | null;
  scrollViewport(delta: number): void;
  positionToCell(event: { clientX: number; clientY: number }): Cell;
  requestFrame(): void;
  requestRender(): void;
  setPreedit(anchor: Cell | null, drawn: boolean): void;
  mouseActive(): boolean;
  sendMouseEvent(kind: "down" | "move" | "up", event: PointerEvent): boolean;
  bracketedPaste(): boolean;
  setLineHeight(value: number): void;
};
type Runtime = ResttyRuntime & { host: ResttyHost };

type Listener<T> = (value: T) => void;
export type Disposable = { dispose(): void };

/** Live-screen displacement: whole history rows plus the GPU band in device pixels. */
export type ScrollPresentation = {
  backRows: number;
  y: number;
  top: number;
  end: number;
  dpr: number;
};

class Emitter<T> {
  private listeners = new Set<Listener<T>>();
  readonly event = (listener: Listener<T>): Disposable => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };
  get size() {
    return this.listeners.size;
  }
  fire(value: T) {
    for (const listener of [...this.listeners]) listener(value);
  }
}

export type TerminalBufferCell = {
  getChars(): string;
  getCode(): number;
  /** 2 for a wide glyph, 0 for the cell it spills into. */
  getWidth(): number;
  isBold(): boolean;
  isItalic(): boolean;
  isDim(): boolean;
  isInverse(): boolean;
  isUnderline(): boolean;
  /** CSS colors, resolved against the theme. */
  foreground(): string;
  background(): string;
};

export type TerminalBufferLine = {
  readonly length: number;
  /** Always false here: repaints carry no soft-wrap metadata. */
  readonly isWrapped: boolean;
  getCell(x: number): TerminalBufferCell | undefined;
  translateToString(trimRight?: boolean, start?: number, end?: number): string;
};

export type TerminalBufferRange = {
  start: { x: number; y: number };
  end: { x: number; y: number };
};

/** xterm's link provider contract: 1-based cells, inclusive end. */
export type TerminalLink = {
  range: TerminalBufferRange;
  text: string;
  activate(event: MouseEvent, text: string): void;
  hover?(event: MouseEvent, text: string): void;
  leave?(event: MouseEvent, text: string): void;
};
export type TerminalLinkProvider = {
  provideLinks(
    bufferLineNumber: number,
    callback: (links: TerminalLink[] | undefined) => void,
  ): void;
};

/** Mode 2027: one cell cluster per grapheme, as Herdr lays frames out. */
export const GRAPHEME_CLUSTERING = "\x1b[?2027h";
/** A full reset (screens, scrollback, modes), and the engine's own modes. */
export const TERMINAL_RESET = `\x1bc${GRAPHEME_CLUSTERING}`;

const STYLE_BOLD = 1;
const STYLE_ITALIC = 2;
const STYLE_FAINT = 4;
const STYLE_INVERSE = 1 << 4;
const STYLE_UNDERLINE = 0x700;

// xterm's default ANSI colors, which the built-in dark theme keeps.
const DEFAULT_ANSI = [
  "#2e3436",
  "#cc0000",
  "#4e9a06",
  "#c4a000",
  "#3465a4",
  "#75507b",
  "#06989a",
  "#d3d7cf",
  "#555753",
  "#ef2929",
  "#8ae234",
  "#fce94f",
  "#729fcf",
  "#ad7fa8",
  "#34e2e2",
  "#eeeeec",
];
const ANSI_KEYS = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
] as const;

type ThemeColor = { r: number; g: number; b: number; a?: number };

/** `#rgb`, `#rrggbb`, `#rrggbbaa` or `rgb()/rgba()`, as 0-255 channels. */
export function parseTerminalColor(value?: string): ThemeColor | undefined {
  const text = value?.trim() ?? "";
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(text)?.[1];
  if (hex) {
    const full =
      hex.length === 3 ? [...hex].map((digit) => digit + digit).join("") : hex;
    const channel = (at: number) => Number.parseInt(full.slice(at, at + 2), 16);
    return full.length === 8
      ? { r: channel(0), g: channel(2), b: channel(4), a: channel(6) }
      : { r: channel(0), g: channel(2), b: channel(4) };
  }
  const rgb =
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(
      text,
    );
  if (!rgb) return undefined;
  const [, r, g, b, a] = rgb;
  return {
    r: Number(r),
    g: Number(g),
    b: Number(b),
    ...(a === undefined ? {} : { a: Math.round(Number(a) * 255) }),
  };
}

/** The Ghostty-style theme restty applies. */
export function resttyTheme(theme: TerminalTheme) {
  const palette = Array.from({ length: 256 }, (_, index) =>
    index < 16
      ? parseTerminalColor(theme[ANSI_KEYS[index]!] ?? DEFAULT_ANSI[index])
      : undefined,
  );
  return {
    colors: {
      background: parseTerminalColor(theme.background),
      foreground: parseTerminalColor(theme.foreground),
      cursor: parseTerminalColor(theme.cursor),
      cursorText: parseTerminalColor(theme.cursorAccent),
      selectionBackground: parseTerminalColor(theme.selectionBackground),
      selectionForeground: parseTerminalColor(theme.selectionForeground),
      palette,
    },
    raw: {},
  };
}

/** SGR attributes the text preview paints: palette indexes or CSS colours. */
export type TerminalTextStyle = {
  fg?: number | string;
  bg?: number | string;
  bold?: boolean;
  faint?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
};
export type TerminalTextRun = { text: string; style: TerminalTextStyle };

/** Styled text of Herdr's repaints (and of plain streams) before restty runs. */
export class TerminalTextScreen {
  lines: TerminalTextRun[][] = [[]];
  /** Where the screen's cursor is, in cells, and whether it shows. */
  cursor = { row: 0, col: 0, visible: true };
  private row = 0;
  private style: TerminalTextStyle = {};

  /** `maxRow`: the last row kept; later lines land on it. */
  constructor(private readonly maxRow = 500) {}

  write(text: string) {
    // CSI (with its parameters), OSC/DCS/APC strings, other escapes, text.
    const tokens =
      /\x1b\[([0-9;:?]*)([ -/]*[@-~])|\x1b[\]P_^][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b.|([^\x1b]+)/g;
    for (const match of text.matchAll(tokens)) {
      const [, params = "", final, plain] = match;
      if (plain !== undefined) {
        for (const line of plain.split(/(\r?\n|\r)/)) {
          if (line === "\n" || line === "\r\n") {
            this.moveTo(this.row + 1);
            this.lines[this.row] = [];
          } else if (line === "\r") this.cursor.col = 0;
          else if (line) {
            this.append(line.replace(/[\x00-\x1f]/g, ""));
            this.cursor.col = this.rowCells(this.row);
          }
        }
      } else if (final === "m") {
        this.style = sgrStyle(this.style, params);
      } else if (final === "H" || final === "f") {
        const [row = "", col = ""] = params.split(";");
        this.moveTo(Number(row || 1) - 1);
        this.cursor.col = Math.max(0, Number(col || 1) - 1);
      } else if ((final === "h" || final === "l") && params === "?25") {
        this.cursor.visible = final === "h";
      } else if (final === "J" && params === "2") {
        this.lines = [[]];
        this.row = 0;
        this.cursor.row = this.cursor.col = 0;
      } else if (final === "K" && params === "2") {
        this.lines[this.row] = [];
      }
    }
  }

  private append(text: string) {
    const line = (this.lines[this.row] ??= []);
    const last = line[line.length - 1];
    if (last?.style === this.style) last.text += text;
    else if (text) line.push({ text, style: this.style });
  }

  private moveTo(row: number) {
    this.row = Math.max(0, Math.min(row, this.maxRow));
    this.cursor.row = this.row;
    this.cursor.col = 0;
    while (this.lines.length <= this.row) this.lines.push([]);
  }

  /** The cells a row's text takes (wide characters take two). */
  private rowCells(row: number) {
    let cells = 0;
    for (const char of this.rowText(row))
      cells += WIDE_CHARACTER.test(char) ? 2 : 1;
    return cells;
  }

  rowText(row: number) {
    return (this.lines[row] ?? []).map((run) => run.text).join("");
  }

  get text() {
    return this.lines.map((_, row) => this.rowText(row)).join("\n");
  }
}

/** Applies an SGR sequence's parameters; each change is a new style object. */
export function sgrStyle(
  current: TerminalTextStyle,
  params: string,
): TerminalTextStyle {
  let style = { ...current };
  const codes = (params || "0").split(";");
  for (let index = 0; index < codes.length; index++) {
    // Colon sub-parameters (38:2::r:g:b) carry the whole colour in one code.
    const sub = codes[index]!.split(":").map(Number);
    const code = sub[0]!;
    if (code === 38 || code === 48) {
      const color =
        sub.length > 1
          ? sub
          : [code, ...codes.slice(index + 1, index + 5).map(Number)];
      let value: number | string | undefined;
      if (color[1] === 5) {
        value = color[2];
        if (sub.length === 1) index += 2;
      } else if (color[1] === 2) {
        const [r = 0, g = 0, b = 0] = color.slice(-3);
        value = `rgb(${r}, ${g}, ${b})`;
        if (sub.length === 1) index += 4;
      }
      if (code === 38) style.fg = value;
      else style.bg = value;
    } else if (code === 0) style = {};
    else if (code === 1) style.bold = true;
    else if (code === 2) style.faint = true;
    else if (code === 3) style.italic = true;
    else if (code === 4) style.underline = sub[1] !== 0;
    else if (code === 7) style.inverse = true;
    else if (code === 22) style.bold = style.faint = false;
    else if (code === 23) style.italic = false;
    else if (code === 24) style.underline = false;
    else if (code === 27) style.inverse = false;
    else if (code >= 30 && code <= 37) style.fg = code - 30;
    else if (code === 39) style.fg = undefined;
    else if (code >= 40 && code <= 47) style.bg = code - 40;
    else if (code === 49) style.bg = undefined;
    else if (code >= 90 && code <= 97) style.fg = code - 82;
    else if (code >= 100 && code <= 107) style.bg = code - 92;
  }
  return style;
}

/** A palette entry as CSS: the theme's 16, then xterm's cube and greys. */
export function terminalPaletteColor(index: number, theme: TerminalTheme) {
  if (index < 16) return theme[ANSI_KEYS[index]!] ?? DEFAULT_ANSI[index]!;
  if (index < 232) {
    const level = (step: number) => (step ? 55 + step * 40 : 0);
    const cube = index - 16;
    return `rgb(${level(Math.floor(cube / 36))}, ${level(Math.floor(cube / 6) % 6)}, ${level(cube % 6)})`;
  }
  const grey = 8 + (index - 232) * 10;
  return `rgb(${grey}, ${grey}, ${grey})`;
}

/** Inline CSS that paints a preview run as restty does; null if plain. */
export function terminalTextCss(
  style: TerminalTextStyle,
  theme: TerminalTheme,
): Partial<CSSStyleDeclaration> | null {
  const color = (value: number | string | undefined, fallback: string) =>
    value === undefined
      ? fallback
      : typeof value === "number"
        ? terminalPaletteColor(value, theme)
        : value;
  const fg = color(style.fg, theme.foreground || "var(--terminal-fg)");
  const bg = color(style.bg, theme.background || "var(--terminal-bg)");
  let foreground = style.inverse ? bg : fg;
  const background = style.inverse ? fg : bg;
  const css: Partial<CSSStyleDeclaration> = {};
  // restty lifts bold toward white and fades faint text.
  if (style.bold) foreground = `color-mix(in srgb, ${foreground} 82%, white)`;
  if (style.faint)
    foreground = `color-mix(in srgb, ${foreground} 60%, transparent)`;
  if (style.fg !== undefined || style.inverse || style.bold || style.faint)
    css.color = foreground;
  if (style.bg !== undefined || style.inverse) css.background = background;
  if (style.bold) css.fontWeight = "bold";
  if (style.italic) css.fontStyle = "italic";
  if (style.underline) css.textDecoration = "underline";
  return Object.keys(css).length ? css : null;
}

type ResttyModule = typeof import("restty/internal/runtime");
type EngineModules = {
  createRuntime: ResttyModule["createResttyRuntime"];
  session: ReturnType<ResttyModule["createResttyRuntimeSession"]>;
  preedit: PreeditColors;
};
type Rgba = [number, number, number, number];
/** restty's composition colours: shared arrays both renderers read per frame. */
type PreeditColors = {
  bg: Rgba;
  activeBg: Rgba;
  fg: Rgba;
  underline: Rgba;
  caret: Rgba;
};

/**
 * Paints IME and dictation preedit (the "ghost" text before it commits) in
 * the theme's colours; restty ships fixed dark-theme ones.
 */
export function themePreedit(theme: TerminalTheme, target: PreeditColors) {
  const rgba = (value: string | undefined, fallback: Rgba): Rgba => {
    const color = parseTerminalColor(value);
    return color
      ? [color.r / 255, color.g / 255, color.b / 255, (color.a ?? 255) / 255]
      : fallback;
  };
  const mix = (a: Rgba, b: Rgba, amount: number): Rgba =>
    a.map((channel, index) => channel + (b[index]! - channel) * amount) as Rgba;
  const bg = rgba(theme.background, [0, 0, 0, 1]);
  const fg = rgba(theme.foreground, [1, 1, 1, 1]);
  const set = (into: Rgba, value: Rgba) => into.splice(0, 4, ...value);
  set(target.fg, fg);
  set(target.bg, mix(bg, fg, 0.12));
  set(target.activeBg, rgba(theme.selectionBackground, mix(bg, fg, 0.3)));
  set(target.underline, [fg[0], fg[1], fg[2], 0.7]);
  set(target.caret, rgba(theme.cursor, fg));
}
let engineModules: Promise<EngineModules> | null = null;

/** The WASM core, compiled while it streams in (vite.restty.ts ships it). */
async function compileTerminalCore(): Promise<WebAssembly.Module> {
  const { default: url } = await import("virtual:restty-wasm");
  try {
    return await WebAssembly.compileStreaming(fetch(url));
  } catch {
    // A proxy that rewrites the MIME type still serves the bytes.
    return WebAssembly.compile(await (await fetch(url)).arrayBuffer());
  }
}

/** Whether the browser decodes Brotli itself, as the font decoder prefers. */
function nativeBrotli() {
  try {
    new DecompressionStream("brotli" as CompressionFormat);
    return true;
  } catch {
    return false;
  }
}

/** Starts fetching the engine, its WASM core in parallel; safe to call early. */
export function loadTerminalEngine(): Promise<EngineModules> {
  engineModules ??= (async () => {
    const core = compileTerminalCore();
    core.catch(() => {});
    // The engine's own WOFF2 decoder needs its dictionary (a separate chunk,
    // vite.brotli.ts) before the first font; fetch it beside the engine.
    if (import.meta.env.PROD && !nativeBrotli())
      void import("virtual:thyra-brotli-dictionary").catch(() => {});
    const [restty, internal] = await Promise.all([
      import("restty/internal/runtime"),
      import("./terminalEngineInternals"),
    ]);
    const createSession = restty.createResttyRuntimeSession as (options: {
      wasmModule: () => Promise<WebAssembly.Module>;
    }) => EngineModules["session"];
    return {
      createRuntime: restty.createResttyRuntime,
      session: createSession({ wasmModule: () => core }),
      preedit: {
        bg: internal.PREEDIT_BG as unknown as Rgba,
        activeBg: internal.PREEDIT_ACTIVE_BG as unknown as Rgba,
        fg: internal.PREEDIT_FG as unknown as Rgba,
        underline: internal.PREEDIT_UL as unknown as Rgba,
        caret: internal.PREEDIT_CARET as unknown as Rgba,
      },
    };
  })();
  return engineModules;
}

/** Bundled chunks the screen has needed so far, shared by every terminal. */
const neededChunks = new Set<TerminalFontChunk>();
// Code points already looked at: a bit each for the BMP, a set beyond it.
const seenBmp = new Uint8Array(0x2000);
const seenAstral = new Set<number>();
// Characters outside the core slices, waiting for the full manifest.
let unresolved = "";
const fontListeners = new Set<() => void>();
let lateFonts: Promise<void> | null = null;
// Whether startup has settled, so preset faces may use the network.
let presetDownloads = false;

function notifyFonts() {
  for (const listener of fontListeners) listener();
}

let fontRetry: ReturnType<typeof setTimeout> | undefined;

/** Some font file did not arrive: ask again while a terminal could use it. */
function retryFonts() {
  fontRetry ??= setTimeout(() => {
    fontRetry = undefined;
    if (!fontListeners.size) return;
    if (unresolved) void resolveLateFonts();
    notifyFonts();
  }, FONT_RETRY_MS);
}

/** Resolves characters outside the core slices to their font chunks. */
function resolveLateFonts(): Promise<void> {
  if (!unresolved) return Promise.resolve();
  const text = unresolved;
  unresolved = "";
  return terminalFontManifest().then((chunks) => {
    if (chunks === terminalCoreFontManifest()) {
      // The manifest failed to load, so these characters are still unknown.
      unresolved += text;
      return retryFonts();
    }
    const known = neededChunks.size;
    for (const chunk of terminalFontChunksFor(chunks, text, new Set()))
      neededChunks.add(chunk);
    // Terminals reload their fonts only for a chunk they do not have yet.
    if (neededChunks.size !== known) notifyFonts();
  });
}

/**
 * Notes the characters of output (every write, so ASCII and characters seen
 * before cost a comparison or a bit test each) and queues the new ones the
 * core slices lack.
 */
function noteScreenText(text: string) {
  let fresh = "";
  for (let index = 0; index < text.length; index++) {
    let code = text.charCodeAt(index);
    if (code < 0x80) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      code = text.codePointAt(index)!;
      if (code > 0xffff) index++;
    }
    if (code > 0xffff) {
      if (seenAstral.has(code)) continue;
      seenAstral.add(code);
    } else {
      const bit = 1 << (code & 7);
      if (seenBmp[code >> 3]! & bit) continue;
      seenBmp[code >> 3]! |= bit;
    }
    if (!terminalCoreCoversCodePoint(code)) fresh += String.fromCodePoint(code);
  }
  if (!fresh) return;
  unresolved += fresh;
  // Before the engine has drawn, the slices wait so the first frame needs
  // only the core; afterwards they load as they appear.
  if (lateFonts) void resolveLateFonts();
}

/**
 * After the first frame: bold and italic faces, slices for what is on screen,
 * and (when idle) the CSS faces of every slice for DOM text over the terminal.
 */
function startLateFonts(): Promise<void> {
  lateFonts ??= resolveLateFonts().then(() => {
    // Bold, italic and the CSS faces wait for startup to settle (the first
    // frame is in) and an idle moment.
    afterStartup(() => {
      const load = () => {
        for (const chunk of terminalCoreFontManifest())
          if (chunk.core) neededChunks.add(chunk);
        presetDownloads = true;
        notifyFonts();
        void addTerminalFontFaces();
      };
      if ("requestIdleCallback" in window)
        requestIdleCallback(load, { timeout: 5000 });
      else setTimeout(load, 1000);
    });
  });
  return lateFonts;
}

/**
 * The font list. The first frame waits for every face in it, so it takes only
 * the regular Latin faces and slices already known; the rest, and the
 * coverage fonts (emoji, system fallback), join once it has drawn.
 *
 * A selected preset leads the list. Its faces download only once startup has
 * settled; until then the bundled font draws, unless the preset is already in
 * this page or the service worker's cache.
 */
async function engineFonts(preset: string, coverage: boolean) {
  const chunks = terminalCoreFontManifest();
  const presetFaces = preset
    ? await import("./terminalFontPresets").then((presets) =>
        presets.terminalPresetFontData(preset, presetDownloads),
      )
    : [];
  // Without the preset's regular face the bundled font sets the grid.
  const faces =
    presetFaces[0]?.weight === 400 && presetFaces[0].style === "normal"
      ? coverage
        ? presetFaces
        : presetFaces.slice(0, 1)
      : [];
  // Italic text stays upright in a preset that has no italic face.
  const italic = !faces.length || faces.some((face) => face.style === "italic");
  const regularCore = chunks.filter(
    (chunk) => chunk.core && chunk.weight < 700 && !chunk.italic,
  );
  const wanted = sortTerminalFontChunks(
    [...new Set([...regularCore, ...neededChunks])].filter(
      (chunk) => (coverage || !chunk.label) && (italic || !chunk.italic),
    ),
  );
  const data = (await Promise.all(wanted.map(terminalFontData))).filter(
    (font): font is TerminalFontData => font !== null,
  );
  if (data.length < wanted.length) retryFonts();
  return [...faces, ...data];
}

// East Asian wide and emoji blocks; one capture so split() keeps them.
const WIDE_CHARACTER =
  /([\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1f64f}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}])/u;

/** Whether a character takes two cells, as the text preview lays it out. */
export function isWideTerminalCharacter(char: string) {
  return WIDE_CHARACTER.test(char);
}

let measure: CanvasRenderingContext2D | null | undefined;

/** The advance of a font's "0" as DOM text draws it now (0 if unknown). */
function textAdvance(doc: Document, font: string) {
  measure ??= doc.createElement("canvas").getContext("2d");
  if (!measure) return 0;
  measure.font = font;
  return measure.measureText("0".repeat(20)).width / 20;
}

/** `localStorage["thyra:glyphRaster"] = "system"` rasterizes with Canvas2D. */
function systemGlyphRaster() {
  try {
    return localStorage.getItem("thyra:glyphRaster") === "system";
  } catch {
    return false;
  }
}

/**
 * What the hidden input sends before the engine reads it. Composed text is
 * sent once, when its composition ends: Chrome reports it in an `input` event
 * before `compositionend`, still composing, while Safari and Firefox follow
 * `compositionend` with an `input` event (insertFromComposition or
 * insertCompositionText) that repeats the text and is no longer composing.
 */
export function preEngineTextInput(send: (text: string) => void) {
  // Text a composition just committed; its trailing input event repeats it.
  let composed: string | null = null;
  return {
    input(event: Pick<InputEvent, "isComposing" | "inputType" | "data">) {
      if (event.isComposing) return;
      const repeated = composed;
      composed = null;
      if (event.inputType === "insertLineBreak") send("\r");
      else if (event.inputType === "deleteContentBackward") send("\x7f");
      else if (
        event.inputType === "insertFromComposition" ||
        event.inputType === "insertCompositionText"
      ) {
        // Without that compositionend before it, this is the only report.
        if (event.data && event.data !== repeated) send(event.data);
      } else if (event.inputType.startsWith("insert") && event.data)
        send(event.data);
    },
    compositionEnd(data: string) {
      composed = data;
      if (data) send(data);
    },
  };
}

// Reuse the last measured grid when switching panes with the same font and
// pixel ratio. A provisional grid followed by a corrected resize makes TUIs
// reflow their transcript twice on every mount.
let lastMeasuredCell:
  | { key: string; width: number; height: number }
  | undefined;

/** restty stores about 9 bytes a cell: a 200-column line, as a budget. */
const SCROLLBACK_BYTES_PER_LINE = 1800;

export class TerminalEngine {
  readonly element: HTMLDivElement;
  /** The canvas; `screenBounds()` is the part the cell grid covers. */
  readonly screen: HTMLCanvasElement;
  /** The hidden input that takes keys, IME composition and paste. */
  readonly textarea: HTMLTextAreaElement;
  cols: number;
  rows: number;
  private runtime: Runtime | null = null;
  private host: ResttyHost | null = null;
  private opts: TerminalEngineOptions;
  private pending = "";
  private startupSnapshot?: () => string;
  // DEC private modes set by the output (DECCKM, alternate screen).
  private privateModes = new Set<number>();
  private preview: HTMLPreElement | null;
  private textScreen = new TerminalTextScreen();
  private previewQueued = false;
  // The engine can draw everything the preview shows: its next frame swaps.
  private previewDone = false;
  private transportCallbacks: { onData?: (data: string) => void } | null = null;
  private disposed = false;
  private abort = new AbortController();
  private preEngineInput = new AbortController();
  private fixedSize: { cols: number; rows: number } | null = null;
  private selectionKey = "";
  private scrollOffset = 0;
  private scrollState?: ScrollPresentation;
  private scrollListeners?: Set<Listener<Readonly<ScrollPresentation>>>;
  private cursorHidden = false;
  // The start of a mode sequence the next write completes.
  private modeTail = "";
  private keyHandler: ((event: KeyboardEvent) => boolean) | null = null;
  // Render state views die with the next write; reread once per change.
  private stateGeneration = 0;
  private drawnGeneration = 0;
  private stateCache: { generation: number; state: RenderState | null } | null =
    null;
  private links: TerminalLinkHover;
  private pointerDown: { x: number; y: number } | null = null;
  private linkUnderline: HTMLDivElement;
  private readonly dataEmitter = new Emitter<string>();
  private readonly renderEmitter = new Emitter<void>();
  private readonly beforeRenderEmitter = new Emitter<number>();
  private readonly writeEmitter = new Emitter<void>();
  private readonly resizeEmitter = new Emitter<{
    cols: number;
    rows: number;
  }>();
  private readonly scrollEmitter = new Emitter<number>();
  private readonly selectionEmitter = new Emitter<void>();
  private readonly metricsEmitter = new Emitter<void>();
  private readonly syncRenderEmitter = new Emitter<RenderState | null>();
  private metrics = "";
  /** Bytes the terminal sends: keys, IME text, paste, mouse reports. */
  readonly onData = this.dataEmitter.event;
  /** Physics runs before restty decides between replaying and updating WASM. */
  readonly onBeforeRender = this.beforeRenderEmitter.event;
  readonly onRender = this.renderEmitter.event;
  /**
   * Runs inside the engine's draw, before the canvas shows the state it is
   * given: DOM changes made here land in the same composited frame as it.
   * Listeners must not write to the terminal.
   */
  readonly onSyncRender = this.syncRenderEmitter.event;
  readonly onWriteParsed = this.writeEmitter.event;
  readonly onResize = this.resizeEmitter.event;
  readonly onScroll = this.scrollEmitter.event;
  readonly onSelectionChange = this.selectionEmitter.event;
  /**
   * The cell size changed with the font (a preset loaded or was switched):
   * the grid has refit, and the session sends the new size.
   */
  readonly onMetricsChange = this.metricsEmitter.event;
  /** Handles a clicked OSC 8 hyperlink; restty opens it otherwise. */
  linkHandler: ((uri: string, event: PointerEvent) => void) | null = null;
  /** Resolves once restty draws, or rejects when it cannot start. */
  readonly ready: Promise<void>;

  constructor(parent: HTMLElement, options: Partial<TerminalEngineOptions>) {
    this.opts = {
      fontSize: 13,
      lineHeight: 1,
      fontPreset: "",
      theme: {},
      disableStdin: false,
      scrollback: 0,
      ligatures: true,
      ...options,
    };
    const doc = parent.ownerDocument;
    this.element = doc.createElement("div");
    this.element.className = "terminal-engine";
    this.screen = doc.createElement("canvas");
    this.screen.className = "terminal-engine-screen";
    this.screen.tabIndex = -1;
    this.textarea = doc.createElement("textarea");
    this.textarea.className = "terminal-engine-input";
    // Placed in this element's box at the cursor (see the restty patch). A
    // fixed input lands off by the stage's origin, since the stage is a
    // size container, and the caret then scrolls the pane sideways.
    this.textarea.style.position = "absolute";
    this.textarea.setAttribute("aria-label", "Terminal input");
    this.textarea.autocapitalize = "off";
    this.textarea.autocomplete = "off";
    this.textarea.spellcheck = false;
    for (const [name, value] of Object.entries(PASSWORD_MANAGER_IGNORE))
      this.textarea.setAttribute(name, value);
    this.textarea.readOnly = this.opts.disableStdin;
    this.preview = doc.createElement("pre");
    this.preview.className = "terminal-engine-preview";
    this.linkUnderline = doc.createElement("div");
    this.linkUnderline.className = "terminal-engine-link";
    this.linkUnderline.hidden = true;
    this.links = new TerminalLinkHover({
      cell: (event) => this.linkCell(event),
      show: (link) => this.underline(link),
      hide: () => {
        this.linkUnderline.hidden = true;
        this.screen.style.cursor = "";
      },
    });
    this.element.append(
      this.screen,
      this.preview,
      this.linkUnderline,
      this.textarea,
    );
    parent.append(this.element);
    addTerminalFontStylesheets();
    this.applyThemeColors();
    this.stylePreview();
    doc.fonts?.addEventListener("loadingdone", this.stylePreview, {
      signal: this.abort.signal,
    });
    ({ cols: this.cols, rows: this.rows } = this.proposeSize());
    const estimate = this.cellSize();
    this.metrics = `${estimate.width}x${estimate.height}`;
    this.bindEvents();
    this.bindPreEngineInput();
    fontListeners.add(this.reloadFonts);
    this.ready = this.start();
    this.ready.catch(() => {});
    // Startup warmups wait for the engine, which needs the bandwidth more.
    holdStartup(this.ready);
  }

  get options(): Readonly<TerminalEngineOptions> {
    return this.opts;
  }

  /** The CSS font stack for DOM text drawn over or instead of the grid. */
  get cssFontFamily() {
    const family = TERMINAL_FONT_OPTIONS.find(
      (option) => option.value === this.opts.fontPreset,
    )?.fontFamily;
    return family ? `${family}, ${TERMINAL_FONT_FAMILY}` : TERMINAL_FONT_FAMILY;
  }

  /** The active renderer ("webgpu" or "webgl2"), once the engine runs. */
  get renderer(): string {
    return this.runtime?.render.getBackend() ?? "";
  }

  /** The modes the screen's application set. */
  get modes() {
    return {
      applicationCursorKeysMode: this.privateModes.has(1),
      bracketedPasteMode: this.host?.bracketedPaste() ?? false,
      mouseTrackingMode: this.host?.mouseActive() ? "drag" : "none",
    };
  }

  private async start() {
    const [{ createRuntime, session, preedit }, fonts] = await Promise.all([
      loadTerminalEngine(),
      engineFonts(this.opts.fontPreset, false),
    ]);
    if (this.disposed) return;
    const transport: PtyTransport = {
      connect: ({ callbacks }) => {
        this.transportCallbacks = callbacks;
        callbacks.onConnect?.();
      },
      disconnect: () => {
        this.transportCallbacks = null;
      },
      sendInput: (data) => {
        if (!this.disposed) this.dataEmitter.fire(data);
        return true;
      },
      resize: () => true,
      isConnected: () => this.transportCallbacks !== null,
    };
    const runtime = createRuntime({
      mount: { canvas: this.screen, imeInput: this.textarea, session },
      terminal: {
        renderer: "auto",
        fontSize: this.opts.fontSize,
        fontSizeMode: "em",
        fonts,
        ligatures: this.opts.ligatures,
        theme: resttyTheme(this.opts.theme),
        autoResize: false,
        showResizeOverlay: false,
        forwardTerminalReplies: false,
        // Thyra owns the wheel and the scrolling; restty's native scroller
        // would also keep the canvas on a sticky, will-change layer that it
        // shifts by fractional pixels, which blurs the text.
        nativeScrollbar: false,
        // Opt-in: glyphs from the browser's own text renderer, as xterm's
        // were (restty still shapes and lays out). Equal on Linux Chrome; left
        // for comparing on other systems.
        systemGlyphRaster: systemGlyphRaster(),
        // Blend glyph edges in sRGB like browser text on both backends.
        alphaBlending: "native",
        touchSelectionMode: "off",
        maxScrollbackBytes: Math.max(
          64_000,
          this.opts.scrollback * SCROLLBACK_BYTES_PER_LINE,
        ),
      },
      services: { ptyTransport: transport },
    }) as Runtime;
    this.runtime = runtime;
    this.host = runtime.host;
    this.host.setCursorHidden(this.cursorHidden);
    this.host.setLineHeight(this.opts.lineHeight);
    this.host.setLinkHandler((uri, event) => {
      if (this.linkHandler) this.linkHandler(uri, event);
      else window.open(uri, "_blank", "noopener,noreferrer");
    });
    let firstRender: () => void = () => {};
    const rendered = new Promise<void>((resolve) => (firstRender = resolve));
    this.host.onBeforeRender((now) => {
      try {
        if (this.beforeRenderEmitter.size) this.beforeRenderEmitter.fire(now);
      } catch (error) {
        console.error("[term] before-render listener failed", error);
      }
    });
    this.host.onRender((state) => {
      firstRender();
      // Swaps inside the frame that draws the screen the preview showed,
      // before the render listeners below read `drawing`.
      if (this.previewDone && !unresolved) this.removePreview();
      const dpr = this.host?.grid().dpr;
      this.rendered(dpr);
      // This is exactly the WASM state restty will draw. Calling host.renderState
      // here would run a second renderUpdate and invalidate the first views.
      this.stateCache = { generation: this.stateGeneration, state };
      // Not every pixel ratio change reports a media query change.
      if (dpr !== window.devicePixelRatio) requestAnimationFrame(this.refit);
      if (this.syncRenderEmitter.size) this.fireSyncRender();
    });
    runtime.events.subscribe((event) => {
      if (event.type !== "term-size") return;
      this.setSize(event.cols, event.rows);
    });
    await runtime.lifecycle.init();
    if (this.disposed) return;
    // The engine reads the input from here on.
    this.preEngineInput.abort();
    // The preedit colours are shared by every pane: the composing one sets them.
    this.textarea.addEventListener(
      "compositionstart",
      () => themePreedit(this.opts.theme, preedit),
      { signal: this.abort.signal },
    );
    // Dictated or composed text (CJK, accents) loads its fonts like output.
    this.textarea.addEventListener(
      "compositionupdate",
      (event) => noteScreenText((event as CompositionEvent).data ?? ""),
      { signal: this.abort.signal },
    );
    runtime.io.connectPty("");
    this.transportCallbacks?.onData?.(GRAPHEME_CLUSTERING);
    if (this.fixedSize) this.resize(this.fixedSize.cols, this.fixedSize.rows);
    else this.fit();
    this.checkMetrics();
    this.stylePreview();
    this.watchPixelRatio();
    const pending = (this.startupSnapshot?.() ?? "") + this.pending;
    this.startupSnapshot = undefined;
    this.pending = "";
    if (pending) this.transportCallbacks?.onData?.(pending);
    this.writeEmitter.fire();
    // Characters beyond the core slices keep the text preview up until
    // their fonts are in; plain screens swap inside the frame that draws
    // them, so its render listeners already see the engine drawing.
    this.previewDone = !unresolved;
    await rendered;
    const lateSlices = unresolved
      ? startLateFonts().then(this.reloadFonts)
      : null;
    void startLateFonts();
    if (!lateSlices) {
      this.previewDone = true;
      if (this.preview) this.host?.requestRender();
      return;
    }
    await lateSlices;
    this.previewDone = true;
    this.host?.requestRender();
  }

  private removePreview() {
    this.preview?.remove();
    this.preview = null;
  }

  /**
   * Until the engine runs, typing still reaches the pane: hardware keys go
   * through terminalKeyEvents and paste through Thyra's own handler; this
   * sends what on-screen keyboards and IME commit into the input.
   */
  private bindPreEngineInput() {
    const { signal } = this.preEngineInput;
    // A click focuses the canvas; text has to land in the input.
    redirectScreenFocus(
      this.screen,
      this.textarea,
      () => !this.runtime,
      signal,
    );
    const send = (text: string) => {
      if (text && !this.disposed) this.dataEmitter.fire(text);
    };
    const keys: Record<string, string> = {
      Enter: "\r",
      Backspace: "\x7f",
      Tab: "\t",
      Escape: "\x1b",
      ArrowUp: "\x1b[A",
      ArrowDown: "\x1b[B",
      ArrowRight: "\x1b[C",
      ArrowLeft: "\x1b[D",
    };
    this.textarea.addEventListener(
      "keydown",
      (event) => {
        const key = keys[event.key];
        if (!key || event.isComposing || event.defaultPrevented) return;
        event.preventDefault();
        send(key);
      },
      { signal },
    );
    const input = preEngineTextInput(send);
    this.textarea.addEventListener(
      "input",
      (event) => {
        input.input(event as InputEvent);
        if (!(event as InputEvent).isComposing) this.textarea.value = "";
      },
      { signal },
    );
    this.textarea.addEventListener(
      "compositionend",
      (event) => {
        input.compositionEnd(event.data);
        this.textarea.value = "";
      },
      { signal },
    );
  }

  private fontReload: Promise<void> | null = null;
  private fontsDirty = false;

  /** Loads the current font list, once more if it changed meanwhile. */
  private reloadFonts = (): Promise<void> => {
    if (!this.runtime || this.disposed) return Promise.resolve();
    if (this.fontReload) {
      this.fontsDirty = true;
      return this.fontReload;
    }
    const run = async () => {
      do {
        this.fontsDirty = false;
        const preset = this.opts.fontPreset;
        if (preset && presetDownloads)
          void import("./terminalFontPresets").then((presets) =>
            presets.addTerminalPresetFaces(preset),
          );
        const fonts = await engineFonts(preset, true);
        if (this.disposed || !this.runtime) return;
        await this.runtime.terminal.setFonts(fonts);
        this.checkMetrics();
      } while (this.fontsDirty);
    };
    this.fontReload = run()
      .catch(() => {})
      .finally(() => {
        this.fontReload = null;
      });
    return this.fontReload;
  };

  /** Refits and reports a cell size that differs from the last one. */
  private checkMetrics() {
    const { width, height } = this.cellSize();
    const grid = this.host?.grid();
    if (grid?.cellW && grid.cellH)
      lastMeasuredCell = {
        key: this.cellMetricsKey(grid.dpr || window.devicePixelRatio || 1),
        width,
        height,
      };
    const metrics = `${width}x${height}`;
    if (metrics === this.metrics) return;
    this.metrics = metrics;
    if (this.fixedSize) this.resize(this.fixedSize.cols, this.fixedSize.rows);
    else this.fit();
    this.metricsEmitter.fire();
  }

  private rendered(dpr: number | undefined) {
    this.stateGeneration++;
    // Every frame: compare the few numbers rather than serialize the object.
    const selection = this.host?.selection();
    const key = selection
      ? `${selection.anchor.row},${selection.anchor.col},${selection.focus.row},${selection.focus.col},${selection.dragging}`
      : "none";
    const bar = this.host?.scrollbar();
    const offset = bar?.offset ?? 0;
    // Output can move the live edge without changing the history viewport.
    this.updateScrollback(bar, dpr);
    queueMicrotask(() => {
      if (this.disposed) return;
      if (offset !== this.scrollOffset) {
        this.scrollOffset = offset;
        this.scrollEmitter.fire(offset);
      }
      if (key !== this.selectionKey) {
        this.selectionKey = key;
        this.selectionEmitter.fire();
      }
      this.renderEmitter.fire();
    });
  }

  private fireSyncRender() {
    // A throwing listener must not abort the engine's draw.
    try {
      this.drawnGeneration = this.stateGeneration;
      this.syncRenderEmitter.fire(this.currentRenderState());
    } catch (error) {
      console.error("[term] render listener failed", error);
    }
  }

  /** The screen as drawn last; views die with the next write or render. */
  currentRenderState(): RenderState | null {
    // All panes share one WASM memory. Growth in another pane detaches
    // even an unchanged screen's views, including the next trailing row.
    if (
      this.stateCache?.generation !== this.stateGeneration ||
      this.stateCache.state?.codepoints?.byteLength === 0
    )
      this.stateCache = {
        generation: this.stateGeneration,
        state: this.host?.renderState() ?? null,
      };
    return this.stateCache.state;
  }

  private backRows(bar: ReturnType<ResttyHost["scrollbar"]> | undefined) {
    return bar && !this.alternate()
      ? Math.max(0, bar.total - bar.len - bar.offset)
      : 0;
  }

  /** Borrowed, not a snapshot. Replay ticks need no layout, WASM or grid reads. */
  scrollPresentation(): Readonly<ScrollPresentation> {
    return (this.scrollState ??= {
      backRows: this.backRows(this.host?.scrollbar()),
      y: 0,
      top: 0,
      end: this.rows,
      dpr: this.host?.grid().dpr || globalThis.devicePixelRatio || 1,
    });
  }

  /** Synchronous with the canvas. Listeners must not read or write terminal cells. */
  onScrollPresentation(
    listener: Listener<Readonly<ScrollPresentation>>,
  ): Disposable {
    this.scrollPresentation();
    const listeners = (this.scrollListeners ??= new Set());
    listeners.add(listener);
    return { dispose: () => listeners.delete(listener) };
  }

  private publishScroll() {
    if (!this.scrollListeners) return;
    for (const listener of this.scrollListeners) listener(this.scrollState!);
  }

  private updateScrollback(
    bar: ReturnType<ResttyHost["scrollbar"]> | undefined,
    dpr = this.scrollState?.dpr,
  ) {
    const state = this.scrollState;
    if (!state) return;
    const backRows = this.backRows(bar);
    if (state.backRows === backRows && state.dpr === dpr) return;
    state.backRows = backRows;
    state.dpr = dpr || 1;
    this.publishScroll();
  }

  /** Positive device pixels move the half-open band [top, end) down. */
  setScroll(
    y: number,
    top?: number,
    end?: number,
    rows?: readonly CachedRow[],
    skip?: number,
  ) {
    this.scrollPresentation();
    const state = this.scrollState!;
    if (y && !state.y) {
      // Overscan has no link IDs. Don't leave a hover from a different
      // viewport active, or aim a fresh lookup at the unshifted grid.
      this.invalidateLinks();
      this.screen.title = "";
      this.screen.style.cursor = "";
    }
    this.host?.setScroll(y, top, end, rows, skip);
    state.y = y;
    state.top = top ?? 0;
    state.end = end ?? this.rows;
    this.publishScroll();
  }

  /** Drive the next physics tick without invalidating resident instances. */
  requestFrame() {
    this.host?.requestFrame();
  }

  get predicting() {
    return this.cursorHidden;
  }

  /** Hide only the painted cursor, preserving CPR, selection and IME anchors. */
  setCursorHidden(hidden: boolean) {
    if (this.cursorHidden === hidden) return;
    this.cursorHidden = hidden;
    this.host?.setCursorHidden(hidden);
    if (this.preview) this.queuePreview();
  }

  /**
   * Where text being composed starts, for the candidate window too, when not
   * at the program's cursor; and whether the page draws that text itself.
   */
  setPreedit(anchor: Cell | null, drawn: boolean) {
    this.host?.setPreedit(anchor, drawn);
  }

  /** Whether `currentRenderState` is ahead of what the canvas shows. */
  get undrawn() {
    return this.drawnGeneration !== this.stateGeneration;
  }

  requestRender() {
    this.host?.requestRender();
  }

  /** Whether the engine draws the canvas (its text preview is gone). */
  get drawing(): boolean {
    return !!this.host && !this.preview && !this.disposed;
  }

  /** The engine's cell grid in device pixels, once it runs. */
  deviceGrid(): { cellW: number; cellH: number; dpr: number } | null {
    const grid = this.host?.grid();
    if (!grid?.cellW || !grid.cellH) return null;
    return {
      cellW: grid.cellW,
      cellH: grid.cellH,
      dpr: grid.dpr || window.devicePixelRatio || 1,
    };
  }

  write(text: string, callback?: () => void, startupSnapshot?: () => string) {
    if (this.disposed) return;
    if (this.transportCallbacks) this.transportCallbacks.onData?.(text);
    else if (startupSnapshot) {
      this.startupSnapshot = startupSnapshot;
      this.pending = "";
    } else this.pending += text;
    // The preview covers the canvas until the swap, so it stays live.
    if (this.preview) {
      this.textScreen.write(text);
      this.queuePreview();
    }
    noteScreenText(text);
    this.trackModes(text);
    // Links stay until refresh(): providers check their own frame currency.
    this.stateGeneration++;
    queueMicrotask(() => {
      if (this.disposed) return;
      callback?.();
      if (this.transportCallbacks) this.writeEmitter.fire();
    });
  }

  private trackModes(chunk: string) {
    // Frames end anywhere, inside a mode sequence too.
    const text = this.modeTail + chunk;
    this.modeTail = /\x1b(?:\[(?:\?[\d;]*)?)?$/.exec(text)?.[0] ?? "";
    if (!text.includes("\x1b")) return;
    if (text.includes("\x1bc")) this.privateModes.clear();
    for (const [, params = "", set] of text.matchAll(/\x1b\[\?([\d;]+)([hl])/g))
      for (const mode of params.split(";").map(Number))
        if (mode === 1 || mode === 47 || mode === 1047 || mode === 1049)
          if (set === "h") this.privateModes.add(mode);
          else this.privateModes.delete(mode);
  }

  private queuePreview() {
    if (this.previewQueued || !this.preview) return;
    this.previewQueued = true;
    requestAnimationFrame(() => {
      this.previewQueued = false;
      if (this.preview) this.paintPreview(this.preview);
    });
  }

  private paintPreview(preview: HTMLPreElement) {
    const doc = preview.ownerDocument;
    const nodes: (Node | string)[] = [];
    for (const [row, line] of this.textScreen.lines.entries()) {
      if (row) nodes.push("\n");
      for (const run of line) {
        const css = terminalTextCss(run.style, this.opts.theme);
        const parts = run.text.split(WIDE_CHARACTER);
        if (!css && parts.length === 1) {
          nodes.push(run.text);
          continue;
        }
        const span = doc.createElement("span");
        if (css) Object.assign(span.style, css);
        // Wide characters take two cells, as on the grid.
        for (const [index, part] of parts.entries()) {
          if (!(index % 2)) span.append(part);
          else {
            const wide = doc.createElement("span");
            wide.className = "terminal-engine-wide";
            wide.textContent = part;
            span.append(wide);
          }
        }
        nodes.push(span);
      }
    }
    // The cursor as the engine draws it focused: a block in the theme's colour.
    const { cursor } = this.textScreen;
    if (cursor.visible && !this.cursorHidden) {
      const block = doc.createElement("span");
      block.className = "terminal-engine-preview-cursor";
      const cell = this.cellSize();
      Object.assign(block.style, {
        left: `${cursor.col * cell.width}px`,
        top: `${cursor.row * cell.height}px`,
        width: `${cell.width}px`,
        height: `${cell.height}px`,
        background: this.opts.theme.cursor || "currentColor",
      });
      nodes.push(block);
    }
    preview.replaceChildren(...nodes);
  }

  /** Clears the screen and modes. */
  reset() {
    this.startupSnapshot = undefined;
    this.pending = "";
    this.modeTail = "";
    this.clearSelection();
    this.textScreen = new TerminalTextScreen();
    this.write(TERMINAL_RESET);
  }

  setOptions(options: Partial<TerminalEngineOptions>) {
    const previous = this.opts;
    this.opts = { ...previous, ...options };
    const runtime = this.runtime;
    if (options.disableStdin !== undefined)
      this.textarea.readOnly = options.disableStdin;
    this.stylePreview();
    if (options.theme && options.theme !== previous.theme) {
      this.applyThemeColors();
      this.queuePreview();
      runtime?.terminal.applyTheme(resttyTheme(options.theme) as never);
    }
    if (!runtime) return;
    if (
      options.fontSize !== undefined &&
      options.fontSize !== previous.fontSize
    )
      runtime.terminal.setFontSize(options.fontSize);
    if (
      options.lineHeight !== undefined &&
      options.lineHeight !== previous.lineHeight
    )
      this.host?.setLineHeight(options.lineHeight);
    if (
      options.fontPreset !== undefined &&
      options.fontPreset !== previous.fontPreset
    ) {
      // A choice made now downloads now.
      presetDownloads = true;
      this.reloadFonts();
    }
  }

  /**
   * Lays the preview on the grid's cells: whatever face the browser has for
   * it yet (the fallback until the terminal font loads), spaced to the
   * cell width, so the swap moves no text.
   */
  private stylePreview = () => {
    if (!this.preview) return;
    const font = `${this.opts.fontSize}px ${this.cssFontFamily}`;
    const cell = this.cellSize();
    const advance = textAdvance(this.preview.ownerDocument, font);
    Object.assign(this.preview.style, {
      font,
      lineHeight: `${cell.height}px`,
      letterSpacing: advance ? `${cell.width - advance}px` : "",
    });
    this.preview.style.setProperty("--terminal-cell-width", `${cell.width}px`);
  };

  private applyThemeColors() {
    const { background = "", foreground = "" } = this.opts.theme;
    this.element.style.setProperty("--terminal-canvas-foreground", foreground);
    if (background)
      this.element.style.setProperty(
        "--terminal-canvas-background",
        background,
      );
  }

  private cellMetricsKey(dpr: number) {
    return JSON.stringify([
      this.opts.fontPreset,
      this.opts.fontSize,
      this.opts.lineHeight,
      dpr,
    ]);
  }

  /** Cell size in CSS layout pixels, before the engine loads an estimate. */
  cellSize(): { width: number; height: number } {
    const grid = this.host?.grid();
    if (grid?.cellW && grid.cellH) {
      const dpr = grid.dpr || window.devicePixelRatio || 1;
      return { width: grid.cellW / dpr, height: grid.cellH / dpr };
    }
    // The bundled font advances 600/1000 em and spans 1320/1000 em.
    const dpr = window.devicePixelRatio || 1;
    if (lastMeasuredCell?.key === this.cellMetricsKey(dpr))
      return lastMeasuredCell;
    // Match restty: keep fractional CSS font sizes until rounding to device pixels.
    const px = Math.max(1, Math.round(this.opts.fontSize * dpr));
    return {
      width: Math.round(px * 0.6) / dpr,
      height: Math.round(px * 1.32 * this.opts.lineHeight) / dpr,
    };
  }

  /** The grid's area on screen (viewport pixels, after zoom and transforms). */
  screenBounds(): DOMRect {
    const rect = this.screen.getBoundingClientRect();
    const layoutWidth =
      Number.parseFloat(this.screen.style.width) || this.screen.offsetWidth;
    const scale = layoutWidth > 0 ? rect.width / layoutWidth : 1;
    const cell = this.cellSize();
    return new DOMRect(
      rect.left,
      rect.top,
      Math.min(rect.width, this.cols * cell.width * scale),
      Math.min(rect.height, this.rows * cell.height * scale),
    );
  }

  /** The grid's layout size in CSS pixels, unaffected by transforms. */
  screenSize() {
    const cell = this.cellSize();
    return { width: this.cols * cell.width, height: this.rows * cell.height };
  }

  private proposeSize() {
    const cell = this.cellSize();
    // The layout size, fractional and before transforms (a follow scale).
    const shown = this.screen.offsetWidth > 0;
    const style = shown ? getComputedStyle(this.screen) : null;
    const width =
      Number.parseFloat(style?.width ?? "") || this.element.clientWidth;
    const height =
      Number.parseFloat(style?.height ?? "") || this.element.clientHeight;
    return {
      cols: Math.max(2, Math.floor(width / cell.width) || 80),
      rows: Math.max(1, Math.floor(height / cell.height) || 24),
    };
  }

  /** Fills the element with whole cells. */
  fit() {
    this.fixedSize = null;
    this.screen.style.removeProperty("width");
    this.screen.style.removeProperty("height");
    // Cell metrics follow the pixel ratio; remeasure when it moved.
    const grid = this.host?.grid();
    if (this.runtime && (!grid?.cellW || grid.dpr !== window.devicePixelRatio))
      this.runtime.interaction.updateSize(true);
    const size = this.proposeSize();
    if (this.runtime) this.sizeScreen(size.cols, size.rows);
    this.setSize(size.cols, size.rows);
  }

  /** Pins the grid to a size (another device's), whatever the element's. */
  resize(cols: number, rows: number) {
    this.fixedSize = { cols, rows };
    this.sizeScreen(cols, rows);
    this.setSize(cols, rows);
  }

  /**
   * Sizes the canvas to whole cells on the device-pixel grid: its backing
   * store is exactly its CSS size times the pixel ratio, so the compositor
   * shows it 1:1 instead of resampling (and blurring) every glyph.
   */
  private sizeScreen(cols: number, rows: number) {
    // restty sets both canvas dimensions even on an identical resize.
    // That clears the backing store between a layout pass and the next
    // draw. Compare the physical grid too, so a font or DPR change still
    // gets a correctly sized canvas even with unchanged rows and columns.
    const grid = this.host?.grid();
    if (
      !grid?.cellW ||
      !grid.cellH ||
      grid.cols !== cols ||
      grid.rows !== rows ||
      grid.dpr !== (window.devicePixelRatio || 1) ||
      this.screen.width !== cols * grid.cellW ||
      this.screen.height !== rows * grid.cellH
    )
      this.runtime?.interaction.resize(cols, rows);
    const cell = this.cellSize();
    this.screen.style.width = `${cols * cell.width}px`;
    this.screen.style.height = `${rows * cell.height}px`;
  }

  /** Refits when the pixel ratio changes (another display, page zoom). */
  private watchPixelRatio() {
    const query = window.matchMedia?.(
      `(resolution: ${window.devicePixelRatio || 1}dppx)`,
    );
    query?.addEventListener(
      "change",
      () => {
        this.watchPixelRatio();
        this.refit();
      },
      { once: true, signal: this.abort.signal },
    );
  }

  /**
   * Moves the canvas to the current device-pixel grid at the same size, then
   * lets the view refit (cell sizes round differently per pixel ratio).
   */
  private refit = () => {
    if (this.disposed || !this.runtime) return;
    if (this.host?.grid().dpr === window.devicePixelRatio) return;
    this.sizeScreen(this.cols, this.rows);
    const { width, height } = this.cellSize();
    this.metrics = `${width}x${height}`;
    this.metricsEmitter.fire();
  };

  private setSize(cols: number, rows: number) {
    if (cols === this.cols && rows === this.rows) return;
    this.stateGeneration++;
    this.links?.refresh();
    this.cols = cols;
    this.rows = rows;
    this.resizeEmitter.fire({ cols, rows });
  }

  focus() {
    if (this.runtime) this.runtime.interaction.focus();
    else this.textarea.focus({ preventScroll: true });
  }

  blur() {
    this.runtime?.interaction.blur();
    this.textarea.blur();
  }

  /**
   * Repaints; as in xterm, only a hovered link is looked up again (each
   * lookup may cost Herdr a `terminal.link.resolve`), and it stays usable
   * until that lookup answers.
   */
  refresh() {
    this.host?.requestRender();
    this.links.repaint();
  }

  /** Scroll gestures retire hover without forcing a full canvas redraw. */
  invalidateLinks() {
    this.links.refresh();
  }

  /** Like xterm's: sends text as a paste, bracketed when the app asked. */
  paste(text: string) {
    const body = text.replace(/\r?\n/g, "\r");
    this.dataEmitter.fire(
      this.modes.bracketedPasteMode ? `\x1b[200~${body}\x1b[201~` : body,
    );
  }

  /** Runs before the engine's own key handling; false stops it there. */
  attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) {
    this.keyHandler = handler;
  }

  pointerCell(event: MouseEvent) {
    return this.host?.positionToCell(event);
  }

  // Bypass restty's Shift/Option selection escape, but keep its negotiated
  // encoding, button state, grid scale and normal onData input path.
  reportPointer(kind: "down" | "move" | "up", event: PointerEvent) {
    this.host?.sendMouseEvent(kind, event);
  }

  clickAtPress(event: PointerEvent) {
    const link = this.links.hovered;
    const cell = this.linkHandler && this.pointerCell(event);
    const uri = cell && this.host?.linkUri(cell.row, cell.col);
    if (uri) this.linkHandler?.(uri, event);
    else if (link) link.activate(event, link.text);
    else this.links.activateAt(event);
    this.reportPointer("down", event);
    this.reportPointer("up", event);
  }

  /** A hyperlink's text rarely is its address: say where it goes. */
  private showHyperlink(event: PointerEvent) {
    const cell = this.pointerCell(event);
    const uri = (cell && this.host?.linkUri(cell.row, cell.col)) || "";
    if (this.screen.title !== uri) this.screen.title = uri;
    if (!this.links.hovered) this.screen.style.cursor = uri ? "pointer" : "";
  }

  // Selection, in xterm's absolute buffer coordinates.

  hasSelection() {
    return !!this.host?.selection();
  }

  getSelection() {
    return this.host?.selection() ? this.host.selectionText() : "";
  }

  getSelectionPosition(): TerminalBufferRange | undefined {
    const selection = this.host?.selection();
    if (!selection) return undefined;
    const [start, end] = [selection.anchor, selection.focus].sort(
      (a, b) => a.row - b.row || a.col - b.col,
    ) as [Cell, Cell];
    const top = this.buffer.active.viewportY;
    return {
      start: { x: start.col, y: top + start.row },
      end: { x: end.col + 1, y: top + end.row },
    };
  }

  select(column: number, row: number, length: number) {
    if (!this.host || length <= 0) return;
    const start = (row - this.buffer.active.viewportY) * this.cols + column;
    const end = start + length - 1;
    const cell = (index: number) => ({
      row: Math.floor(index / this.cols),
      col: index % this.cols,
    });
    this.host.select(cell(start), cell(end));
  }

  clearSelection() {
    this.host?.clearSelection();
  }

  scrollLines(lines: number) {
    const host = this.host;
    if (!host) return;
    const before = host.scrollbar()?.offset ?? 0;
    host.scrollViewport(lines);
    // A selection stays on its text, as in restty's own scrolling.
    const bar = host.scrollbar();
    const moved = before - (bar?.offset ?? 0);
    const selection = moved ? host.selection() : null;
    if (selection && !selection.dragging)
      host.select(
        { ...selection.anchor, row: selection.anchor.row + moved },
        { ...selection.focus, row: selection.focus.row + moved },
      );
    this.stateGeneration++;
    this.links.refresh();
    if (moved) this.updateScrollback(bar);
  }

  /**
   * Where the screen sits in the scrollback: its first line's index, and how
   * many lines there are, screen included. Null before the engine runs.
   */
  scrollPosition(): { top: number; total: number; rows: number } | null {
    const bar = this.host?.scrollbar();
    return bar ? { top: bar.offset, total: bar.total, rows: bar.len } : null;
  }

  /**
   * Reads the screen `lines` away (negative: older) without showing it: the
   * viewport moves there and straight back. `read` gets that screen and its
   * first line's index; null when the viewport could not move.
   */
  readScrolled<T>(
    lines: number,
    read: (state: RenderState, top: number) => T,
  ): T | null {
    const host = this.host;
    const before = host?.scrollbar()?.offset;
    if (!host || before === undefined || !lines) return null;
    host.scrollViewport(lines);
    const top = host.scrollbar()?.offset ?? before;
    try {
      const state = top === before ? null : host.renderState(true);
      return state ? read(state, top) : null;
    } finally {
      if (top !== before) host.scrollViewport(before - top);
      this.stateGeneration++;
    }
  }

  scrollToTop() {
    this.scrollLines(-(this.host?.scrollbar()?.total ?? 0));
  }

  scrollToBottom() {
    this.scrollLines(this.host?.scrollbar()?.total ?? 0);
  }

  /**
   * The visible screen, in xterm's buffer shape. As in xterm, each screen
   * (normal, alternate) keeps one identity while its contents change.
   */
  get buffer() {
    return {
      active: this.alternate() ? this.alternateBuffer : this.normalBuffer,
    };
  }

  private alternate() {
    const modes = this.privateModes;
    return modes.has(47) || modes.has(1047) || modes.has(1049);
  }

  private normalBuffer = this.screenBuffer("normal");
  private alternateBuffer = this.screenBuffer("alternate");

  private screenBuffer(type: "normal" | "alternate") {
    const state = () => this.currentRenderState();
    const bar = () => this.host?.scrollbar() ?? null;
    const viewportY = () => bar()?.offset ?? 0;
    const line = (y: number): TerminalBufferLine | undefined => {
      const row = y - viewportY();
      if (row < 0 || row >= this.rows) return undefined;
      const screen = state();
      if (!screen)
        return textLine([...this.textScreen.rowText(row)], this.cols);
      return row < screen.rows ? stateLine(screen, row) : undefined;
    };
    const rows = () => this.rows;
    return {
      type,
      get viewportY() {
        return viewportY();
      },
      get baseY() {
        const scroll = bar();
        return scroll ? Math.max(0, scroll.total - scroll.len) : 0;
      },
      get length() {
        return bar()?.total ?? rows();
      },
      get cursorX() {
        return state()?.cursor?.col ?? 0;
      },
      get cursorY() {
        return state()?.cursor?.row ?? 0;
      },
      getLine: line,
    };
  }

  // Links: xterm's provider contract on top of the canvas.

  registerLinkProvider(provider: TerminalLinkProvider): Disposable {
    return this.links.register(provider);
  }

  /** The 1-based buffer cell under a pointer, or null off the grid. */
  private linkCell(event: MouseEvent) {
    const host = this.host;
    if (!host || this.scrollState?.y) return null;
    const cell = host.positionToCell(event);
    if (cell.row < 0 || cell.row >= this.rows) return null;
    return { x: cell.col + 1, y: this.buffer.active.viewportY + cell.row + 1 };
  }

  /** One underline under the hovered row's part of the link. */
  private underline(link: TerminalLink) {
    const bounds = this.screenBounds();
    const rect = this.element.getBoundingClientRect();
    const scale = rect.width / (this.element.offsetWidth || rect.width || 1);
    const cellW = bounds.width / this.cols / scale;
    const cellH = bounds.height / this.rows / scale;
    const top = this.buffer.active.viewportY;
    const style = this.linkUnderline.style;
    const row = link.range.start.y - 1 - top;
    const endRow = link.range.end.y - 1 - top;
    const startX = link.range.start.x - 1;
    const endX = endRow === row ? link.range.end.x : this.cols;
    style.left = `${(bounds.left - rect.left) / scale + startX * cellW}px`;
    style.top = `${(bounds.top - rect.top) / scale + (row + 1) * cellH - 1}px`;
    style.width = `${(endX - startX) * cellW}px`;
    this.linkUnderline.hidden = false;
    this.screen.style.cursor = "pointer";
  }

  private bindEvents() {
    const { signal } = this.abort;
    const capture = { capture: true, signal };
    // Thyra's handler sees keys before restty's window listener.
    const onKey = (event: KeyboardEvent) => {
      if (this.keyHandler && this.keyHandler(event) === false)
        event.stopPropagation();
    };
    this.element.addEventListener("keydown", onKey, capture);
    this.element.addEventListener("keyup", onKey, capture);
    this.screen.addEventListener(
      "pointermove",
      (event) => {
        if (event.pointerType === "touch" || this.scrollState?.y) return;
        if (event.buttons === 0) {
          this.links.move(event);
          this.showHyperlink(event);
        } else this.links.leave(event);
      },
      { signal },
    );
    this.screen.addEventListener(
      "pointerleave",
      (event) => this.links.leave(event),
      { signal },
    );
    this.screen.addEventListener(
      "pointerdown",
      (event) => {
        this.pointerDown = { x: event.clientX, y: event.clientY };
      },
      capture,
    );
    this.screen.addEventListener(
      "pointercancel",
      () => {
        this.pointerDown = null;
      },
      { signal },
    );
    this.screen.addEventListener(
      "pointerup",
      (event) => {
        const down = this.pointerDown;
        this.pointerDown = null;
        const link = this.links.hovered;
        if (
          this.scrollState?.y ||
          event.button !== 0 ||
          !down ||
          Math.hypot(event.clientX - down.x, event.clientY - down.y) > 4 ||
          this.hasSelection()
        )
          return;
        // A wheel can retire hover without another pointermove before
        // the click. Look up that cell on the newly snapped viewport.
        // Native OSC 8 links already have their own pointerup handler.
        const cell = this.pointerCell(event);
        if (cell && this.host?.linkUri(cell.row, cell.col)) return;
        if (link) link.activate(event, link.text);
        else this.links.activateAt(event);
      },
      { signal },
    );
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    fontListeners.delete(this.reloadFonts);
    this.abort.abort();
    this.preEngineInput.abort();
    this.links.dispose();
    this.runtime?.lifecycle.destroy();
    this.runtime = null;
    this.host = null;
    this.element.remove();
  }
}

function textLine(chars: string[], cols: number): TerminalBufferLine {
  const cell = (x: number): TerminalBufferCell | undefined =>
    x < 0 || x >= cols
      ? undefined
      : {
          getChars: () => chars[x] ?? "",
          getCode: () => chars[x]?.codePointAt(0) ?? 0,
          getWidth: () => 1,
          isBold: () => false,
          isItalic: () => false,
          isDim: () => false,
          isInverse: () => false,
          isUnderline: () => false,
          foreground: () => "",
          background: () => "",
        };
  return {
    length: cols,
    isWrapped: false,
    getCell: cell,
    translateToString(trimRight = false, start = 0, end = cols) {
      const text = chars
        .slice(start, end)
        .join("")
        .padEnd(end - start, " ");
      return trimRight ? text.trimEnd() : text;
    },
  };
}

/** One row of an engine render state (also a headless snapshot). */
export function stateLine(state: RenderState, row: number): TerminalBufferLine {
  const { cols } = state;
  const base = row * cols;
  const chars = (x: number) => {
    const index = base + x;
    const code = state.codepoints?.[index] ?? 0;
    if (!code) return "";
    const extra = state.graphemeLen?.[index] ?? 0;
    if (!extra || !state.graphemeOffset || !state.graphemeBuffer)
      return String.fromCodePoint(code);
    const offset = state.graphemeOffset[index] ?? 0;
    return String.fromCodePoint(
      code,
      ...state.graphemeBuffer.subarray(offset, offset + extra),
    );
  };
  const width = (x: number) => {
    const wide = state.wide?.[base + x] ?? 0;
    return wide === 1 ? 2 : wide === 2 ? 0 : 1;
  };
  const color = (bytes: Uint8Array | null, x: number) => {
    if (!bytes) return "";
    const at = (base + x) * 4;
    return `rgb(${bytes[at]} ${bytes[at + 1]} ${bytes[at + 2]})`;
  };
  const style = (x: number) => state.styleFlags?.[base + x] ?? 0;
  return {
    length: cols,
    isWrapped: false,
    getCell: (x) =>
      x < 0 || x >= cols
        ? undefined
        : {
            getChars: () => chars(x),
            getCode: () => state.codepoints?.[base + x] ?? 0,
            getWidth: () => width(x),
            isBold: () => (style(x) & STYLE_BOLD) !== 0,
            isItalic: () => (style(x) & STYLE_ITALIC) !== 0,
            isDim: () => (style(x) & STYLE_FAINT) !== 0,
            isInverse: () => (style(x) & STYLE_INVERSE) !== 0,
            isUnderline: () => (style(x) & STYLE_UNDERLINE) !== 0,
            foreground: () => color(state.fgBytes, x),
            background: () => color(state.bgBytes, x),
          },
    translateToString(trimRight = false, start = 0, end = cols) {
      let text = "";
      for (let x = Math.max(0, start); x < Math.min(cols, end); x++) {
        if (width(x) === 0) continue;
        text += chars(x) || " ";
      }
      return trimRight ? text.trimEnd() : text;
    },
  };
}
