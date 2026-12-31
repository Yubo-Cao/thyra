import { expect, jest, test } from "bun:test";
import {
  KEY_ALT,
  KEY_CTRL,
  KEY_SHIFT,
  type TerminalKey,
} from "../../shared/terminalKey";
import { headlessTerminal } from "./terminalEngine.fixture";
import type { TerminalEngine, TerminalBufferLine } from "./terminalEngine";
import {
  createEchoAcks,
  installTerminalEcho,
  terminalCells,
} from "./terminalEcho";
import {
  predictiveEchoModeNow,
  setPredictiveEchoMode,
} from "./predictiveEchoPreferences";

async function fixture({
  alternate = false,
  mouse = false,
  dpr = 1,
  scale = 1,
  proportional = false,
} = {}) {
  const vt = await headlessTerminal(80, 24);
  const controller = new AbortController();
  const previous = predictiveEchoModeNow();
  type Span = {
    className: string;
    textContent: string;
    firstChild?: { nodeValue: string };
    style: Record<string, string>;
  };
  let render = () => {};
  let selection = () => {};
  const hidden: boolean[] = [];
  const status = {
    visible: false,
    marked: false,
    selected: false,
    created: 0,
    reads: 0,
    writes: 0,
    undrawn: false,
    requests: 0,
    preedit: null as unknown,
  };
  const spans: Span[] = [];
  const preview = {
    className: "",
    style: {} as Record<string, string>,
    classList: {
      toggle(_: string, late: boolean) {
        status.marked = late;
      },
    },
    setAttribute() {},
    remove() {
      status.visible = false;
    },
    append(next: Span) {
      spans.push(next);
    },
  };
  const of = (name: string) =>
    status.visible
      ? spans.filter(({ className }) => className === "terminal-echo-" + name)
      : [];
  const text = (name = "text") =>
    of(name)
      .map(({ textContent }) => textContent)
      .join("");
  const at = (span?: Span) =>
    span &&
    /translate\(([\d.]+)px,([\d.]+)px\)/
      .exec(span.style.transform!)!
      .slice(1)
      .map((v, k) => Number(v) / (k ? 18 : 8));
  const event = () => ({ dispose() {} });
  const term = {
    cols: 80,
    cssFontFamily: "TestMono",
    element: {
      getBoundingClientRect: () => ({ left: 0, top: 0 }),
      ownerDocument: {
        defaultView: { devicePixelRatio: dpr },
        createElement: (tag: string) => {
          if (tag === "div") return preview;
          if (tag === "canvas")
            return {
              getContext: () => ({
                measureText: (s: string) => ({
                  width: s.length * (proportional && s[0] === "i" ? 5 : 8.4),
                }),
              }),
            };
          status.created++;
          const span: Span & { remove(): void } = {
            style: new Proxy({} as Record<string, string>, {
              set(target, key: string, value: string) {
                status.writes++;
                target[key] = value;
                return true;
              },
            }),
            className: "",
            get textContent() {
              return this.firstChild?.nodeValue ?? "";
            },
            set textContent(text: string) {
              this.firstChild = { nodeValue: text };
            },
            remove() {
              spans.splice(spans.indexOf(span), 1);
            },
          };
          return span;
        },
      },
      append() {
        status.visible = true;
      },
    },
    textarea: Object.assign(new EventTarget(), {
      selectionStart: 0,
      selectionEnd: 0,
    }),
    screen: {
      style: { width: "640px" },
      getBoundingClientRect() {
        status.reads++;
        return { left: 4.2, top: 5.4, width: 640 * scale };
      },
    },
    options: { theme: {}, fontSize: 14 },
    cellSize: () => ({ width: dpr === 1 ? 8 : 8.25, height: 18 }),
    currentRenderState: vt.state,
    get undrawn() {
      return status.undrawn;
    },
    requestRender() {
      status.requests++;
    },
    modes: { mouseTrackingMode: mouse ? "drag" : "none" },
    buffer: {
      active: {
        type: alternate ? "alternate" : "normal",
        viewportY: 0,
        baseY: alternate ? 20 : 0,
        getLine: vt.line,
      },
    },
    hasSelection: () => status.selected,
    onSyncRender(fn: () => void) {
      render = fn;
      return event();
    },
    onResize: event,
    onScroll: event,
    onSelectionChange(fn: () => void) {
      selection = fn;
      return event();
    },
    setCursorHidden(value: boolean) {
      hidden.push(value);
    },
    setPreedit(cell: unknown, drawn: boolean) {
      status.preedit = { cell, drawn };
    },
  } as unknown as TerminalEngine;
  setPredictiveEchoMode("on");
  const echo = installTerminalEcho(term, () => "shell", controller.signal);
  return {
    echo,
    vt,
    hidden,
    term,
    status,
    preview,
    spans,
    of,
    at,
    text,
    render: () => render(),
    select() {
      status.selected = true;
      selection();
    },
    dispose() {
      controller.abort();
      setPredictiveEchoMode(previous);
      vt.dispose();
    },
  };
}

