import { expect, test } from "bun:test";
import { createHeadlessTerminal } from "restty/headless";
import {
  createResttyRuntime,
  createResttyRuntimeSession,
} from "restty/internal/runtime";
import { terminalFontOptions } from "./appearance";
import { type RenderState, stateLine, TerminalEngine } from "./terminalEngine";
import { headlessTerminal } from "./terminalEngine.fixture";
import { parseHistoryRows } from "./terminalScrollOverscan";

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

test("a sibling pane growing WASM memory cannot blank a cached trailing row", () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  let reads = 0;
  const engine = Object.assign(Object.create(TerminalEngine.prototype), {
    stateGeneration: 1,
    host: {
      renderState() {
        reads++;
        return { codepoints: new Uint32Array(memory.buffer, 0, 1) };
      },
    },
  }) as TerminalEngine;
  engine.currentRenderState()!.codepoints![0] = 65;
  expect(engine.currentRenderState()!.codepoints![0]).toBe(65);
  expect(reads).toBe(1);
  memory.grow(1);
  expect(engine.currentRenderState()!.codepoints![0]).toBe(65);
  expect(reads).toBe(2);
});

test("presentation is synchronous and reuses one object without polling WASM on GPU replays", () => {
  let reads = 0;
  let offset = 15;
  const modes = new Set<number>();
  const engine = Object.assign(Object.create(TerminalEngine.prototype), {
    stateGeneration: 0,
    rows: 5,
    screen: { style: {} },
    privateModes: modes,
    links: { refresh() {} },
    host: {
      grid: () => {
        reads++;
        return { dpr: 1.25 };
      },
      scrollbar: () => {
        reads++;
        return { total: 20, offset, len: 5 };
      },
      scrollViewport: (lines: number) => {
        offset += lines;
      },
      selection: () => null,
      setScroll() {},
    },
  }) as TerminalEngine;
  const shared = engine.scrollPresentation();
  const commits: number[][] = [];
  const listener = engine.onScrollPresentation((state) => {
    expect(state).toBe(shared);
    commits.push([state.backRows, state.y, state.top, state.end, state.dpr]);
  });
  engine.scrollLines(-3);
  const before = reads;
  engine.setScroll(-40, 0, 5);
  engine.setScroll(-3, 1, 4);
  engine.setScroll(0);
  expect(reads).toBe(before);
  modes.add(1049);
  engine.scrollLines(1);
  expect(commits).toEqual([
    [3, 0, 0, 5, 1.25],
    [3, -40, 0, 5, 1.25],
    [3, -3, 1, 4, 1.25],
    [3, 0, 0, 5, 1.25],
    [0, 0, 0, 5, 1.25],
  ]);
  listener.dispose();
  engine.setScroll(10);
  expect(commits).toHaveLength(5);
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

// Exercise the installed patch and real WASM/font pipeline. Only the GPU
// driver is a recorder; the render loop, both cell passes, instance batches,
// uniform updates and scissor calls are restty's own.
test.each(["webgl2", "webgpu"] as const)(
  "%s replays a clipped scroll without WASM or instance writes",
  async (renderer) => {
    const gl = renderer === "webgl2";
    const scissors: number[][] = [];
    const offsets: number[][] = [];
    const shaders: string[] = [];
    const draws: number[][] = [];
    const instances: Float32Array[] = [];
    let uploads = 0;
    let now = 1000;
    let raf: FrameRequestCallback | null = null;
    let clipping = false;
    let clipWidth = Infinity;
    let clipHeight = Infinity;
    const scissor = (...rect: number[]) => {
      const [x, y, width, height] = rect;
      expect(rect.every((n) => Number.isSafeInteger(n) && n >= 0)).toBe(true);
      expect(x + width).toBeLessThanOrEqual(Math.min(canvas.width, clipWidth));
      expect(y + height).toBeLessThanOrEqual(
        Math.min(canvas.height, clipHeight),
      );
      if (gl) expect(clipping).toBe(true);
      scissors.push(rect);
    };
    const commands = new Proxy<Record<string, unknown>>(
      {
        SCISSOR_TEST: 0xc11,
        get drawingBufferWidth() {
          return Math.min(canvas.width, clipWidth);
        },
        get drawingBufferHeight() {
          return Math.min(canvas.height, clipHeight);
        },
        clear: () => expect(clipping).toBe(false),
        enable: (cap: number) => {
          if (cap === 0xc11) clipping = true;
        },
        disable: (cap: number) => {
          if (cap === 0xc11) clipping = false;
        },
        getUniformLocation: (_: unknown, name: string) => name,
        shaderSource: (_: unknown, source: string) => shaders.push(source),
        createShaderModule: ({ code }: { code: string }) => shaders.push(code),
        createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
        createBuffer: ({ size }: { size?: number } = {}) => ({
          getMappedRange: () => new ArrayBuffer(size ?? 0),
          unmap() {},
        }),
        createTexture: () => ({ createView: () => ({}) }),
        getCurrentTexture: () => ({
          width: Math.min(canvas.width, clipWidth),
          height: Math.min(canvas.height, clipHeight),
          createView: () => ({}),
        }),
        bufferSubData: (_: unknown, _offset: number, data: Float32Array) => {
          instances.push(data);
          uploads++;
        },
        uniform2f: (loc: string, x: number, y: number) => {
          if (loc === "u_scroll") offsets.push([x, y]);
        },
        scissor,
        setScissorRect: scissor,
        drawArraysInstanced: (
          _: unknown,
          first: number,
          count: number,
          instances: number,
        ) => draws.push([first, count, instances]),
        draw: (count: number, instances: number, first: number) =>
          draws.push([first, count, instances]),
      },
      {
        get(target, key: string) {
          return key === "then" ? undefined : (target[key] ?? (() => ({})));
        },
      },
    );
    commands.createCommandEncoder = () => ({
      beginRenderPass: () => commands,
      finish() {},
    });
    commands.queue = {
      writeTexture() {},
      submit() {},
      writeBuffer(_: unknown, _offset: number, array: Float32Array) {
        if (
          array.length === 8 &&
          array[0] === canvas.width &&
          array[1] === canvas.height
        )
          offsets.push([array[2], array[3]]);
        else {
          instances.push(array);
          uploads++;
        }
      },
    };
    const canvas = {
      width: 500,
      height: 500,
      getBoundingClientRect: () => ({ width: 400, height: 400 }),
      getContext: () => commands,
      style: {},
    } as unknown as HTMLCanvasElement;
    const session = createResttyRuntimeSession();
    const wasm = await session.getWasm();
    let updates = 0;
    const update = wasm.renderUpdate.bind(wasm);
    wasm.renderUpdate = (handle: number) => {
      updates++;
      return update(handle);
    };
    const font = await Bun.file(
      new URL(
        "../public/assets/fonts/maple-mono-nf-cn/400/b008bd5b4b.woff2",
        import.meta.url,
      ),
    ).arrayBuffer();
    const globals = {
      window: { devicePixelRatio: 1.25 },
      performance: { now: () => now },
      requestAnimationFrame: (fn: FrameRequestCallback) => {
        raf = fn;
        return 1;
      },
      cancelAnimationFrame() {
        raf = null;
      },
      navigator: {
        gpu: {
          getPreferredCanvasFormat: () => "rgba8unorm",
          requestAdapter: async () => ({ requestDevice: async () => commands }),
        },
      },
      GPUBufferUsage: { VERTEX: 1, COPY_DST: 2, UNIFORM: 4 },
      GPUTextureUsage: {
        TEXTURE_BINDING: 1,
        COPY_DST: 2,
        COPY_SRC: 4,
        RENDER_ATTACHMENT: 8,
      },
    };
    const saved = Object.getOwnPropertyDescriptors(globalThis);
    try {
      for (const [key, value] of Object.entries(globals))
        Object.defineProperty(globalThis, key, { configurable: true, value });
      const runtime = createResttyRuntime({
        mount: { canvas, session },
        terminal: {
          renderer,
          fonts: [font],
          showResizeOverlay: false,
          nativeScrollbar: false,
          theme: {
            colors: { background: { r: 12, g: 24, b: 36 }, palette: [] },
            raw: {},
          },
          attachCanvasEvents: false,
          attachWindowEvents: false,
          autoResize: false,
        },
      }) as ReturnType<typeof createResttyRuntime> & {
        host: {
          grid(): { cellH: number; cellW: number };
          onBeforeRender(fn: (at: number) => void): void;
          onRender(fn: () => void): () => void;
          requestFrame(): void;
          setPreedit: TerminalEngine["setPreedit"];
          select(
            anchor: { row: number; col: number },
            focus: { row: number; col: number },
          ): void;
          clearSelection(): void;
          setScroll: TerminalEngine["setScroll"];
          setCursorHidden: TerminalEngine["setCursorHidden"];
        };
      };
      await runtime.lifecycle.init();
      runtime.interaction.resize(8, 10);
      const { host } = runtime;
      const { cellH, cellW } = host.grid();
      const rows = parseHistoryRows("\x1b[1;44mABC\x1b[42mD", 8, {});
      const frame = () => {
        scissors.length =
          offsets.length =
          draws.length =
          instances.length =
          uploads =
          updates =
            0;
        now += 8;
        host.requestFrame();
        const run = raf!;
        raf = null;
        run(now);
        expect(raf).toBeNull();
        expect(clipping).toBe(false);
        return draws.reduce((n, d) => n + d[2], 0);
      };
      try {
        expect(runtime.render.getBackend()).toBe(renderer);
        expect(
          shaders.filter((s) =>
            s.includes(gl ? "u_scroll" : "uniforms.scroll"),
          ),
        ).toHaveLength(gl ? 2 : 3);
        now += 200;
        let y = 8;
        let full = false;
        let end = 8;
        host.onBeforeRender((at) => {
          expect(at).toBe(now);
          host.setScroll(y, full ? 0 : 2, full ? 10 : end, rows);
        });
        const visible = frame();
        expect(uploads).toBeGreaterThan(0);
        expect(updates).toBe(1);
        expect(draws.some((d) => d[0] === 12)).toBe(true);
        // An opaque WASM cell doesn't require its own background quad.
        // The colored edge spans are three cells and one cell respectively.
        const backgrounds = instances.find(
          (data) => data[1] === -cellH && data[3] === cellH,
        );
        expect(backgrounds).toHaveLength(2 * 8);
        expect(backgrounds?.[2]).toBe(3 * cellW);
        expect(backgrounds?.[10]).toBe(cellW);
        expect(instances.some((data) => data.length >= 80 * 8)).toBe(false);
        y = 5;
        expect(frame()).toBe(visible);
        expect(updates).toBe(0);
        expect(uploads).toBe(0);
        expect(offsets[0]).toEqual([5, 5 + 2 * cellH]);
        expect(
          scissors.map(([, origin, , h]) => [
            gl ? canvas.height - origin - h : origin,
            h,
          ]),
        ).toEqual([
          [0, 2 * cellH],
          [8 * cellH, 2 * cellH],
          [2 * cellH + 5, 6 * cellH - 5],
          [2 * cellH, 5],
        ]);
        // A static cursor must not force a periodic WASM rebuild mid-glide.
        now += 1000;
        y = 4;
        expect(frame()).toBe(visible);
        expect(uploads).toBe(0);
        expect(updates).toBe(0);
        const engine = Object.assign(Object.create(TerminalEngine.prototype), {
          host,
          cursorHidden: false,
        }) as TerminalEngine;
        engine.setCursorHidden(true);
        expect(raf).not.toBeNull();
        expect(frame()).toBeLessThan(visible);
        expect(updates).toBe(1);
        engine.setCursorHidden(true);
        expect(raf).toBeNull();
        expect(frame()).toBe(0);
        engine.setCursorHidden(false);
        expect(frame()).toBe(visible);
        // The echo listener can release a cursor during the draw that
        // acknowledges input. The same draw must rebuild and show it.
        const release = host.onRender(() => engine.setCursorHidden(false));
        engine.setCursorHidden(true);
        expect(frame()).toBe(visible);
        expect(updates).toBe(1);
        expect(raf).toBeNull();
        release();
        const tickKitty = wasm.tickKittyAnimations;
        wasm.tickKittyAnimations = () => true;
        y = 3;
        frame();
        expect(updates).toBe(1);
        expect(uploads).toBeGreaterThan(0);
        wasm.tickKittyAnimations = tickKitty;
        y = -3;
        frame();
        expect(offsets[0]).toEqual([-3, -3 - 2 * cellH]);
        expect(updates).toBe(1);
        full = true;
        for (let i = 1; i <= cellH; i++) {
          y = -i;
          expect(frame()).toBeGreaterThan(0);
          expect(offsets[0]).toEqual([y, y]);
          expect(scissors).toEqual([[0, 0, canvas.width, canvas.height]]);
          expect(draws.every(([first]) => first === 6)).toBe(true);
          expect(uploads).toBe(0);
          expect(updates).toBe(0);
        }
        y = 0;
        frame();
        expect(scissors).toEqual([[0, 0, canvas.width, canvas.height]]);
        expect(updates).toBe(0);
        // Force a drawable smaller than the grid during a fractional resize.
        // No overlapping or uncovered device pixels at either band boundary.
        full = false;
        clipWidth = canvas.width - 1;
        for (clipHeight of [cellH - 1, 8 * cellH - 1, canvas.height - 1]) {
          for (y of [-cellH, -0.8, 0, 1.25, 5.5, cellH]) {
            frame();
            let at = 0;
            for (const [x, origin, width, height] of scissors.sort(
              (a, b) => a[1] - b[1],
            )) {
              expect([x, origin, width]).toEqual([0, at, clipWidth]);
              at += height;
            }
            expect(at).toBe(clipHeight);
          }
        }
        clipWidth = clipHeight = Infinity;
        end = 11;
        frame();
        expect(scissors).toEqual([[0, 0, canvas.width, canvas.height]]);
        end = 8;
        frame();
        for (const change of [
          () => host.select({ row: 0, col: 1 }, { row: 0, col: 3 }),
          () => host.clearSelection(),
          () => host.setPreedit({ row: 0, col: 2 }, true),
          () => host.setPreedit(null, false),
          () =>
            runtime.terminal.applyTheme({
              colors: {
                background: { r: 50, g: 40, b: 30 },
                palette: [{ r: 70, g: 60, b: 50 }],
              },
              raw: {},
            }),
          () => runtime.terminal.setFontSize(15),
          () => {
            globals.window.devicePixelRatio = 1.5;
            runtime.interaction.resize(8, 10);
          },
          () => runtime.interaction.resize(9, 11),
        ]) {
          change();
          expect(raf).not.toBeNull();
          y--;
          frame();
          expect(updates).toBeGreaterThan(0);
        }
      } finally {
        runtime.lifecycle.destroy();
      }
    } finally {
      for (const key of Object.keys(globals)) {
        if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  },
);
