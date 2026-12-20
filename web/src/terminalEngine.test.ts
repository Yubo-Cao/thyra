import { expect, test } from "bun:test";
import { createHeadlessTerminal } from "restty/headless";
import {
  createResttyRuntime,
  createResttyRuntimeSession,
} from "restty/internal/runtime";
import { terminalFontOptions } from "./appearance";
import { type RenderState, stateLine, TerminalEngine } from "./terminalEngine";
import { headlessTerminal } from "./terminalEngine.fixture";

test("reverse-video cells report inverse independently of dim", async () => {
  const terminal = await headlessTerminal(10, 1);
  try {
    terminal.write("\x1b[7mA\x1b[27;2mB\x1b[7mC\x1b[0mD");
    const line = terminal.line(0);
    expect([0, 1, 2, 3].map((col) => line.getCell(col)?.isInverse())).toEqual([
      true,
      false,
      true,
      false,
    ]);
    expect([0, 1, 2, 3].map((col) => line.getCell(col)?.isDim())).toEqual([
      false,
      true,
      true,
      false,
    ]);
  } finally {
    terminal.dispose();
  }
});

test("screen bounds use fractional width, with a fallback for an unsized canvas", () => {
  const originalDOMRect = Object.getOwnPropertyDescriptor(
    globalThis,
    "DOMRect",
  );
  Object.defineProperty(globalThis, "DOMRect", {
    configurable: true,
    value: class {
      constructor(
        public left: number,
        public top: number,
        public width: number,
        public height: number,
      ) {}
    },
  });
  try {
    const rect = { left: 10, top: 20, width: 601, height: 1000 };
    const screen = {
      style: { width: "300.5px" },
      offsetWidth: 301,
      getBoundingClientRect: () => rect,
    };
    const engine = {
      cols: 5,
      rows: 4,
      screen,
      cellSize: () => ({ width: 60.1, height: 15 }),
    };
    const screenBounds = TerminalEngine.prototype.screenBounds.bind(engine);
    expect(screenBounds()).toMatchObject({
      left: 10,
      top: 20,
      width: 601,
      height: 120,
    });

    screen.style.width = "";
    rect.width = 602;
    expect(screenBounds().height).toBe(120);

    rect.width = 0;
    expect(screenBounds()).toMatchObject({ width: 0, height: 0 });
  } finally {
    if (originalDOMRect) {
      Object.defineProperty(globalThis, "DOMRect", originalDOMRect);
    } else {
      Reflect.deleteProperty(globalThis, "DOMRect");
    }
  }
});

test("UI scale changes the Retina grid in a fixed-size terminal viewport", async () => {
  const font = await Bun.file(
    new URL(
      "../public/assets/fonts/maple-mono-nf-cn/400/b008bd5b4b.woff2",
      import.meta.url,
    ),
  ).arrayBuffer();
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { devicePixelRatio: 2 },
  });
  try {
    const canvas = {
      width: 1600,
      height: 1000,
    } as HTMLCanvasElement;
    const options = terminalFontOptions(false, 105);
    // Load real cell metrics without starting a browser renderer.
    const runtime = createResttyRuntime({
      mount: { canvas, session: createResttyRuntimeSession() },
      terminal: {
        fontSize: options.fontSize,
        fontSizeMode: "em",
        attachCanvasEvents: false,
        attachWindowEvents: false,
      },
    }) as ReturnType<typeof createResttyRuntime> & {
      host: {
        grid(): { cols: number; rows: number };
        setLineHeight(value: number): void;
      };
    };
    runtime.host.setLineHeight(options.lineHeight);
    await runtime.terminal.setFonts([font]);
    const before = runtime.host.grid();
    expect(before.cols).toBeGreaterThan(0);
    expect(before.rows).toBeGreaterThan(0);

    runtime.terminal.setFontSize(terminalFontOptions(false, 110).fontSize);
    const after = runtime.host.grid();
    expect(after.cols).toBeLessThan(before.cols);
    expect(after.rows).toBeLessThan(before.rows);

    runtime.terminal.setFontSize(options.fontSize);
    expect(runtime.host.grid()).toEqual(before);
  } finally {
    if (originalWindow) {
      Object.defineProperty(globalThis, "window", originalWindow);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }
});