test("unified Grok echo clears the hint and preserves both walls when the input grows", async () => {
  const { echo, vt, at, of, text, status, dispose } = await fixture({
    alternate: true,
    mouse: true,
  });
  try {
    vt.write(
      "\x1b[?1049h\x1b[?1002h\x1b[?1006h\x1b[?2004h\x1b[20;1H" +
        "  ╭" +
        "─".repeat(74) +
        "╮\r\n" +
        "  │ ❯ Build anything" +
        " ".repeat(57) +
        "│\r\n" +
        "  ╰" +
        "─".repeat(60) +
        " Grok · Ask ──╯\r\n" +
        "  Shift+Tab:mode  │  Ctrl+c:cancel  [unified]\x1b[21;7H",
    );
    echo.data("hi");
    expect(status.visible).toBe(true);
    expect(text()).toBe("hi");
    expect(at(of("text")[0])).toEqual([6, 20]);
    expect(at(of("cursor")[0])).toEqual([8, 20]);
    echo.key({ key: "Enter", mods: KEY_SHIFT });
    echo.data("世界");
    expect(at(of("cursor")[0])).toEqual([10, 20]);
    expect(
      of("row")
        .filter((s) => s.textContent === "│")
        .map(at),
    ).toContainEqual([77, 20]);
    expect(
      of("row")
        .filter((s) => s.textContent === "│")
        .map(at),
    ).toContainEqual([2, 20]);
    expect(vt.line(20)?.getCell(77)?.getChars()).toBe("│");
  } finally {
    dispose();
  }
});

test("unified Grok wraps before the right pad and yields to the transcript and slash picker", async () => {
  const { echo, vt, at, of, status, render, dispose } = await fixture({
    alternate: true,
    mouse: true,
  });
  try {
    const frame = (input: string) =>
      "\x1b[20;1H  ╭" +
      "─".repeat(74) +
      "╮\r\n  │ ❯ " +
      input.padEnd(71) +
      "│\r\n  ╰" +
      "─".repeat(60) +
      " Grok · Ask ──╯\r\n  Shift+Tab:mode   [unified]";
    vt.write("\x1b[?1049h\x1b[?1002h" + frame("x".repeat(69)) + "\x1b[21;76H");
    echo.data("中");
    expect(at(of("cursor")[0])).toEqual([8, 20]);
    expect(at(of("text").at(-1))).toEqual([6, 20]);
    // A parked cursor inside the empty box is not evidence of focus.
    vt.write(
      frame("").replace("Shift+Tab:mode", "Space:prompt") + "\x1b[21;7H",
    );
    render();
    echo.data(" ");
    expect(status.visible).toBe(false);
    vt.write(
      "\x1b[18;1H    ❯ /tutorial       Quick tips" + frame("/") + "\x1b[21;8H",
    );
    render();
    echo.data("t");
    expect(status.visible).toBe(false);
  } finally {
    dispose();
  }
});

test.each([true, false])(
  "legacy Cursor input echoes at column four with a Grok footer (half blocks: %s)",
  async (edges) => {
    const { echo, vt, at, of, text, dispose } = await fixture();
    try {
      vt.write(
        "\x1b[20;1H " +
          (edges ? "▄".repeat(78) : "") +
          "\r\n  → \r\n " +
          (edges ? "▀".repeat(78) : "") +
          "\r\n  Grok 4.6 · 20% · example\x1b[21;5H",
      );
      echo.data("hi");
      expect(text()).toBe("hi");
      expect(at(of("text")[0])).toEqual([4, 20]);
      expect(at(of("cursor")[0])).toEqual([6, 20]);
    } finally {
      dispose();
    }
  },
);

