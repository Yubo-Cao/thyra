import { expect, test } from "bun:test";
import {
  createResttyRuntime,
  createResttyRuntimeSession,
} from "restty/internal/runtime";
import { terminalFontOptions } from "./appearance";
import { TerminalEngine } from "./terminalEngine";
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