test("repeated fits preserve canvas pixels and links until the physical grid changes", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const viewport = { devicePixelRatio: 2 };
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: viewport,
  });
  try {
    const grid = { cols: 80, rows: 24, dpr: 2, cellW: 16, cellH: 32 };
    const screen = {
      width: 1280,
      height: 768,
      style: { removeProperty() {}, width: "", height: "" },
    };
    let clears = 0;
    let invalidations = 0;
    const engine = Object.assign(Object.create(TerminalEngine.prototype), {
      screen,
      cols: 80,
      rows: 24,
      stateGeneration: 0,
      host: { grid: () => grid },
      proposeSize: () => ({ cols: 80, rows: 24 }),
      links: { refresh: () => invalidations++ },
      resizeEmitter: { fire: () => {} },
      runtime: {
        interaction: {
          resize(cols: number, rows: number) {
            clears++;
            Object.assign(grid, { cols, rows, dpr: viewport.devicePixelRatio });
            screen.width = cols * grid.cellW;
            screen.height = rows * grid.cellH;
          },
        },
      },
    }) as TerminalEngine;
    engine.fit();
    engine.resize(80, 24);
    engine.fit();
    expect(screen.style.width).toBe("640px");
    expect(clears).toBe(0);
    expect(invalidations).toBe(0);
    grid.cellW = 17;
    engine.fit();
    expect(clears).toBe(1);
    viewport.devicePixelRatio = 1;
    engine.resize(80, 24);
    expect(clears).toBe(2);
    engine.resize(90, 24);
    engine.resize(90, 24);
    expect(clears).toBe(3);
    expect(invalidations).toBe(1);
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("modes cut between two writes still switch the screen", () => {
  const engine = Object.assign(Object.create(TerminalEngine.prototype), {
    privateModes: new Set<number>(),
    modeTail: "",
  }) as TerminalEngine;
  const modes = (engine as unknown as { privateModes: Set<number> })
    .privateModes;
  const write = (text: string) =>
    (engine as unknown as { trackModes(text: string): void }).trackModes(text);
  write("out\x1b[?10");
  write("49h\x1b");
  expect([...modes]).toEqual([1049]);
  write("[?1h\x1b[");
  write("?1049l");
  expect([...modes]).toEqual([1]);
  expect(engine.modes.applicationCursorKeysMode).toBe(true);
  write("\x1b");
  write("c");
  expect(modes.size).toBe(0);
});

test("a read beyond the screen leaves the engine where it was, still following output", async () => {
  const core = await createHeadlessTerminal({
    cols: 12,
    rows: 3,
    replay: false,
  });
  const exports = (
    core.wasm as unknown as {
      exports: Record<string, (handle: number) => number>;
    }
  ).exports;
  const scrollbar = () => ({
    total: exports.restty_scrollbar_total!(core.handle),
    offset: exports.restty_scrollbar_offset!(core.handle),
    len: exports.restty_scrollbar_len!(core.handle),
  });
  const engine = Object.assign(Object.create(TerminalEngine.prototype), {
    stateGeneration: 0,
    links: { refresh() {} },
    host: {
      scrollbar,
      scrollViewport: (lines: number) => core.scrollViewport(lines),
      renderState: () => core.getRenderState(),
      selection: () => null,
    },
  }) as TerminalEngine;
  try {
    core.write(Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\r\n"));
    const first = (state: RenderState, top: number) =>
      [top, stateLine(state, 0).translateToString(true)] as const;
    expect(engine.scrollPosition()).toEqual({ top: 7, total: 10, rows: 3 });
    expect(engine.readScrolled(-3, first)).toEqual([4, "line 4"]);
    expect(engine.readScrolled(3, first)).toBeNull();
    expect(engine.scrollPosition()?.top).toBe(7);
    core.write("\r\nline 10");
    expect(engine.scrollPosition()).toEqual({ top: 8, total: 11, rows: 3 });
    engine.scrollLines(-5);
    expect(engine.readScrolled(-9, first)).toEqual([0, "line 0"]);
    expect(engine.readScrolled(9, first)).toEqual([8, "line 8"]);
    core.write("\r\nline 11");
    expect(engine.scrollPosition()).toEqual({ top: 3, total: 12, rows: 3 });
  } finally {
    core.dispose();
  }
});

test("scrolling keeps a selection on its text", () => {
  let offset = 10;
  let selection = {
    anchor: { row: 1, col: 2 },
    focus: { row: 2, col: 5 },
    dragging: false,
  };
  const engine = Object.assign(Object.create(TerminalEngine.prototype), {
    stateGeneration: 0,
    links: { refresh() {} },
    host: {
      scrollbar: () => ({ total: 20, offset, len: 5 }),
      scrollViewport: (lines: number) => {
        offset = Math.max(0, Math.min(15, offset + lines));
      },
      selection: () => selection,
      select: (
        anchor: typeof selection.anchor,
        focus: typeof selection.focus,
      ) => {
        selection = { anchor, focus, dragging: false };
      },
    },
  }) as TerminalEngine;
  engine.scrollLines(-3);
  expect(selection.anchor).toEqual({ row: 4, col: 2 });
  expect(selection.focus).toEqual({ row: 5, col: 5 });
  engine.scrollLines(100);
  expect(offset).toBe(15);
  expect(selection.anchor.row).toBe(-4);
});