test("hidden Claude cursor follows committed wide text across redraws and partial echoes", async () => {
  const { echo, vt, term, status, spans, of, at, text, render, dispose } =
    await fixture({ alternate: true, mouse: true });
  try {
    const rule = "─".repeat(80);
    vt.write(
      "\x1b[?1049h\x1b[?1002h\x1b[?25l\x1b[20;1H" +
        rule +
        "\r\n❯\u00a0你好\r\n  第二行\x1b[7m \x1b[0m\r\n" +
        rule +
        "\r\n  ? for shortcuts\x1b[24;1H",
    );
    expect(vt.mouseTracking()).toBe(true);
    echo.data("中文");
    expect(status.visible).toBe(true);
    expect(text()).toBe("中文");
    // Each wide glyph stands on its own cells.
    expect(of("text").map(at)).toEqual([
      [8, 21],
      [10, 21],
    ]);
    expect(at(of("cursor")[0])).toEqual([12, 21]);
    vt.write("\x1b[1;1Hstreaming");
    render();
    expect(status.visible).toBe(true);
    vt.write("\x1b[22;9H中\x1b[7m \x1b[0m");
    render();
    expect(text()).toBe("文");
    expect(at(of("cursor")[0])).toEqual([12, 21]);
    vt.write("\x1b[22;11H文\x1b[7m \x1b[0m");
    render();
    expect(status.visible).toBe(false);
    echo.key({ key: "Backspace", mods: 0 });
    // The deleted character and the program's own cursor are covered.
    expect(of("row").at(-1)!.style.width).toBe("24px");
    expect(at(of("cursor")[0])).toEqual([10, 21]);
    // Half a redraw is not the answer: only the old block is gone.
    vt.write("\x1b[22;13H ");
    render();
    expect(status.visible).toBe(true);
    vt.write("\x1b[22;11H\x1b[7m \x1b[0m ");
    render();
    expect(status.visible).toBe(false);

    // Shift+Enter: the box grows up by a row, its rule and text with it.
    echo.key({ key: "Enter", mods: KEY_SHIFT });
    echo.data("ab");
    expect(at(of("cursor")[0])).toEqual([4, 21]);
    const drawn = new Map<number, string>();
    for (const span of spans) {
      const [, y] = at(span)!;
      drawn.set(y!, (drawn.get(y!) ?? "") + span.textContent);
    }
    expect(drawn.get(18)).toBe(rule);
    expect(drawn.get(19)?.trimEnd()).toBe("❯\u00a0你好");
    expect(drawn.get(20)?.trimEnd()).toBe("  第二行中");
    expect(drawn.get(21)).toBe("ab");

    // Composing goes on after the text in flight, not at the old cursor.
    const compose = (type: string, data: string) =>
      term.textarea.dispatchEvent(
        Object.assign(new Event("composition" + type), { data }),
      );
    compose("start", "");
    compose("update", "nin");
    expect(text("draft")).toBe("nin");
    expect(at(of("draft")[0])).toEqual([4, 21]);
    expect(at(of("cursor")[0])).toEqual([7, 21]);
    expect(status.preedit).toMatchObject({
      cell: { row: 21, col: 4 },
      drawn: true,
    });
    // The page sends what was committed as the composition ends.
    echo.data("您");
    compose("end", "您");
    expect(of("draft")).toEqual([]);
    expect(text()).toEndWith("ab您");
    expect(status.preedit).toMatchObject({
      cell: { row: 21, col: 6 },
      drawn: false,
    });
  } finally {
    dispose();
  }
});

