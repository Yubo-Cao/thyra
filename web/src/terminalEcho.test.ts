import { expect, test } from "bun:test";
import { KEY_SHIFT } from "../../shared/terminalKey";
import { headlessTerminal } from "./terminalEngine.fixture";
import type { TerminalEngine } from "./terminalEngine";
import { createEchoAcks, installTerminalEcho } from "./terminalEcho";
import {
  predictiveEchoModeNow,
  setPredictiveEchoMode,
} from "./predictiveEchoPreferences";

test("hidden Claude cursor follows committed wide text across redraws and partial echoes", async () => {
  const vt = await headlessTerminal(80, 24);
  const controller = new AbortController();
  const previous = predictiveEchoModeNow();
  type Span = {
    className: string;
    textContent: string;
    style: Record<string, string>;
  };
  let visible = false;
  let render = () => {};
  let preedit: unknown;
  let spans: Span[] = [];
  const preview = {
    style: {},
    classList: { toggle() {} },
    setAttribute() {},
    remove() {
      visible = false;
    },
    replaceChildren(...next: Span[]) {
      spans = next;
    },
  };
  const of = (name: string) =>
    spans.filter(({ className }) => className === "terminal-echo-" + name);
  const text = (name = "text") =>
    of(name)
      .map(({ textContent }) => textContent)
      .join("");
  const at = (span?: Span) =>
    span &&
    /translate\((\d+)px,(\d+)px\)/
      .exec(span.style.transform!)!
      .slice(1)
      .map((v, k) => Number(v) / (k ? 18 : 8));
  const event = () => ({ dispose() {} });
  const term = {
    cols: 80,
    element: {
      ownerDocument: {
        createElement: (tag: string) =>
          tag === "div" ? preview : { style: {}, textContent: "" },
      },
      append() {
        visible = true;
      },
    },
    textarea: Object.assign(new EventTarget(), {
      selectionStart: 0,
      selectionEnd: 0,
    }),
    screen: { offsetLeft: 0, offsetTop: 0 },
    options: { theme: {}, fontSize: 14 },
    cellSize: () => ({ width: 8, height: 18 }),
    currentRenderState: vt.state,
    modes: { mouseTrackingMode: "drag" },
    buffer: {
      active: { type: "alternate", viewportY: 0, baseY: 20, getLine: vt.line },
    },
    hasSelection: () => false,
    onSyncRender(fn: () => void) {
      render = fn;
      return event();
    },
    onResize: event,
    onScroll: event,
    onSelectionChange: event,
    setPreedit(cell: unknown, drawn: boolean) {
      preedit = { cell, drawn };
    },
  } as unknown as TerminalEngine;
  try {
    setPredictiveEchoMode("on");
    const echo = installTerminalEcho(term, () => "shell", controller.signal);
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
    expect(visible).toBe(true);
    expect(text()).toBe("中文");
    // Each wide glyph stands on its own cells.
    expect(of("text").map(at)).toEqual([
      [8, 21],
      [10, 21],
    ]);
    expect(at(of("cursor")[0])).toEqual([12, 21]);
    vt.write("\x1b[1;1Hstreaming");
    render();
    expect(visible).toBe(true);
    vt.write("\x1b[22;9H中\x1b[7m \x1b[0m");
    render();
    expect(text()).toBe("文");
    expect(at(of("cursor")[0])).toEqual([12, 21]);
    vt.write("\x1b[22;11H文\x1b[7m \x1b[0m");
    render();
    expect(visible).toBe(false);
    echo.key({ key: "Backspace", mods: 0 });
    // The deleted character and the program's own cursor are covered.
    expect(of("row").at(-1)!.style.width).toBe("24px");
    expect(at(of("cursor")[0])).toEqual([10, 21]);
    // Half a redraw is not the answer: only the old block is gone.
    vt.write("\x1b[22;13H ");
    render();
    expect(visible).toBe(true);
    vt.write("\x1b[22;11H\x1b[7m \x1b[0m ");
    render();
    expect(visible).toBe(false);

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
    expect(preedit).toMatchObject({ cell: { row: 21, col: 4 }, drawn: true });
    // The page sends what was committed as the composition ends.
    echo.data("您");
    compose("end", "您");
    expect(of("draft")).toEqual([]);
    expect(text()).toEndWith("ab您");
    expect(preedit).toMatchObject({ cell: { row: 21, col: 6 }, drawn: false });
  } finally {
    controller.abort();
    setPredictiveEchoMode(previous);
    vt.dispose();
  }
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