test("device-pixel edges, monospace runs, and frame-to-frame DOM reuse at 125%", async () => {
  const { echo, vt, hidden, status, preview, of, render, dispose } =
    await fixture({ dpr: 1.25 });
  try {
    vt.write("\x1b[4;1H$ ");
    echo.data("a");
    expect(preview.className).toBe("terminal-echo");
    expect(preview.style).toMatchObject({
      left: "4px",
      top: "5.6px",
      fontSize: "14.4px",
      fontFamily: "TestMono",
      lineHeight: "18px",
      fontVariantLigatures: "none",
    });
    const first = of("text")[0];
    const node = first.firstChild;
    const count = status.created;
    echo.data("bcd");
    expect(of("text")).toHaveLength(1);
    expect(of("text")[0]).toBe(first);
    expect(first.firstChild).toBe(node);
    expect(first.textContent).toBe("abcd");
    expect(Number.parseFloat(first.style.letterSpacing)).toBeCloseTo(-0.15);
    expect(status.created).toBe(count);
    expect(status.reads).toBe(1);
    const writes = status.writes;
    render();
    render();
    expect(status.writes).toBe(writes);
    expect(status.reads).toBe(1);
    echo.data("你好👩‍💻");
    expect(of("text").map((s) => s.textContent)).toEqual([
      "abcd",
      "你",
      "好",
      "👩‍💻",
    ]);
    for (const { style } of [...of("text"), ...of("row"), ...of("cursor")]) {
      const dimensions = [
        style.width,
        style.height,
        ...style.transform.match(/[\d.]+px/g)!,
      ];
      for (const v of dimensions) {
        const devicePixels = Number.parseFloat(v) * 1.25;
        expect(devicePixels).toBeCloseTo(Math.round(devicePixels));
      }
    }
    expect(hidden).toEqual([true]);
    expect(of("cursor")).toHaveLength(1);
    vt.write("abcd你好👩‍💻");
    render();
    expect(hidden).toEqual([true, false]);
    expect(of("text")).toHaveLength(0);
  } finally {
    dispose();
  }
});

test("follow-mode transforms snap screen edges and reject proportional ASCII runs", async () => {
  const dpr = 1.25;
  const scale = 0.8;
  const { echo, vt, preview, of, status, dispose } = await fixture({
    dpr,
    scale,
    proportional: true,
  });
  try {
    vt.write("\x1b[5;1H$ ");
    echo.data("Wi中");
    expect(of("text").map((s) => s.textContent)).toEqual(["W", "i", "中"]);
    expect(status.reads).toBe(1);
    const device = (value: string) => Number.parseFloat(value) * dpr * scale;
    expect(device(preview.style.left)).toBeCloseTo(5);
    expect(device(preview.style.top)).toBeCloseTo(7);
    const [first, second] = of("text");
    expect(device(first.style.width)).toBe(8);
    expect(device(second.style.width)).toBe(8);
    expect(first.style.transform).toBe("translate(17px,72px)");
    expect(second.style.transform).toBe("translate(25px,72px)");
  } finally {
    dispose();
  }
});

test("a parsed ack hands text and cursor over together on the GPU frame", async () => {
  const { echo, vt, hidden, status, of, text, render, dispose } =
    await fixture();
  try {
    vt.write("$ ");
    echo.data("test", 1);
    vt.write("test");
    status.undrawn = true;
    echo.ack(1);
    expect(status.requests).toBe(1);
    expect(text()).toBe("test");
    expect(hidden).toEqual([true]);
    expect(of("cursor")).toHaveLength(1);
    status.undrawn = false;
    render();
    expect(hidden).toEqual([true, false]);
    expect(status.visible).toBe(false);
  } finally {
    dispose();
  }
});

test("a split erase/redraw holds the confirmed prefix without marking it speculative", async () => {
  const { echo, vt, hidden, text, render, dispose } = await fixture();
  try {
    vt.write("$ abc");
    echo.data("x");
    vt.write("\r\x1b[2K");
    render();
    expect(text("row")).toBe("$ abc");
    expect(text()).toBe("x");
    expect(hidden).toEqual([true]);
    vt.write("$ abcx");
    render();
    expect(text("row")).toBe("");
    expect(text()).toBe("");
    expect(hidden).toEqual([true, false]);
  } finally {
    dispose();
  }
});

test("a moving bar covers its old edge and preserves the preceding wide cell", async () => {
  const { echo, vt, at, of, dispose } = await fixture();
  try {
    vt.write("$ 中\x1b[5 q");
    echo.data("x");
    const old = of("row")[0];
    expect(at(old)).toEqual([2, 0]);
    expect(old.textContent).toBe("中");
    expect(old.style.width).toBe("16px");
    expect(of("cursor")[0].style.left).toBe("-1px");
  } finally {
    dispose();
  }
});

test("an inverse video suffix keeps its colors and the block uses its background", async () => {
  const { echo, vt, of, text, dispose } = await fixture();
  try {
    vt.write("$ a\x1b[7;38;2;201;206;207;48;2;19;23;25mbc\x1b[0m\x1b[4G");
    echo.data("x");
    expect(text()).toBe("xbc");
    expect(of("text").at(-1)!.style).toMatchObject({
      color: "rgb(19 23 25)",
      background: "rgb(201 206 207)",
    });
    expect(of("cursor")[0].style.color).toBe("rgb(201 206 207)");
  } finally {
    dispose();
  }
});

test("semantic and raw editing keys move the caret and retain in-flight text", async () => {
  for (const raw of [true, false]) {
    const { echo, vt, of, at, text, dispose } = await fixture();
    const send = (bytes: string, key: TerminalKey["key"], char?: string) => {
      if (raw) echo.data(bytes);
      else {
        const mods = char ? KEY_CTRL : key === "Backspace" ? KEY_ALT : 0;
        echo.key({ key, mods, char });
        echo.key({ key, mods, char, kind: "release" });
      }
    };
    const col = () => at(of("cursor")[0])?.[0];
    try {
      vt.write("$ ");
      echo.data("cat foo");
      send("\x1b[D", "Left");
      expect(col()).toBe(8);
      expect(text("cursor")).toBe("o");
      send("\x1b[3~", "Delete");
      expect(text()).toBe("cat fo");
      send("\x1b[H", "Home");
      expect(col()).toBe(2);
      send("\x1b[C", "Right");
      expect(col()).toBe(3);
      send("\x1b[F", "End");
      expect(col()).toBe(8);
      send("\x17", "Char", "w");
      expect(text()).toBe("cat ");
      echo.data("中文  ");
      send("\x1b\x7f", "Backspace");
      expect(text()).toBe("cat ");
      send("\x01", "Char", "a");
      expect(col()).toBe(2);
      send("\x05", "Char", "e");
      expect(col()).toBe(6);
      send("\x1b[D", "Left");
      send("\x0b", "Char", "k");
      expect(text()).toBe("cat");
      send("\x1b[D", "Left");
      send("\x15", "Char", "u");
      expect(text()).toBe("t");
      expect(col()).toBe(2);
    } finally {
      dispose();
    }
  }
});

test("true color, inverse and muted syntax survive mid-line updates without copying the suggestion", async () => {
  const { echo, vt, of, text, render, dispose } = await fixture();
  try {
    vt.write(
      "$ a\x1b[38;2;255;0;0;48;2;31;32;33mbc\x1b[0;38;5;244mdef\x1b[0m\x1b[4G",
    );
    echo.data("中");
    expect(text()).toBe("中bc");
    expect(of("text").at(-1)?.style).toMatchObject({
      color: "rgb(255 0 0)",
      background: "rgb(31 32 33)",
    });
    expect(text("cursor")).toBe("b");
    vt.write("\x1b[5 q");
    render();
    expect(of("cursor")[0].style.width).toBe("1px");
    vt.write("\x1b[3 q");
    render();
    expect(of("cursor")[0].style.height).toBe("1px");
    expect(of("cursor")[0].style.boxShadow).toBe("none");
  } finally {
    dispose();
  }
});

test("selection, blur, reset, expiry, IME end and disposal always restore the engine cursor", async () => {
  for (const action of [
    "selection",
    "blur",
    "preference",
    "scroll",
    "reset",
    "expiry",
    "IME",
    "dispose",
  ]) {
    const { echo, vt, hidden, select, status, term, of, dispose } =
      await fixture();
    jest.useFakeTimers();
    try {
      vt.write("$ ");
      if (action === "IME") {
        term.textarea.dispatchEvent(new Event("compositionstart"));
        term.textarea.dispatchEvent(
          Object.assign(new Event("compositionupdate"), { data: "ni" }),
        );
        expect(of("preedit")).toHaveLength(1);
        expect(of("draft")[0].textContent).toBe("ni");
      } else echo.data("draft");
      expect(hidden).toEqual([true]);
      expect(status.marked).toBe(false);
      if (action === "expiry") {
        jest.advanceTimersByTime(159);
        expect(status.marked).toBe(false);
        jest.advanceTimersByTime(2);
        expect(status.marked).toBe(true);
        jest.advanceTimersByTime(1500);
      } else if (action === "selection") select();
      else if (action === "blur")
        term.textarea.dispatchEvent(new Event("blur"));
      else if (action === "IME")
        term.textarea.dispatchEvent(new Event("compositionend"));
      else if (action === "reset") echo.reset();
      else if (action === "preference") setPredictiveEchoMode("off");
      else if (action === "scroll") echo.hide();
      if (action !== "dispose") {
        expect(hidden).toEqual([true, false]);
        expect(status.visible).toBe(false);
      }
    } finally {
      dispose();
      jest.useRealTimers();
    }
    expect(hidden).toEqual([true, false]);
    expect(status.visible).toBe(false);
  }
});

test("selection, credential prompts and unrecognized TUIs do not acquire the cursor", async () => {
  for (const [screen, alternate, mouse] of [
    ["$ Password: ", false, false],
    ["$ Enter your PIN ", false, false],
    ["$ echo", true, false],
    ["› vim normal", true, false],
    ["──────────────\r\n~\r\n› normal", true, true],
    [" ? for shortcuts\r\nunrelated\r\n→ pager", true, true],
    ["$ htop", true, true],
    ["> less", false, true],
    ["$ selected", false, false],
  ] as const) {
    const { echo, vt, hidden, select, dispose } = await fixture({
      alternate,
      mouse,
    });
    try {
      vt.write(screen);
      if (screen.endsWith("selected")) select();
      echo.key({ key: "Left", mods: 0 });
      echo.data("a");
      expect(hidden).toEqual([]);
    } finally {
      dispose();
    }
  }
});

test("dim, theme gray, xterm 238..248 and low contrast are hints, not colored syntax or primary text", () => {
  const check = (
    fg: string,
    bg = "#101010",
    primary = "#ededed",
    dim = false,
  ) =>
    terminalCells(
      {
        length: 1,
        getCell: () => ({
          getChars: () => "x",
          getWidth: () => 1,
          isDim: () => dim,
          isInverse: () => false,
          foreground: () => fg,
          background: () => bg,
        }),
      } as unknown as TerminalBufferLine,
      "#805590",
      primary,
    )[0].muted;
  for (let gray = 68; gray <= 168; gray += 10)
    expect(check(`rgb(${gray} ${gray} ${gray})`)).toBe(true);
  expect(check("rgb(128 85 144)")).toBe(true);
  expect(check("#ff8400", "#111111", "#fff", true)).toBe(true);
  expect(check("#9fa1aa", "#fff", "#111")).toBe(true);
  expect(check("#586070")).toBe(true);
  expect(check("#999999", "#181818", "#999999")).toBe(false);
  expect(check("#ff7800")).toBe(false);
  expect(check("#6688ee")).toBe(false);
  expect(check("#dfe1e4")).toBe(false);
});

test("an acknowledgement waits for the frames sent before it", () => {
  const acked: number[] = [];
  const acks = createEchoAcks((seq) => acked.push(seq));
  const [a, b, c] = [{}, {}, {}];
  acks.add(1);
  expect(acked).toEqual([1]);
  acks.receiving();
  acks.received(a);
  acks.add(2);
  acks.receiving();
  acks.received(b);
  acks.add(3);
  acks.add(4);
  expect(acked).toEqual([1]);
  acks.presented(a);
  expect(acked).toEqual([1, 2]);
  acks.presented(b);
  expect(acked).toEqual([1, 2, 4]);
  // Shown while it is received.
  acks.receiving();
  acks.presented(c);
  acks.received(c);
  acks.add(5);
  expect(acked.at(-1)).toBe(5);
});
